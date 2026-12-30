'use strict';

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { setup } = require('../test-support/helpers');
const { createEvent } = require('../src/notifications');
const { createPool } = require('../src/db');

let t;

before(async () => {
  t = await setup();
});

after(async () => {
  await t.close();
});

beforeEach(async () => {
  await t.reset();
});

test('M10：已提交的站内消息可查且仅一条，事件重放不新增收件或投递记录', async () => {
  const organizer = await t.login('O');
  const applicant = await t.login('A');
  const activity = await t.startActivity(organizer, { capacity: 3 });
  const submitted = await t.apply(applicant, activity.activityId);
  assert.equal(submitted.status, 201);
  const applicationId = submitted.body.applicationId;
  const organizerMe = await t.request('GET', '/auth/me', { cookie: organizer });

  const inboxBefore = await t.notifications(organizer);
  assert.equal(inboxBefore.items.filter((n) => n.type === 'APPLICATION_SUBMITTED').length, 1);
  assert.equal(inboxBefore.items[0].pushStatus, 'SKIPPED');
  assert.equal(await t.count('SELECT count(*) FROM notification'), 1);
  assert.equal(await t.count('SELECT count(*) FROM notification_event'), 1);

  // 模拟通知任务/进程重启后再次处理同一业务事件：事件与收件记录都复用原编号。
  const first = await createEvent(t.pool, {
    event: 'APPLICATION_SUBMITTED',
    businessKey: `application:${applicationId}`,
    ref: { applicationId },
    recipientUserIds: [organizerMe.body.userId],
    now: t.clock.now(),
  });
  const replayPool = createPool(t.config);
  try {
    const second = await createEvent(replayPool, {
      event: 'APPLICATION_SUBMITTED',
      businessKey: `application:${applicationId}`,
      ref: { applicationId },
      recipientUserIds: [organizerMe.body.userId],
      now: t.clock.now(),
    });
    assert.equal(first.eventId, second.eventId);
    assert.deepEqual(second.notificationIds, []);
  } finally {
    await replayPool.end();
  }
  assert.equal(await t.count('SELECT count(*) FROM push_attempt'), 0);
  assert.equal(await t.count('SELECT count(*) FROM notification'), 1);
  assert.equal(await t.count('SELECT count(*) FROM notification_event'), 1);
  const inboxAfter = await t.notifications(organizer);
  assert.equal(inboxAfter.items[0].notificationId, inboxBefore.items[0].notificationId);
  assert.equal(inboxAfter.items.filter((n) => n.type === 'APPLICATION_SUBMITTED').length, 1);
});

test('M10：审批事务在通知写入前回滚，报名状态、通知与待发记录全部不落库', async () => {
  const organizer = await t.login('O');
  const applicant = await t.login('A');
  const activity = await t.startActivity(organizer, { capacity: 3 });
  const submitted = await t.apply(applicant, activity.activityId);
  assert.equal(submitted.status, 201);
  const applicationId = submitted.body.applicationId;
  const countsBefore = {
    applications: await t.count('SELECT count(*) FROM application'),
    notifications: await t.count('SELECT count(*) FROM notification'),
    events: await t.count('SELECT count(*) FROM notification_event'),
    acceptedEvents: await t.count(
      "SELECT count(*) FROM notification_event WHERE event = 'APPLICATION_ACCEPTED'",
    ),
  };

  await t.pool.query(
    `CREATE FUNCTION reject_test_notification_accept() RETURNS trigger AS $$
     BEGIN
       RAISE EXCEPTION 'injected notification failure';
     END;
     $$ LANGUAGE plpgsql`,
  );
  await t.pool.query(
    `CREATE TRIGGER reject_test_notification_accept_trigger
     BEFORE INSERT ON notification
     FOR EACH ROW EXECUTE FUNCTION reject_test_notification_accept()`,
  );

  const failed = await t.decide(organizer, applicationId, 'ACCEPT');
  assert.equal(failed.status, 500);
  // 事务回滚：报名仍为 SUBMITTED、余量未扣、通知/事件均未新增。
  const detailAfterFailure = await t.detail(applicant, activity.activityId);
  assert.equal(detailAfterFailure.body.myApplication.status, 'SUBMITTED');
  assert.equal(detailAfterFailure.body.remainingSlots, 3);
  assert.deepEqual({
    applications: await t.count('SELECT count(*) FROM application'),
    notifications: await t.count('SELECT count(*) FROM notification'),
    events: await t.count('SELECT count(*) FROM notification_event'),
    acceptedEvents: await t.count(
      "SELECT count(*) FROM notification_event WHERE event = 'APPLICATION_ACCEPTED'",
    ),
  }, countsBefore);
  const applicantInboxAfterFailure = await t.notifications(applicant);
  assert.equal(applicantInboxAfterFailure.items.length, 0);

  await t.pool.query('DROP TRIGGER reject_test_notification_accept_trigger ON notification');
  await t.pool.query('DROP FUNCTION reject_test_notification_accept()');

  // 故障排除后重试同一审批，状态和通知一次性提交。
  const accepted = await t.decide(organizer, applicationId, 'ACCEPT');
  assert.equal(accepted.status, 200);
  assert.equal(accepted.body.status, 'ACCEPTED');
  assert.equal(accepted.body.remainingSlots, 2);
  const applicantInbox = await t.notifications(applicant);
  assert.equal(applicantInbox.items.filter((n) => n.type === 'APPLICATION_ACCEPTED').length, 1);
  assert.equal(applicantInbox.items[0].pushStatus, 'SKIPPED');
  assert.equal(await t.count(
    "SELECT count(*) FROM notification_event WHERE event = 'APPLICATION_ACCEPTED'",
  ), 1);
  assert.equal(await t.count(
    "SELECT count(*) FROM notification n JOIN notification_event e ON e.event_id = n.event_id WHERE e.event = 'APPLICATION_ACCEPTED'",
  ), 1);
});

test('收件箱每页最多返回 limit 条并按游标翻页；只包含当前用户', async () => {
  const organizer = await t.login('O');
  const applicant = await t.login('A');
  const activity = await t.startActivity(organizer, { capacity: 5 });
  // A、B、X 各提交一笔，O 收到三条新申请通知。
  for (const key of ['A', 'B', 'X']) {
    const cookie = await t.login(key);
    const res = await t.apply(cookie, activity.activityId);
    assert.equal(res.status, 201);
  }
  const page1 = await t.notifications(organizer, '?limit=2');
  assert.equal(page1.items.length, 2);
  assert.ok(page1.nextCursor);
  const page2 = await t.notifications(organizer, `?limit=2&cursor=${encodeURIComponent(page1.nextCursor)}`);
  assert.equal(page2.items.length, 1);
  assert.equal(page2.nextCursor, null);
  const allIds = [...page1.items, ...page2.items].map((n) => n.notificationId);
  assert.equal(new Set(allIds).size, 3);
  const applicantInbox = await t.notifications(applicant);
  assert.equal(applicantInbox.items.length, 0);
});

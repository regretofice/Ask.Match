'use strict';

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { setup } = require('../test-support/helpers');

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

test('M01–M05：发布 → 申请 → 接受 → 本人确认 → 双方重新登录回查', async () => {
  const organizer = await t.login('O');
  const applicant = await t.login('A');

  // M01：O 发布，A 从列表进入详情，看到同一活动与初始余量。
  const activity = await t.startActivity(organizer, { capacity: 3 });
  assert.equal(activity.activityStatus, 'SCHEDULED');
  assert.equal(activity.arrangementVersion, 1);
  // 发起者发布即成为已确认参与者并占 1 席，初始剩余 = 容量 - 1。
  assert.equal(activity.remainingSlots, 2);
  assert.equal(activity.rosterLocked, false);
  assert.equal(activity.canJoinWaitlist, false);
  assert.ok(activity.activityId);
  assert.ok(activity.rosterLockAt);
  const initialRemaining = activity.remainingSlots;

  const list = await t.request('GET', '/activities?type=SPORTS&location=%E6%93%8D%E5%9C%BA&feeMode=AA', {
    cookie: applicant,
  });
  assert.equal(list.status, 200);
  assert.equal(list.body.items.length, 1);
  const summary = list.body.items[0];
  assert.equal(summary.activityId, activity.activityId);
  assert.equal(summary.startAt, activity.startAt);
  assert.equal(summary.location, activity.location);
  assert.equal(summary.capacity, 3);
  assert.equal(summary.remainingSlots, initialRemaining);
  assert.equal(summary.feeMode, 'AA');

  const detail1 = await t.detail(applicant, activity.activityId);
  assert.equal(detail1.status, 200);
  assert.equal(detail1.body.activityId, activity.activityId);
  assert.equal(detail1.body.startAt, activity.startAt);
  assert.equal(detail1.body.location, activity.location);
  assert.equal(detail1.body.arrangementVersion, 1);
  assert.equal(detail1.body.remainingSlots, initialRemaining);
  assert.equal(detail1.body.myApplication, null);
  assert.equal(detail1.body.organizer.nickname, '发起者O');
  assert.equal(detail1.body.organizer.noShowCount, 0);
  assert.deepEqual(detail1.body.confirmedParticipants.map((p) => p.nickname), ['发起者O']);

  const organizerDetail1 = await t.detail(organizer, activity.activityId);
  assert.equal(organizerDetail1.status, 200);
  assert.equal(organizerDetail1.body.myApplication.status, 'CONFIRMED');
  assert.equal(organizerDetail1.body.myApplication.inRoster, true);
  assert.equal(organizerDetail1.body.remainingSlots, 2);

  // M02：A 提交 APPLY，状态 SUBMITTED，不占席；O 看到待审记录与新申请通知。
  const submitted = await t.apply(applicant, activity.activityId);
  assert.equal(submitted.status, 201);
  assert.equal(submitted.body.status, 'SUBMITTED');
  assert.equal(submitted.body.statusReason, null);
  assert.equal(submitted.body.remainingSlots, initialRemaining);
  assert.equal(submitted.body.confirmationDeadline, null);
  const applicationId = submitted.body.applicationId;
  assert.ok(applicationId);

  const pending = await t.applications(organizer, activity.activityId, '?status=SUBMITTED');
  assert.equal(pending.status, 200);
  assert.equal(pending.body.items.length, 1);
  assert.equal(pending.body.items[0].applicationId, applicationId);
  assert.equal(pending.body.items[0].status, 'SUBMITTED');
  assert.equal(pending.body.items[0].applicant.nickname, '参与者A');
  assert.equal(pending.body.remainingSlots, initialRemaining);

  const organizerInboxAfterSubmit = await t.notifications(organizer);
  const submittedNotices = organizerInboxAfterSubmit.items.filter((n) => n.type === 'APPLICATION_SUBMITTED');
  assert.equal(submittedNotices.length, 1);
  assert.equal(submittedNotices[0].applicationId, applicationId);
  assert.equal(submittedNotices[0].activityId, activity.activityId);

  const applicantDetailBeforeAccept = await t.detail(applicant, activity.activityId);
  assert.equal(applicantDetailBeforeAccept.body.myApplication.status, 'SUBMITTED');
  assert.equal(applicantDetailBeforeAccept.body.myApplication.inRoster, false);
  assert.equal(applicantDetailBeforeAccept.body.remainingSlots, initialRemaining);

  // M03：O 接受，预留一席；A 收到带确认截止时间的通知，仍非已确认。
  const accepted = await t.decide(organizer, applicationId, 'ACCEPT');
  assert.equal(accepted.status, 200);
  assert.equal(accepted.body.applicationId, applicationId);
  assert.equal(accepted.body.status, 'ACCEPTED');
  assert.equal(accepted.body.remainingSlots, initialRemaining - 1);
  assert.ok(accepted.body.confirmationDeadline);
  const expectedDeadline = new Date(t.clock.now().getTime() + 24 * 60 * 60 * 1000).toISOString();
  assert.equal(accepted.body.confirmationDeadline, expectedDeadline);

  const applicantDetailAccepted = await t.detail(applicant, activity.activityId);
  assert.equal(applicantDetailAccepted.body.myApplication.status, 'ACCEPTED');
  assert.equal(applicantDetailAccepted.body.myApplication.inRoster, false);
  assert.equal(applicantDetailAccepted.body.myApplication.confirmationDeadline, expectedDeadline);
  assert.equal(applicantDetailAccepted.body.remainingSlots, initialRemaining - 1);

  const applicantInbox = await t.notifications(applicant);
  const acceptedNotices = applicantInbox.items.filter((n) => n.type === 'APPLICATION_ACCEPTED');
  assert.equal(acceptedNotices.length, 1);
  assert.equal(acceptedNotices[0].confirmationDeadline, expectedDeadline);
  assert.ok(acceptedNotices[0].summary.includes(expectedDeadline));
  assert.equal(acceptedNotices[0].applicationId, applicationId);

  // M04：A 携当前 arrangeVersion 确认，沿用预留席。
  const confirmed = await t.confirm(applicant, applicationId, 1);
  assert.equal(confirmed.status, 200);
  assert.equal(confirmed.body.applicationId, applicationId);
  assert.equal(confirmed.body.status, 'CONFIRMED');
  assert.equal(confirmed.body.inRoster, true);
  assert.equal(confirmed.body.remainingSlots, initialRemaining - 1);
  assert.equal(confirmed.body.arrangementVersion, 1);

  const applicantDetailConfirmed = await t.detail(applicant, activity.activityId);
  assert.equal(applicantDetailConfirmed.body.myApplication.status, 'CONFIRMED');
  assert.equal(applicantDetailConfirmed.body.myApplication.inRoster, true);
  assert.equal(applicantDetailConfirmed.body.remainingSlots, initialRemaining - 1);
  assert.equal(applicantDetailConfirmed.body.confirmedParticipants.length, 2);
  assert.deepEqual(
    applicantDetailConfirmed.body.confirmedParticipants.map((p) => p.nickname),
    ['发起者O', '参与者A'],
  );

  // 同一版本重复确认：返回当前结果，不重复占席。
  const confirmedAgain = await t.confirm(applicant, applicationId, 1);
  assert.equal(confirmedAgain.status, 200);
  assert.equal(confirmedAgain.body.status, 'CONFIRMED');
  assert.equal(confirmedAgain.body.remainingSlots, initialRemaining - 1);

  // M05：A、O 重新登录后回查：同一报名编号、一致状态、只占一席。
  const applicantRelogin = await t.login('A');
  const organizerRelogin = await t.login('O');
  const aDetail = await t.detail(applicantRelogin, activity.activityId);
  const oDetail = await t.detail(organizerRelogin, activity.activityId);
  assert.equal(aDetail.body.myApplication.applicationId, applicationId);
  assert.equal(aDetail.body.myApplication.status, 'CONFIRMED');
  assert.equal(oDetail.body.myApplication.status, 'CONFIRMED');
  assert.equal(oDetail.body.myApplication.inRoster, true);
  assert.equal(oDetail.body.confirmedParticipants.length, 2);
  assert.deepEqual(
    oDetail.body.confirmedParticipants.map((p) => p.nickname).sort(),
    ['发起者O', '参与者A'].sort(),
  );
  assert.equal(aDetail.body.remainingSlots, initialRemaining - 1);
  assert.equal(oDetail.body.remainingSlots, initialRemaining - 1);
  assert.equal(oDetail.body.arrangementVersion, aDetail.body.arrangementVersion);

  const appRows = await t.count(
    'SELECT count(*) FROM application WHERE activity_id = $1 AND user_id = (SELECT user_id FROM profile WHERE nickname = $2)',
    [activity.activityId, '参与者A'],
  );
  assert.equal(appRows, 1);
  const holders = await t.count(
    `SELECT count(*) FROM application
     WHERE activity_id = $1 AND status IN ('ACCEPTED','CONFIRMED','PENDING_RECONFIRMATION')`,
    [activity.activityId],
  );
  assert.equal(holders, 2);
  const organizerInboxAfterConfirm = await t.notifications(organizer);
  assert.equal(organizerInboxAfterConfirm.items.filter((n) => n.type === 'APPLICATION_SUBMITTED').length, 1);
  const applicantInboxAfterConfirm = await t.notifications(applicant);
  assert.equal(applicantInboxAfterConfirm.items.filter((n) => n.type === 'APPLICATION_ACCEPTED').length, 1);
});

test('M08：拒绝后重复拒绝幂等，余量不变且只发一条拒绝通知', async () => {
  const organizer = await t.login('O');
  const applicant = await t.login('A');
  const activity = await t.startActivity(organizer, { capacity: 3 });
  const submitted = await t.apply(applicant, activity.activityId);
  assert.equal(submitted.status, 201);
  const applicationId = submitted.body.applicationId;

  const rejected = await t.decide(organizer, applicationId, 'REJECT');
  assert.equal(rejected.status, 200);
  assert.equal(rejected.body.status, 'REJECTED');
  assert.equal(rejected.body.remainingSlots, 2);
  assert.equal(rejected.body.confirmationDeadline, null);

  const rejectedAgain = await t.decide(organizer, applicationId, 'REJECT');
  assert.equal(rejectedAgain.status, 200);
  assert.equal(rejectedAgain.body.status, 'REJECTED');
  assert.equal(rejectedAgain.body.remainingSlots, 2);

  const detail = await t.detail(applicant, activity.activityId);
  assert.equal(detail.body.myApplication.status, 'REJECTED');
  assert.equal(detail.body.myApplication.inRoster, false);
  assert.equal(detail.body.remainingSlots, 2);

  const inbox = await t.notifications(applicant);
  assert.equal(inbox.items.filter((n) => n.type === 'APPLICATION_REJECTED').length, 1);
  assert.equal(await t.count(
    "SELECT count(*) FROM notification n JOIN notification_event e ON e.event_id = n.event_id WHERE e.event = 'APPLICATION_REJECTED'",
  ), 1);
});

test('N03：首次响应丢失后重试返回原报名与最新状态，不重复建档或通知', async () => {
  const organizer = await t.login('O');
  const applicant = await t.login('A');
  const activity = await t.startActivity(organizer, { capacity: 3 });
  // A 丢弃整个响应，O 仅从自己的待审批列表获取编号。
  await t.apply(applicant, activity.activityId);
  const pending = await t.applications(organizer, activity.activityId, '?status=SUBMITTED');
  assert.equal(pending.status, 200);
  assert.equal(pending.body.items.length, 1);
  const applicationId = pending.body.items[0].applicationId;

  const accepted = await t.decide(organizer, applicationId, 'ACCEPT');
  assert.equal(accepted.status, 200);
  assert.equal(accepted.body.status, 'ACCEPTED');

  const retried = await t.apply(applicant, activity.activityId);
  assert.equal(retried.status, 200);
  assert.equal(retried.body.applicationId, applicationId);
  assert.equal(retried.body.status, 'ACCEPTED');
  assert.equal(retried.body.statusReason, null);
  assert.equal(retried.body.remainingSlots, 1);
  assert.equal(retried.body.confirmationDeadline, accepted.body.confirmationDeadline);
  const otherSession = await t.login('A');
  const current = (await t.detail(otherSession, activity.activityId)).body.myApplication;
  assert.equal(current.applicationId, applicationId);
  assert.equal(current.status, retried.body.status);
  assert.equal(retried.body.arrangementVersion, 1);
  assert.equal(Object.prototype.hasOwnProperty.call(retried.body, 'rosterConflict'), false);

  assert.equal(await t.count('SELECT count(*) FROM application WHERE activity_id = $1', [activity.activityId]), 2);
  const organizerInbox = await t.notifications(organizer);
  assert.equal(organizerInbox.items.filter((n) => n.type === 'APPLICATION_SUBMITTED').length, 1);
  const applicantInbox = await t.notifications(applicant);
  assert.equal(applicantInbox.items.filter((n) => n.type === 'APPLICATION_ACCEPTED').length, 1);
});

test('N03：同一用户并发首次提交只创建一条报名，分别返回 201 与 200', async () => {
  const organizer = await t.login('O');
  const applicant = await t.login('A');
  const activity = await t.startActivity(organizer, { capacity: 5 });

  const [r1, r2] = await Promise.all([
    t.apply(applicant, activity.activityId),
    t.apply(applicant, activity.activityId),
  ]);
  assert.deepEqual([r1.status, r2.status].sort((a, b) => a - b), [200, 201]);
  assert.equal(r1.body.applicationId, r2.body.applicationId);
  assert.equal(r1.body.status, 'SUBMITTED');
  assert.equal(r2.body.status, 'SUBMITTED');
  assert.equal(await t.count('SELECT count(*) FROM application WHERE activity_id = $1', [activity.activityId]), 2);
  const inbox = await t.notifications(organizer);
  assert.equal(inbox.items.filter((n) => n.type === 'APPLICATION_SUBMITTED').length, 1);
  assert.equal(await t.count("SELECT count(*) FROM notification_event WHERE event = 'APPLICATION_SUBMITTED'"), 1);
});

test('N03：首次事务在提交前回滚不留下报名或通知，之后重试按首次创建成功', async () => {
  const organizer = await t.login('O');
  const applicant = await t.login('A');
  const activity = await t.startActivity(organizer, { capacity: 3 });

  await t.pool.query(
    `CREATE FUNCTION reject_test_notification() RETURNS trigger AS $$
     BEGIN
       RAISE EXCEPTION 'injected notification failure';
     END;
     $$ LANGUAGE plpgsql`,
  );
  await t.pool.query(
    `CREATE TRIGGER reject_test_notification_trigger
     BEFORE INSERT ON notification
     FOR EACH ROW EXECUTE FUNCTION reject_test_notification()`,
  );

  const failed = await t.apply(applicant, activity.activityId);
  assert.equal(failed.status, 500);
  assert.equal(await t.count('SELECT count(*) FROM application WHERE activity_id = $1', [activity.activityId]), 1);
  assert.equal(await t.count('SELECT count(*) FROM notification_event'), 0);
  assert.equal(await t.count('SELECT count(*) FROM notification'), 0);

  await t.pool.query('DROP TRIGGER reject_test_notification_trigger ON notification');
  await t.pool.query('DROP FUNCTION reject_test_notification()');

  const retried = await t.apply(applicant, activity.activityId);
  assert.equal(retried.status, 201);
  assert.equal(retried.body.status, 'SUBMITTED');
  assert.equal(retried.body.remainingSlots, 2);
  assert.equal(await t.count('SELECT count(*) FROM application WHERE activity_id = $1', [activity.activityId]), 2);
  const inbox = await t.notifications(organizer);
  assert.equal(inbox.items.filter((n) => n.type === 'APPLICATION_SUBMITTED').length, 1);
});

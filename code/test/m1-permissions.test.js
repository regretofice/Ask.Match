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

test('M07：无会话 401、不可见 404、可见但无权 403，失败请求不产生名额或通知', async () => {
  const organizer = await t.login('O');
  const applicant = await t.login('A');
  const outsider = await t.login('X');
  const otherUser = await t.login('B');
  const activity = await t.startActivity(organizer, { capacity: 2 });
  const submitted = await t.apply(applicant, activity.activityId);
  assert.equal(submitted.status, 201);
  const applicationId = submitted.body.applicationId;
  const organizerMe = await t.request('GET', '/auth/me', { cookie: organizer });
  assert.equal(organizerMe.status, 200);

  const countsBefore = {
    applications: await t.count('SELECT count(*) FROM application'),
    notifications: await t.count('SELECT count(*) FROM notification'),
    events: await t.count('SELECT count(*) FROM notification_event'),
  };

  // 无会话 / 无效会话 → 401，先于任何业务校验。
  const noSession = await t.apply(undefined, activity.activityId);
  assert.equal(noSession.status, 401);
  assert.equal(noSession.body.error.code, 'UNAUTHENTICATED');
  const badSession = await t.apply('askmatch_session=not-a-real-token', activity.activityId);
  assert.equal(badSession.status, 401);
  assert.equal(badSession.body.error.code, 'UNAUTHENTICATED');
  assert.equal((await t.request('GET', '/activities')).status, 401);
  assert.equal((await t.request('GET', `/activities/${activity.activityId}`)).status, 401);
  assert.equal((await t.request('GET', '/notifications')).status, 401);

  // X 审批他人活动、代 A 确认 → 403；请求体伪造发起者字段无效。
  const xDecision = await t.request('POST', `/applications/${applicationId}/decision`, {
    cookie: outsider,
    body: { decision: 'ACCEPT', as: 'O', userId: organizerMe.body.userId },
  });
  assert.equal(xDecision.status, 403);
  assert.equal(xDecision.body.error.code, 'FORBIDDEN');
  const xConfirm = await t.confirm(outsider, applicationId, 1);
  assert.equal(xConfirm.status, 403);
  assert.equal(xConfirm.body.error.code, 'FORBIDDEN');
  const xWaitlist = await t.respondOffer(outsider, applicationId, '1', 'CONFIRM');
  assert.equal(xWaitlist.status, 403);
  assert.equal(xWaitlist.body.error.code, 'FORBIDDEN');

  // 非发起者查看申请列表 → 403。
  const otherList = await t.applications(otherUser, activity.activityId);
  assert.equal(otherList.status, 403);
  assert.equal(otherList.body.error.code, 'FORBIDDEN');
  const applicantList = await t.applications(applicant, activity.activityId);
  assert.equal(applicantList.status, 403);

  // 资源不存在 / 不可见 → 404。
  assert.equal((await t.detail(outsider, '999999')).status, 404);
  assert.equal((await t.apply(outsider, '999999')).status, 404);
  assert.equal((await t.decide(organizer, '999999', 'ACCEPT')).status, 404);
  assert.equal((await t.confirm(applicant, '999999', 1)).status, 404);
  const notFoundBody = await t.request('GET', '/activities/999999', { cookie: outsider });
  assert.equal(notFoundBody.body.error.code, 'NOT_FOUND');

  // 所有拒绝均无状态、占位或通知变化。
  const detail = await t.detail(applicant, activity.activityId);
  assert.equal(detail.body.myApplication.status, 'SUBMITTED');
  assert.equal(detail.body.remainingSlots, 2);
  assert.equal(await t.count(
    'SELECT count(*) FROM application WHERE activity_id = $1',
    [activity.activityId],
  ), 1);
  assert.deepEqual({
    applications: await t.count('SELECT count(*) FROM application'),
    notifications: await t.count('SELECT count(*) FROM notification'),
    events: await t.count('SELECT count(*) FROM notification_event'),
  }, countsBefore);
  const applicantInbox = await t.notifications(applicant);
  assert.equal(applicantInbox.items.length, 0);
});

test('会话失效：注销后旧 Cookie 401；到期时刻相等即失效', async () => {
  const organizer = await t.login('O');
  const applicant = await t.login('A');
  const activity = await t.startActivity(organizer, { capacity: 3 });

  const logout = await t.request('POST', '/auth/logout', { cookie: applicant });
  assert.equal(logout.status, 200);
  assert.ok(logout.headers.get('set-cookie').includes('Max-Age=0'));
  const afterLogout = await t.apply(applicant, activity.activityId);
  assert.equal(afterLogout.status, 401);
  assert.equal(afterLogout.body.error.code, 'UNAUTHENTICATED');

  const fresh = await t.login('A');
  t.clock.advance(7 * 24 * 60 * 60 * 1000);
  const expired = await t.apply(fresh, activity.activityId);
  assert.equal(expired.status, 401);
  assert.equal(expired.body.error.code, 'UNAUTHENTICATED');
});

test('M07：退出仅撤销当前会话，账号关闭后其余会话均失效且不影响其他用户', async () => {
  const owner = await t.login('O');
  const activity = await t.startActivity(owner);
  const first = await t.login('A');
  const second = await t.login('A');
  assert.notEqual(first, second);
  assert.equal((await t.request('POST', '/auth/logout', { cookie: first })).status, 200);
  assert.equal((await t.detail(first, activity.activityId)).status, 401);
  const me = await t.request('GET', '/auth/me', { cookie: second });
  assert.equal(me.status, 200);
  const third = await t.login('A');
  // 保留未撤销的会话，单独验证账号关闭这一失效条件。
  const closed = await t.pool.query(
    `UPDATE account SET closed_at = $1, login_name = NULL, password_hash = NULL
     WHERE account_id = (SELECT account_id FROM app_user WHERE user_id = $2)`,
    [t.clock.now(), me.body.userId],
  );
  assert.equal(closed.rowCount, 1);
  for (const cookie of [second, third]) {
    assert.equal((await t.request('GET', '/notifications', { cookie })).status, 401);
    assert.equal((await t.apply(cookie, activity.activityId)).status, 401);
  }
  assert.equal((await t.detail(owner, activity.activityId)).status, 200);
  assert.equal(await t.count('SELECT count(*) FROM application'), 0);
  assert.equal(await t.count('SELECT count(*) FROM notification'), 0);
});

test('安排版本：确认必须携带当前版本，旧版本返回 409 STALE_VERSION 且不改状态', async () => {
  const organizer = await t.login('O');
  const applicant = await t.login('A');
  const activity = await t.startActivity(organizer, { capacity: 2 });
  const submitted = await t.apply(applicant, activity.activityId);
  const accepted = await t.decide(organizer, submitted.body.applicationId, 'ACCEPT');
  assert.equal(accepted.status, 200);

  const stale = await t.confirm(applicant, submitted.body.applicationId, 2);
  assert.equal(stale.status, 409);
  assert.equal(stale.body.error.code, 'STALE_VERSION');
  const detail = await t.detail(applicant, activity.activityId);
  assert.equal(detail.body.myApplication.status, 'ACCEPTED');
  assert.equal(detail.body.remainingSlots, 1);
});

test('N02 NFR-02：接口只返回获准字段；未确认前无联系方式，X 读不到 A 的消息', async () => {
  const organizer = await t.login('O');
  const applicant = await t.login('A');
  const outsider = await t.login('X');
  const activity = await t.startActivity(organizer, { capacity: 2 });
  const submitted = await t.apply(applicant, activity.activityId);
  const accepted = await t.decide(organizer, submitted.body.applicationId, 'ACCEPT');
  assert.equal(accepted.status, 200);
  const pending = await t.detail(applicant, activity.activityId);
  assert.equal(pending.status, 200);
  assert.equal(pending.body.myApplication.status, 'ACCEPTED');
  assert.deepEqual(Object.keys(pending.body.organizer).sort(), ['nickname', 'noShowCount', 'userId']);
  const search = await t.request('GET', '/activities?type=SPORTS', { cookie: applicant });
  assert.equal(search.status, 200);
  assert.ok(search.body.items.some((item) => item.activityId === activity.activityId));
  const inbox = await t.notifications(applicant);
  assert.equal(inbox.items[0].type, 'APPLICATION_ACCEPTED');
  for (const data of [pending.body, search.body, inbox]) {
    assert.doesNotMatch(JSON.stringify(data), /"(?:phone|email|wechat|contact\w*|student_?id|password|votes?|voteDetails|offsetProgress|ssoRaw|authRaw)"\s*:/i);
  }
  assert.equal((await t.confirm(applicant, submitted.body.applicationId, 1)).status, 200);

  const detail = await t.detail(outsider, activity.activityId);
  assert.equal(detail.status, 200);
  assert.deepEqual(Object.keys(detail.body.organizer).sort(), ['nickname', 'noShowCount', 'userId']);
  for (const participant of detail.body.confirmedParticipants) {
    assert.deepEqual(Object.keys(participant).sort(), ['nickname', 'noShowCount', 'userId']);
  }
  assert.equal(detail.body.myApplication, null);
  assert.ok(!/phone|email|wechat|contact|student_id|studentId|password/i.test(detail.text));

  const list = await t.request('GET', '/activities', { cookie: outsider });
  assert.equal(list.status, 200);
  assert.deepEqual(Object.keys(list.body.items[0]).sort(),
    ['activityId', 'capacity', 'feeMode', 'location', 'remainingSlots', 'startAt', 'type']);
  assert.ok(!/phone|email|wechat|contact|student_id|studentId|password/i.test(list.text));

  const organizerList = await t.applications(organizer, activity.activityId);
  assert.equal(organizerList.status, 200);
  assert.deepEqual(Object.keys(organizerList.body.items[0].applicant).sort(),
    ['nickname', 'noShowCount', 'userId']);
  assert.ok(!/phone|email|wechat|contact|student_id|studentId|password/i.test(organizerList.text));
  assert.ok(!/rosterConflict/.test(organizerList.text));

  const aInbox = await t.notifications(applicant);
  assert.equal(aInbox.items.length, 1);
  assert.equal(aInbox.items[0].type, 'APPLICATION_ACCEPTED');
  assert.equal(aInbox.items[0].pushStatus, 'SKIPPED');
  const xInbox = await t.notifications(outsider);
  assert.equal(xInbox.items.length, 0);
  // 带他人 userId 查询也只返回当前会话自己的收件箱。
  const applicantMe = await t.request('GET', '/auth/me', { cookie: applicant });
  const xAttempt = await t.request('GET', `/notifications?userId=${applicantMe.body.userId}`, { cookie: outsider });
  assert.equal(xAttempt.status, 200);
  assert.equal(xAttempt.body.items.length, 0);
});

test('输入校验：非法请求返回统一 400 INVALID_INPUT 错误格式', async () => {
  const organizer = await t.login('O');
  const applicant = await t.login('A');
  const validStart = new Date(t.clock.now().getTime() + 24 * 60 * 60 * 1000).toISOString();
  const base = {
    type: 'SPORTS', startAt: validStart, location: '操场', capacity: 2, feeMode: 'AA',
  };
  const cases = [
    { ...base, startAt: new Date(t.clock.now().getTime() - 1000).toISOString() },
    { ...base, capacity: 1 },
    { ...base, capacity: 2.5 },
    { ...base, feeMode: 'SPLIT' },
    { ...base, location: '   ' },
    { ...base, type: '' },
    { ...base, startAt: '2026-12-30T19:00:00' },
  ];
  for (const body of cases) {
    const res = await t.request('POST', '/activities', { cookie: organizer, body });
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal(res.body.error.code, 'INVALID_INPUT');
    assert.ok(res.body.error.message);
    assert.ok(res.body.error.requestId);
  }
  const badJson = await t.request('POST', '/activities', {
    cookie: organizer,
    rawBody: '{"type":',
    headers: { 'content-type': 'application/json' },
  });
  assert.equal(badJson.status, 400);
  assert.equal(badJson.body.error.code, 'INVALID_INPUT');

  const activity = await t.startActivity(organizer, { capacity: 2 });
  for (const qs of [
    '?startFrom=2026-12-30T10%3A00%3A00Z&startTo=2026-12-29T10%3A00%3A00Z',
    '?limit=0',
    '?limit=101',
    '?feeMode=BAD',
  ]) {
    const res = await t.request('GET', `/activities${qs}`, { cookie: organizer });
    assert.equal(res.status, 400, qs);
    assert.equal(res.body.error.code, 'INVALID_INPUT');
  }
  const badPublish = await t.request('POST', `/activities/${activity.activityId}/applications`, {
    cookie: applicant,
    body: { intent: 'MAYBE' },
  });
  assert.equal(badPublish.status, 400);
  const submitted = await t.apply(applicant, activity.activityId);
  assert.equal(submitted.status, 201);
  assert.equal((await t.decide(organizer, submitted.body.applicationId, 'MAYBE')).status, 400);
  assert.equal((await t.confirm(applicant, submitted.body.applicationId, '1')).status, 400);
  assert.equal((await t.confirm(applicant, submitted.body.applicationId, 0)).status, 400);
  assert.equal((await t.respondOffer(applicant, submitted.body.applicationId, 'abc', 'CONFIRM')).status, 400);
  assert.equal((await t.request('GET', '/applications/1/unknown', { cookie: organizer })).status, 404);
  assert.equal((await t.request('GET', '/unknown-route', { cookie: organizer })).status, 404);
});

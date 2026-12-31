'use strict';

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { setup } = require('../test-support/helpers');

let t;
before(async () => { t = await setup(); });
after(async () => { await t.close(); });
beforeEach(async () => { await t.reset(); });

test('M01：发起者发布即自动加入确认名单并占 1 席，无需也不能重复申请', async () => {
  const organizer = await t.login('O');
  const viewer = await t.login('A');
  const activity = await t.startActivity(organizer, { capacity: 2 });
  assert.equal(activity.remainingSlots, 1);

  const organizerMe = await t.request('GET', '/auth/me', { cookie: organizer });
  const detail = await t.detail(viewer, activity.activityId);
  assert.equal(detail.status, 200);
  assert.equal(detail.body.remainingSlots, 1);
  assert.equal(detail.body.confirmedParticipants.length, 1);
  assert.equal(detail.body.confirmedParticipants[0].userId, organizerMe.body.userId);
  assert.equal(detail.body.confirmedParticipants[0].nickname, '发起者O');
  assert.equal(detail.body.organizer.userId, organizerMe.body.userId);

  const organizerDetail = await t.detail(organizer, activity.activityId);
  assert.equal(organizerDetail.body.myApplication.status, 'CONFIRMED');
  assert.equal(organizerDetail.body.myApplication.inRoster, true);
  assert.equal(organizerDetail.body.myApplication.statusReason, null);
  assert.equal(organizerDetail.body.myApplication.confirmationDeadline, null);
  const organizerApplicationId = organizerDetail.body.myApplication.applicationId;

  // 重复点击“申请加入”只会复用原报名，不新建第二条记录，也不改变余量。
  const again = await t.apply(organizer, activity.activityId);
  assert.equal(again.status, 200);
  assert.equal(again.body.applicationId, organizerApplicationId);
  assert.equal(again.body.status, 'CONFIRMED');
  assert.equal(again.body.remainingSlots, 1);
  assert.equal(await t.count(
    'SELECT count(*) FROM application WHERE activity_id = $1',
    [activity.activityId],
  ), 1);

  // 发起者不能拒绝自己的自动报名。
  const rejectSelf = await t.decide(organizer, organizerApplicationId, 'REJECT');
  assert.equal(rejectSelf.status, 409);
  assert.equal(rejectSelf.body.error.code, 'CONFLICT');
  assert.equal(rejectSelf.body.error.reason, 'INVALID_STATE');
  assert.equal((await t.detail(viewer, activity.activityId)).body.remainingSlots, 1);
});

test('M01：拒绝不存在的日期和非未来时间，不写入活动；闰日按原时区校验', async () => {
  const cookie = await t.login('O');
  for (const startAt of [
    t.clock.now().toISOString(), '2027-02-29T10:00:00Z', '2027-02-30T10:00:00Z',
    '2028-04-31T00:30:00+08:00', '2028-02-29T24:00:00Z',
  ]) {
    const res = await t.request('POST', '/activities', {
      cookie, body: { type: 'SPORTS', startAt, location: '操场', capacity: 2, feeMode: 'AA' },
    });
    assert.equal(res.status, 400, startAt);
    assert.equal(res.body.error.code, 'INVALID_INPUT');
  }
  assert.equal(await t.count('SELECT count(*) FROM activity'), 0);
  const leap = await t.startActivity(cookie, { startAt: '2028-02-29T00:30:00+08:00' });
  assert.equal(leap.startAt, '2028-02-28T16:30:00.000Z');
});

test('M01：开场前 5 分钟整发布即锁定，提前 1 毫秒发布仍开放', async () => {
  const owner = await t.login('O');
  const viewer = await t.login('A');
  for (const offset of [299999, 300000, 300001]) {
    const startAt = new Date(t.clock.now().getTime() + offset).toISOString();
    const activity = await t.startActivity(owner, { startAt });
    const detail = await t.detail(viewer, activity.activityId);
    assert.equal(detail.status, 200);
    for (const data of [activity, detail.body]) {
      assert.equal(data.rosterLocked, offset <= 300000);
      assert.equal(data.canJoinWaitlist, false);
      assert.equal(data.arrangementVersion, 1);
      assert.equal(data.remainingSlots, activity.capacity - 1);
    }
  }
});

test('M01：按类型、地点、费用和时间段组合筛选，同一时刻的活动翻页无重复遗漏', async () => {
  const owner = await t.login('O');
  const cookie = await t.login('A');
  const first = await t.startActivity(owner);
  for (const other of [
    { type: 'STUDY' }, { feeMode: 'FREE' }, { location: '体育馆' },
    { startAt: '2026-12-30T10:00:00Z' }, { startAt: '2027-01-01T10:00:00Z' },
  ]) {
    await t.startActivity(owner, other);
  }
  const second = await t.startActivity(owner);
  const params = new URLSearchParams({
    type: first.type, location: first.location, feeMode: first.feeMode,
    startFrom: first.startAt, startTo: first.startAt, limit: '1',
  });
  const page1 = await t.request('GET', `/activities?${params}`, { cookie });
  assert.equal(page1.status, 200);
  assert.deepEqual(page1.body.items.map(item => item.activityId), [first.activityId]);
  assert.ok(page1.body.nextCursor);
  params.set('cursor', page1.body.nextCursor);
  const page2 = await t.request('GET', `/activities?${params}`, { cookie });
  assert.equal(page2.status, 200);
  assert.deepEqual(page2.body.items.map(item => item.activityId), [second.activityId]);
  assert.equal(page2.body.nextCursor, null);
});

test('M01：无效分页游标统一返回 400', async () => {
  const cookie = await t.login('A');
  const cursor = Buffer.from('null').toString('base64url');
  const res = await t.request('GET', `/activities?cursor=${cursor}`, { cookie });
  assert.equal(res.status, 400);
  assert.equal(res.body.error.code, 'INVALID_INPUT');
});

test('M01：活动查询拒绝不存在的起止日期', async () => {
  const cookie = await t.login('A');
  for (const key of ['startFrom', 'startTo']) {
    const params = new URLSearchParams({ [key]: '2027-02-29T00:30:00+08:00' });
    const res = await t.request('GET', `/activities?${params}`, { cookie });
    assert.equal(res.status, 400);
    assert.equal(res.body.error.code, 'INVALID_INPUT');
  }
});

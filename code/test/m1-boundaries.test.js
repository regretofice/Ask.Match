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

test('M06：两笔待审申请并发争最后一席，一笔 ACCEPTED、一笔 WAITLISTED，重放不重复占席', async () => {
  const organizer = await t.login('O');
  const first = await t.login('A');
  const winnerCandidates = [await t.login('B'), await t.login('X')];
  const activity = await t.startActivity(organizer, { capacity: 2 });

  // 先占一席，使余量为 1。
  const firstApply = await t.apply(first, activity.activityId);
  assert.equal(firstApply.status, 201);
  const firstAccepted = await t.decide(organizer, firstApply.body.applicationId, 'ACCEPT');
  assert.equal(firstAccepted.status, 200);
  assert.equal(firstAccepted.body.remainingSlots, 1);

  const submitted = [];
  for (const cookie of winnerCandidates) {
    const res = await t.apply(cookie, activity.activityId);
    assert.equal(res.status, 201);
    submitted.push(res.body);
  }

  const [d1, d2] = await Promise.all([
    t.decide(organizer, submitted[0].applicationId, 'ACCEPT'),
    t.decide(organizer, submitted[1].applicationId, 'ACCEPT'),
  ]);
  assert.equal(d1.status, 200);
  assert.equal(d2.status, 200);
  const statuses = [d1.body.status, d2.body.status].sort();
  assert.deepEqual(statuses, ['ACCEPTED', 'WAITLISTED']);
  assert.equal(d1.body.remainingSlots, 0);
  assert.equal(d2.body.remainingSlots, 0);
  assert.equal(d1.body.arrangementVersion, 1);
  assert.equal(d2.body.arrangementVersion, 1);

  const winnerIndex = d1.body.status === 'ACCEPTED' ? 0 : 1;
  const winner = submitted[winnerIndex];
  const loser = submitted[1 - winnerIndex];
  const winnerCookie = winnerCandidates[winnerIndex];
  const loserCookie = winnerCandidates[1 - winnerIndex];

  // 接受通知只发给胜出者；转候补不发接受通知。
  const winnerInbox = await t.notifications(winnerCookie);
  assert.equal(winnerInbox.items.filter((n) => n.type === 'APPLICATION_ACCEPTED').length, 1);
  const loserInbox = await t.notifications(loserCookie);
  assert.equal(loserInbox.items.filter((n) => n.type === 'APPLICATION_ACCEPTED').length, 0);
  assert.equal(await t.count(
    "SELECT count(*) FROM notification_event WHERE event = 'APPLICATION_ACCEPTED'",
  ), 2); // 第一位申请者 + 胜出者

  // 重试胜出决定：返回当前 ACCEPTED，不再占席、不再发通知。
  const replay = await t.decide(organizer, winner.applicationId, 'ACCEPT');
  assert.equal(replay.status, 200);
  assert.equal(replay.body.status, 'ACCEPTED');
  assert.equal(replay.body.remainingSlots, 0);
  assert.equal(await t.count(
    "SELECT count(*) FROM notification_event WHERE event = 'APPLICATION_ACCEPTED'",
  ), 2);

  // 胜出者确认沿用预留席，余量仍为 0。
  const confirmed = await t.confirm(winnerCookie, winner.applicationId, 1);
  assert.equal(confirmed.status, 200);
  assert.equal(confirmed.body.status, 'CONFIRMED');
  assert.equal(confirmed.body.inRoster, true);
  assert.equal(confirmed.body.remainingSlots, 0);
  const confirmedReplay = await t.confirm(winnerCookie, winner.applicationId, 1);
  assert.equal(confirmedReplay.status, 200);
  assert.equal(confirmedReplay.body.status, 'CONFIRMED');
  assert.equal(confirmedReplay.body.remainingSlots, 0);
  assert.equal(await t.count(
    "SELECT count(*) FROM notification_event WHERE event = 'APPLICATION_ACCEPTED'",
  ), 2);

  // 败者仍在候补；另一份决定未被覆盖。
  const loserDetail = await t.detail(loserCookie, activity.activityId);
  assert.equal(loserDetail.body.myApplication.status, 'WAITLISTED');
  assert.equal(loserDetail.body.remainingSlots, 0);
  assert.equal(await t.count(
    `SELECT count(*) FROM application
     WHERE activity_id = $1 AND status IN ('ACCEPTED','CONFIRMED','PENDING_RECONFIRMATION')`,
    [activity.activityId],
  ), 2);
});

test('M09：确认超时释放预留席、不自动确认，迟到确认不能恢复名额', async () => {
  const organizer = await t.login('O');
  const applicant = await t.login('A');
  const other = await t.login('B');
  const activity = await t.startActivity(organizer, { capacity: 2 });
  const submitted = await t.apply(applicant, activity.activityId);
  assert.equal(submitted.status, 201);
  const accepted = await t.decide(organizer, submitted.body.applicationId, 'ACCEPT');
  assert.equal(accepted.status, 200);
  assert.equal(accepted.body.status, 'ACCEPTED');
  assert.equal(accepted.body.remainingSlots, 1);
  const deadline = accepted.body.confirmationDeadline;
  assert.ok(deadline);

  // 推进到确认截止时刻；先查询详情，确认系统没有把报名自动改成 CONFIRMED。
  t.clock.set(deadline);
  const atDeadline = await t.detail(applicant, activity.activityId);
  assert.equal(atDeadline.status, 200);
  assert.equal(atDeadline.body.activityStatus, 'SCHEDULED');
  assert.equal(atDeadline.body.rosterLocked, false);
  assert.equal(atDeadline.body.myApplication.status, 'EXPIRED');
  assert.equal(atDeadline.body.myApplication.statusReason, 'CONFIRMATION_EXPIRED');
  assert.equal(atDeadline.body.myApplication.inRoster, false);
  assert.equal(atDeadline.body.confirmedParticipants.length, 0);
  assert.equal(atDeadline.body.remainingSlots, 2);

  // 迟到确认被拒绝，不能恢复名额。
  const late = await t.confirm(applicant, submitted.body.applicationId, 1);
  assert.equal(late.status, 409);
  assert.equal(late.body.error.code, 'CONFLICT');
  assert.equal(late.body.error.reason, 'CONFIRMATION_EXPIRED');
  assert.equal(late.body.remainingSlots, 2);
  const lateAgain = await t.confirm(applicant, submitted.body.applicationId, 1);
  assert.equal(lateAgain.status, 409);
  assert.equal(lateAgain.body.error.reason, 'CONFIRMATION_EXPIRED');
  assert.equal(await t.count(
    'SELECT count(*) FROM application WHERE application_id = $1 AND status = $2 AND status_reason = $3',
    [submitted.body.applicationId, 'EXPIRED', 'CONFIRMATION_EXPIRED'],
  ), 1);
  assert.equal(await t.count(
    "SELECT count(*) FROM application WHERE activity_id = $1 AND status IN ('ACCEPTED','CONFIRMED','PENDING_RECONFIRMATION')",
    [activity.activityId],
  ), 0);

  // 释放出的名额可被后来的申请正常占用。
  const nextApply = await t.apply(other, activity.activityId);
  assert.equal(nextApply.status, 201);
  assert.equal(nextApply.body.status, 'SUBMITTED');
  assert.equal(nextApply.body.remainingSlots, 2);
  const nextAccepted = await t.decide(organizer, nextApply.body.applicationId, 'ACCEPT');
  assert.equal(nextAccepted.status, 200);
  assert.equal(nextAccepted.body.status, 'ACCEPTED');
  assert.equal(nextAccepted.body.remainingSlots, 1);

  // 原报名仍为 EXPIRED，未因再次确认或新审批恢复。
  const original = await t.detail(applicant, activity.activityId);
  assert.equal(original.body.myApplication.status, 'EXPIRED');
  assert.equal(original.body.myApplication.statusReason, 'CONFIRMATION_EXPIRED');
  assert.equal(original.body.myApplication.inRoster, false);
});

test('M11：锁定时刻未审批申请转 EXPIRED/ROSTER_LOCKED，审批返回 409 且只通知一次', async () => {
  const organizer = await t.login('O');
  const applicant = await t.login('A');
  const outsider = await t.login('B');
  const activity = await t.startActivity(organizer, { capacity: 2 });
  const submitted = await t.apply(applicant, activity.activityId);
  assert.equal(submitted.status, 201);
  const applicationId = submitted.body.applicationId;
  const lockAt = new Date(new Date(activity.startAt).getTime() - 5 * 60 * 1000);

  // 剩余待审在锁定时刻仍未审批。
  t.clock.set(lockAt);
  const approval = await t.decide(organizer, applicationId, 'ACCEPT');
  assert.equal(approval.status, 409);
  assert.equal(approval.body.error.code, 'CONFLICT');
  assert.equal(approval.body.error.reason, 'ROSTER_LOCKED');
  assert.equal(approval.body.remainingSlots, 2);

  const detail = await t.detail(applicant, activity.activityId);
  assert.equal(detail.body.rosterLocked, true);
  assert.equal(detail.body.activityStatus, 'SCHEDULED');
  assert.equal(detail.body.myApplication.status, 'EXPIRED');
  assert.equal(detail.body.myApplication.statusReason, 'ROSTER_LOCKED');
  assert.equal(detail.body.myApplication.inRoster, false);
  assert.equal(detail.body.remainingSlots, 2);
  assert.equal(detail.body.canJoinWaitlist, false);

  // 移出待审批列表，但按 EXPIRED 回查可见。
  const pending = await t.applications(organizer, activity.activityId, '?status=SUBMITTED');
  assert.equal(pending.status, 200);
  assert.equal(pending.body.items.length, 0);
  assert.equal(pending.body.remainingSlots, 2);
  const expired = await t.applications(organizer, activity.activityId, '?status=EXPIRED');
  assert.equal(expired.body.items.length, 1);
  assert.equal(expired.body.items[0].applicationId, applicationId);
  assert.equal(expired.body.items[0].statusReason, 'ROSTER_LOCKED');

  // 申请人一条失效通知；重复审批/重跑到期任务不重复通知。
  const inbox = await t.notifications(applicant);
  assert.equal(inbox.items.filter((n) => n.type === 'APPLICATION_EXPIRED').length, 1);
  assert.equal(inbox.items.filter((n) => n.type === 'APPLICATION_ACCEPTED').length, 0);
  assert.equal(inbox.items.filter((n) => n.type === 'APPLICATION_REJECTED').length, 0);
  const retry = await t.decide(organizer, applicationId, 'ACCEPT');
  assert.equal(retry.status, 409);
  assert.equal(retry.body.error.reason, 'ROSTER_LOCKED');
  const replay = await t.apply(applicant, activity.activityId);
  assert.equal(replay.status, 200);
  assert.equal(replay.body.applicationId, applicationId);
  assert.equal(replay.body.status, 'EXPIRED');
  assert.equal(replay.body.statusReason, 'ROSTER_LOCKED');
  const jobs1 = await t.request('POST', '/internal/jobs/run');
  assert.equal(jobs1.status, 200);
  const jobs2 = await t.request('POST', '/internal/jobs/run');
  assert.equal(jobs2.status, 200);
  const inboxAfter = await t.notifications(applicant);
  assert.equal(inboxAfter.items.filter((n) => n.type === 'APPLICATION_EXPIRED').length, 1);

  // 锁定后新报名与候补入口都关闭，不新建记录。
  const lateApply = await t.apply(outsider, activity.activityId, 'APPLY');
  assert.equal(lateApply.status, 409);
  assert.equal(lateApply.body.error.reason, 'ROSTER_LOCKED');
  const lateWaitlist = await t.apply(outsider, activity.activityId, 'JOIN_WAITLIST');
  assert.equal(lateWaitlist.status, 409);
  assert.equal(lateWaitlist.body.error.reason, 'ROSTER_LOCKED');
  assert.equal(await t.count('SELECT count(*) FROM application WHERE activity_id = $1', [activity.activityId]), 1);
});

test('M12：补位邀请拒绝与超时分别落库，报名均为 WAITLIST_ENDED，锁定前只顺延一次', async () => {
  const organizer = await t.login('O');
  const expiring = await t.login('A');
  const confirmedUser = await t.login('B');
  const [cUser, dUser, eUser] = await t.createUsers(3, { prefix: 'wlf', nicknamePrefix: '候补者' });
  const activity = await t.startActivity(organizer, { capacity: 2 });

  const expiringApply = await t.apply(expiring, activity.activityId);
  assert.equal(expiringApply.status, 201);
  const expiringAccepted = await t.decide(organizer, expiringApply.body.applicationId, 'ACCEPT');
  assert.equal(expiringAccepted.status, 200);
  assert.equal(expiringAccepted.body.status, 'ACCEPTED');
  const expiringDeadline = expiringAccepted.body.confirmationDeadline;

  const confirmedApply = await t.apply(confirmedUser, activity.activityId);
  assert.equal(confirmedApply.status, 201);
  const confirmedAccepted = await t.decide(organizer, confirmedApply.body.applicationId, 'ACCEPT');
  assert.equal(confirmedAccepted.status, 200);
  assert.equal(confirmedAccepted.body.remainingSlots, 0);
  const confirmed = await t.confirm(confirmedUser, confirmedApply.body.applicationId, 1);
  assert.equal(confirmed.status, 200);
  assert.equal(confirmed.body.status, 'CONFIRMED');

  // 满员且未锁定：APPLY 不建档，只有本人选择 JOIN_WAITLIST 才入队。
  const fullApply = await t.apply(cUser.cookie, activity.activityId, 'APPLY');
  assert.equal(fullApply.status, 409);
  assert.equal(fullApply.body.error.reason, 'NO_SLOTS');
  const cWait = await t.apply(cUser.cookie, activity.activityId, 'JOIN_WAITLIST');
  assert.equal(cWait.status, 201);
  assert.equal(cWait.body.status, 'WAITLISTED');
  const dWait = await t.apply(dUser.cookie, activity.activityId, 'JOIN_WAITLIST');
  assert.equal(dWait.status, 201);
  assert.equal(dWait.body.status, 'WAITLISTED');
  const eWait = await t.apply(eUser.cookie, activity.activityId, 'JOIN_WAITLIST');
  assert.equal(eWait.status, 201);
  assert.equal(eWait.body.status, 'WAITLISTED');

  // 已接受者 A 不确认，到达其确认截止点：释放席位并只邀请队首 C。
  t.clock.set(expiringDeadline);
  const aLate = await t.confirm(expiring, expiringApply.body.applicationId, 1);
  assert.equal(aLate.status, 409);
  assert.equal(aLate.body.error.reason, 'CONFIRMATION_EXPIRED');

  const cDetail = await t.detail(cUser.cookie, activity.activityId);
  assert.equal(cDetail.body.myApplication.status, 'WAITLIST_OFFERED');
  assert.equal(cDetail.body.myApplication.inRoster, false);
  assert.equal(cDetail.body.remainingSlots, 1);
  const cOfferNotice = (await t.notifications(cUser.cookie)).items
    .find((n) => n.type === 'WAITLIST_OFFERED' && n.applicationId === cWait.body.applicationId);
  assert.ok(cOfferNotice, 'C 必须在 1 分钟内收到补位邀请（站内）');
  assert.ok(cOfferNotice.offerId);
  assert.equal(cOfferNotice.confirmationDeadline, new Date(t.clock.now().getTime() + 30 * 60 * 1000).toISOString());
  assert.equal(await t.count(
    "SELECT count(*) FROM waitlist_offer WHERE status = 'OPEN'",
  ), 1, '同一时刻只应有一个进行中的邀请');
  const dBefore = await t.detail(dUser.cookie, activity.activityId);
  assert.equal(dBefore.body.myApplication.status, 'WAITLISTED');
  const eBefore = await t.detail(eUser.cookie, activity.activityId);
  assert.equal(eBefore.body.myApplication.status, 'WAITLISTED');

  // C 拒绝：报名 WAITLIST_ENDED、邀请 DECLINED、不记失约，只顺延给下一个 D。
  const cOfferId = cOfferNotice.offerId;
  const cDeclined = await t.respondOffer(cUser.cookie, cWait.body.applicationId, cOfferId, 'DECLINE');
  assert.equal(cDeclined.status, 200);
  assert.equal(cDeclined.body.status, 'WAITLIST_ENDED');
  assert.equal(cDeclined.body.statusReason, null);
  assert.equal(cDeclined.body.inRoster, false);
  assert.equal(cDeclined.body.remainingSlots, 1);
  assert.equal(await t.count(
    "SELECT count(*) FROM waitlist_offer WHERE offer_id = $1 AND status = 'DECLINED'",
    [cOfferId],
  ), 1);

  const dNotice = (await t.notifications(dUser.cookie)).items
    .find((n) => n.type === 'WAITLIST_OFFERED' && n.applicationId === dWait.body.applicationId);
  assert.ok(dNotice, 'C 拒绝后 D 应收到补位邀请');
  const dDetail = await t.detail(dUser.cookie, activity.activityId);
  assert.equal(dDetail.body.myApplication.status, 'WAITLIST_OFFERED');
  const eStill = await t.detail(eUser.cookie, activity.activityId);
  assert.equal(eStill.body.myApplication.status, 'WAITLISTED');
  assert.equal(await t.count("SELECT count(*) FROM waitlist_offer WHERE status = 'OPEN'"), 1);

  // 重复旧答复：相同 DECLINE 幂等返回，不再次顺延；改用 CONFIRM 不能复活旧邀请。
  const cDeclineReplay = await t.respondOffer(cUser.cookie, cWait.body.applicationId, cOfferId, 'DECLINE');
  assert.equal(cDeclineReplay.status, 200);
  assert.equal(cDeclineReplay.body.status, 'WAITLIST_ENDED');
  assert.equal(await t.count("SELECT count(*) FROM waitlist_offer WHERE status = 'OPEN'"), 1);
  const eAfterReplay = await t.detail(eUser.cookie, activity.activityId);
  assert.equal(eAfterReplay.body.myApplication.status, 'WAITLISTED');
  const cOldConfirm = await t.respondOffer(cUser.cookie, cWait.body.applicationId, cOfferId, 'CONFIRM');
  assert.equal(cOldConfirm.status, 409);
  assert.equal(cOldConfirm.body.error.code, 'CONFLICT');
  assert.equal(cOldConfirm.body.error.reason, 'OFFER_EXPIRED');

  // 推进到 D 的邀请截止点：邀请 EXPIRED、报名 WAITLIST_ENDED、只顺延给 E。
  t.clock.set(dNotice.confirmationDeadline);
  const dLate = await t.respondOffer(dUser.cookie, dWait.body.applicationId, dNotice.offerId, 'CONFIRM');
  assert.equal(dLate.status, 409);
  assert.equal(dLate.body.error.reason, 'OFFER_EXPIRED');
  assert.equal(dLate.body.remainingSlots, 1);
  assert.equal(await t.count(
    "SELECT count(*) FROM waitlist_offer WHERE offer_id = $1 AND status = 'EXPIRED'",
    [dNotice.offerId],
  ), 1);

  const eNotice = (await t.notifications(eUser.cookie)).items
    .find((n) => n.type === 'WAITLIST_OFFERED' && n.applicationId === eWait.body.applicationId);
  assert.ok(eNotice, 'D 超时后 E 应收到补位邀请');
  assert.equal(await t.count("SELECT count(*) FROM waitlist_offer WHERE status = 'OPEN'"), 1);
  const dDetailAfter = await t.detail(dUser.cookie, activity.activityId);
  assert.equal(dDetailAfter.body.myApplication.status, 'WAITLIST_ENDED');
  assert.equal(dDetailAfter.body.myApplication.statusReason, null);
  assert.equal(dDetailAfter.body.myApplication.inRoster, false);

  // 旧邀请重复答复仍不可用，报名保持终态。
  const dReplay = await t.respondOffer(dUser.cookie, dWait.body.applicationId, dNotice.offerId, 'CONFIRM');
  assert.equal(dReplay.status, 409);
  assert.equal(dReplay.body.error.reason, 'OFFER_EXPIRED');
  assert.equal(await t.count(
    `SELECT count(*) FROM application WHERE application_id = ANY($1::bigint[]) AND status = 'WAITLIST_ENDED'`,
    [[cWait.body.applicationId, dWait.body.applicationId]],
  ), 2);

  // E 确认有效邀请：原报名 ID 不变，进入名单，占用释放出的席位。
  const eConfirmed = await t.respondOffer(eUser.cookie, eWait.body.applicationId, eNotice.offerId, 'CONFIRM');
  assert.equal(eConfirmed.status, 200);
  assert.equal(eConfirmed.body.applicationId, eWait.body.applicationId);
  assert.equal(eConfirmed.body.status, 'CONFIRMED');
  assert.equal(eConfirmed.body.inRoster, true);
  assert.equal(eConfirmed.body.remainingSlots, 0);
  assert.equal(await t.count(
    "SELECT count(*) FROM waitlist_offer WHERE offer_id = $1 AND status = 'ACCEPTED'",
    [eNotice.offerId],
  ), 1);

  // 拒绝或超时都不记失约。
  assert.equal(await t.count(
    `SELECT count(*) FROM app_user WHERE user_id = ANY($1::bigint[]) AND current_no_show_count <> 0`,
    [[cUser.userId, dUser.userId]],
  ), 0);
  // C、D 各只有一条补位邀请通知；重复答复不重复发通知。
  assert.equal((await t.notifications(cUser.cookie)).items.filter((n) => n.type === 'WAITLIST_OFFERED').length, 1);
  assert.equal((await t.notifications(dUser.cookie)).items.filter((n) => n.type === 'WAITLIST_OFFERED').length, 1);
});

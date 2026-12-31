'use strict';

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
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

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, index)];
}

test('N01：余量 10 时 200 人并发申请满足 2 秒目标；并发审批与确认不超过 10 席', async () => {
  const organizer = await t.login('O');
  // 容量 11：发起者自动确认占 1 席，剩余公开名额为 10（即原 N01 场景的余量 10）。
  const activity = await t.startActivity(organizer, { capacity: 11 });
  const users = await t.createUsers(200, { prefix: 'n01u', nicknamePrefix: '并发用户' });

  // 200 个不同用户同步发起普通申请，逐笔记录完整响应耗时。
  const submitStart = performance.now();
  const submitResults = await Promise.all(users.map(async (user) => {
    const startedAt = performance.now();
    const res = await t.apply(user.cookie, activity.activityId);
    return {
      status: res.status,
      body: res.body,
      latencyMs: performance.now() - startedAt,
    };
  }));
  const submitWallMs = performance.now() - submitStart;

  assert.equal(submitResults.filter((r) => r.status === 201).length, 200);
  const applicationIds = new Set(submitResults.map((r) => r.body.applicationId));
  assert.equal(applicationIds.size, 200);
  assert.equal(submitResults.filter((r) => r.body.status === 'SUBMITTED').length, 200);
  assert.equal(await t.count(
    'SELECT count(*) FROM application WHERE activity_id = $1',
    [activity.activityId],
  ), 201);

  const latencies = submitResults.map((r) => r.latencyMs).sort((a, b) => a - b);
  const under2s = latencies.filter((ms) => ms <= 2000).length;
  const metrics = {
    scenario: 'N01',
    concurrentSubmissions: 200,
    capacity: 11,
    organizerSeats: 1,
    availableSeats: 10,
    successStatus201: 200,
    within2s: under2s,
    within2sPercent: Number(((under2s / latencies.length) * 100).toFixed(1)),
    submitWallMs: Number(submitWallMs.toFixed(1)),
    p50Ms: Number(percentile(latencies, 50).toFixed(1)),
    p95Ms: Number(percentile(latencies, 95).toFixed(1)),
    p99Ms: Number(percentile(latencies, 99).toFixed(1)),
    maxMs: Number(latencies[latencies.length - 1].toFixed(1)),
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
    executedAt: new Date().toISOString(),
  };
  console.log(`N01_METRICS ${JSON.stringify(metrics)}`);
  if (process.env.M1_METRICS_FILE) {
    fs.mkdirSync(path.dirname(process.env.M1_METRICS_FILE), { recursive: true });
    fs.writeFileSync(process.env.M1_METRICS_FILE, `${JSON.stringify(metrics, null, 2)}\n`);
  }
  assert.ok(under2s >= 190, `2 秒内完成 ${under2s}/200，未达到至少 190 笔`);

  // 仍有 10 个余量：SUBMITTED 不占席。
  const afterSubmit = await t.detail(organizer, activity.activityId);
  assert.equal(afterSubmit.body.remainingSlots, 10);

  // 发起者收到 200 条新申请通知（分页读取）。
  const firstPage = await t.notifications(organizer, '?limit=100');
  assert.equal(firstPage.items.length, 100);
  assert.ok(firstPage.nextCursor);
  const secondPage = await t.notifications(organizer, `?limit=100&cursor=${encodeURIComponent(firstPage.nextCursor)}`);
  assert.equal(secondPage.items.length, 100);
  assert.equal(secondPage.nextCursor, null);
  assert.equal(await t.count(
    "SELECT count(*) FROM notification_event WHERE event = 'APPLICATION_SUBMITTED'",
  ), 200);

  // 对同批 200 笔申请并发审批：严格只接受 10 笔，其余 190 笔转候补。
  const approvalStart = performance.now();
  const decisions = await Promise.all(submitResults.map(async (submitted) => {
    const res = await t.decide(organizer, submitted.body.applicationId, 'ACCEPT');
    return { applicationId: submitted.body.applicationId, status: res.status, body: res.body };
  }));
  const approvalWallMs = performance.now() - approvalStart;
  assert.equal(decisions.filter((d) => d.status === 200).length, 200);
  const accepted = decisions.filter((d) => d.body.status === 'ACCEPTED');
  const waitlisted = decisions.filter((d) => d.body.status === 'WAITLISTED');
  assert.equal(accepted.length, 10);
  assert.equal(waitlisted.length, 190);
  assert.equal(accepted.filter((d) => d.body.remainingSlots === 0).length >= 1, true);
  assert.equal(await t.count(
    `SELECT count(*) FROM application
     WHERE activity_id = $1 AND status IN ('ACCEPTED','CONFIRMED','PENDING_RECONFIRMATION')`,
    [activity.activityId],
  ), 11);
  assert.equal(await t.count(
    `SELECT count(*) FROM application WHERE activity_id = $1 AND status = 'WAITLISTED'`,
    [activity.activityId],
  ), 190);
  assert.equal(await t.count(
    "SELECT count(*) FROM notification_event WHERE event = 'APPLICATION_ACCEPTED'",
  ), 10);
  assert.equal(await t.count(
    "SELECT count(*) FROM notification n JOIN notification_event e ON e.event_id = n.event_id WHERE e.event = 'APPLICATION_ACCEPTED'",
  ), 10);

  // 10 位获接受者并发确认：全部成功且余量始终为 0，不二次扣减。
  const confirmations = await Promise.all(accepted.map(async (decision) => {
    const cookie = users[submitResults.findIndex((s) => s.body.applicationId === decision.applicationId)].cookie;
    return t.confirm(cookie, decision.applicationId, 1);
  }));
  assert.equal(confirmations.filter((r) => r.status === 200).length, 10);
  assert.equal(confirmations.filter((r) => r.body.status === 'CONFIRMED' && r.body.inRoster === true).length, 10);
  assert.equal(confirmations.filter((r) => r.body.remainingSlots === 0).length, 10);
  assert.equal(await t.count(
    `SELECT count(*) FROM application
     WHERE activity_id = $1 AND status IN ('ACCEPTED','CONFIRMED','PENDING_RECONFIRMATION')`,
    [activity.activityId],
  ), 11);
  assert.equal(await t.count(
    `SELECT count(*) FROM application WHERE activity_id = $1 AND status = 'CONFIRMED'`,
    [activity.activityId],
  ), 11);
  assert.equal(await t.count(
    "SELECT count(*) FROM notification_event WHERE event = 'APPLICATION_ACCEPTED'",
  ), 10);
  const finalDetail = await t.detail(organizer, activity.activityId);
  assert.equal(finalDetail.body.remainingSlots, 0);
  assert.equal(finalDetail.body.confirmedParticipants.length, 11);
  console.log(`N01_APPROVAL_METRICS ${JSON.stringify({
    approvalWallMs: Number(approvalWallMs.toFixed(1)),
    accepted: 10,
    waitlisted: 190,
    confirmed: 10,
    remainingAfterConfirm: 0,
  })}`);
});

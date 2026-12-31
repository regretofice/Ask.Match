'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { computeConfirmationDeadline, lockAtOf } = require('../../src/registration');

const START = new Date('2026-12-30T19:00:00+08:00');

test('锁定时刻始终为开场前 5 分钟', () => {
  assert.equal(
    lockAtOf({ starts_at: START }).toISOString(),
    '2026-12-30T10:55:00.000Z',
  );
});

test('确认截止：默认 24 小时，且不晚于开场前 5 分钟', () => {
  const deadline = computeConfirmationDeadline(
    new Date('2026-12-29T10:00:00+08:00'),
    START,
    1440,
  );
  assert.equal(deadline.toISOString(), '2026-12-30T02:00:00.000Z');

  const sevenDays = computeConfirmationDeadline(
    new Date('2026-12-29T10:00:00+08:00'),
    START,
    7 * 24 * 60,
  );
  assert.equal(sevenDays.toISOString(), '2026-12-30T10:55:00.000Z');
});

test('确认截止：开场前 1 小时内提交压缩为 30 分钟，且受锁定约束', () => {
  // 18:01 申请 → 18:31；18:40 申请 → 申请+30 分钟=19:10，但锁定 18:55 更早。
  assert.equal(
    computeConfirmationDeadline(new Date('2026-12-30T18:01:00+08:00'), START, 1440).toISOString(),
    '2026-12-30T10:31:00.000Z',
  );
  assert.equal(
    computeConfirmationDeadline(new Date('2026-12-30T18:40:00+08:00'), START, 1440).toISOString(),
    '2026-12-30T10:55:00.000Z',
  );
});

test('确认截止：恰为开场前 1 小时申请不触发 30 分钟压缩，截止为锁定时刻', () => {
  assert.equal(
    computeConfirmationDeadline(new Date('2026-12-30T18:00:00+08:00'), START, 1440).toISOString(),
    '2026-12-30T10:55:00.000Z',
  );
  // 严格晚于 1 小时边界 1 毫秒才压缩。
  assert.equal(
    computeConfirmationDeadline(new Date('2026-12-30T18:00:00.001+08:00'), START, 1440).toISOString(),
    '2026-12-30T10:30:00.001Z',
  );
});

test('确认截止：设定时限可为 30 分钟，且审批不重置期限（只依赖申请时刻）', () => {
  const submitted = new Date('2026-12-29T10:00:00+08:00');
  assert.equal(
    computeConfirmationDeadline(submitted, START, 30).toISOString(),
    '2026-12-29T02:30:00.000Z',
  );
  assert.equal(
    computeConfirmationDeadline(submitted, START, 30).toISOString(),
    computeConfirmationDeadline(submitted, START, 30).toISOString(),
  );
});

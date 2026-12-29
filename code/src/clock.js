'use strict';

function createSystemClock() {
  return { now: () => new Date() };
}

/**
 * 可推进的测试时钟。业务代码只调用 clock.now()，不直接依赖系统时间，
 * 以便验收 M09/M11/M12 的截止点和锁定边界。
 */
function createMutableClock(iso = '2026-12-29T10:00:00.000Z') {
  let current = new Date(iso).getTime();
  return {
    now: () => new Date(current),
    set(value) {
      current = value instanceof Date ? value.getTime() : new Date(value).getTime();
    },
    advance(ms) {
      current += ms;
    },
  };
}

module.exports = { createSystemClock, createMutableClock };


'use strict';

function intFromEnv(value, fallback, name) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`${name} 必须是正整数`);
  }
  return n;
}

function boolFromEnv(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  return String(value).toLowerCase() === 'true';
}

/**
 * 应用配置。所有与进程环境相关的取值集中在这里，便于测试注入。
 */
function loadConfig(env = process.env) {
  const nodeEnv = env.NODE_ENV || 'development';
  const hasPgEnv = Boolean(env.PGHOST || env.PGDATABASE || env.PGUSER);
  const databaseUrl = env.DATABASE_URL
    || (hasPgEnv ? undefined : 'postgres://postgres:postgres@127.0.0.1:5432/askmatch');

  return {
    nodeEnv,
    databaseUrl,
    port: intFromEnv(env.PORT, 3000, 'PORT'),
    // Windows 演示机上并发新建大量连接会拖慢首批申请，同一活动的写入本就需要排队取锁。
    pgPoolMax: intFromEnv(env.PG_POOL_MAX, process.platform === 'win32' ? 4 : 20, 'PG_POOL_MAX'),
    testIdentityEnabled: boolFromEnv(env.M1_TEST_IDENTITY, nodeEnv !== 'production'),
    cookieSecure: boolFromEnv(env.COOKIE_SECURE, nodeEnv === 'production'),
    sessionCookie: 'askmatch_session',
    sessionDays: 7,
    // 普通接受报名的确认窗口默认值，与 schema.sql 的列默认值一致。
    defaultConfirmationWindowMinutes: 1440,
    offerWindowMinutes: intFromEnv(env.OFFER_WINDOW_MINUTES, 30, 'OFFER_WINDOW_MINUTES'),
    jobIntervalMs: intFromEnv(env.JOB_INTERVAL_MS, 15000, 'JOB_INTERVAL_MS'),
    logErrors: env.NODE_ENV !== 'test',
  };
}

module.exports = { loadConfig };


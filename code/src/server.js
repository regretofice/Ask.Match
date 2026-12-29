'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { loadConfig } = require('./config');
const { createPool } = require('./db');
const { createSystemClock } = require('./clock');
const { createApp } = require('./app');
const { runDueWork } = require('./registration');

/** 读取 code/.env（可选）。不覆盖已存在的进程环境变量。 */
function loadDotEnv(file) {
  if (!fs.existsSync(file)) return;
  const text = fs.readFileSync(file, 'utf8');
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"'))
      || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

loadDotEnv(path.join(__dirname, '..', '.env'));

const config = loadConfig();
const pool = createPool(config);
const clock = createSystemClock();
const app = createApp({ pool, clock, config });

const server = app.listen(config.port, () => {
  console.log(`Ask.Match M1 已启动: http://127.0.0.1:${config.port} (${config.nodeEnv})`);
  if (config.testIdentityEnabled) {
    console.log('测试身份模式已开启：/auth/test-identities 可查看 O/A/B/X/R。');
  }
});

const timer = setInterval(() => {
  runDueWork(pool, clock.now(), config).catch((err) => {
    console.error('[jobs]', err.message);
  });
}, config.jobIntervalMs);
timer.unref?.();

runDueWork(pool, clock.now(), config).catch((err) => {
  console.error('[jobs]', err.message);
});

function shutdown() {
  clearInterval(timer);
  server.close(() => {
    pool.end().finally(() => process.exit(0));
  });
  setTimeout(() => process.exit(1), 5000).unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);


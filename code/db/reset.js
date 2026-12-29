'use strict';

const { loadConfig } = require('../src/config');
const { createPool } = require('../src/db');
const { resetSchema } = require('../src/db-admin');

async function main() {
  const config = loadConfig();
  if (config.nodeEnv === 'production') {
    throw new Error('拒绝在 production 环境重置 schema');
  }
  const pool = createPool(config);
  try {
    await resetSchema(pool);
    console.log('askmatch schema 已按 doc/设计/schema.sql 重建');
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err.stack || err.message);
  process.exitCode = 1;
});


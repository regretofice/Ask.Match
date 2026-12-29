'use strict';

const { loadConfig } = require('../src/config');
const { createPool } = require('../src/db');
const { seedTestIdentities, IDENTITIES } = require('../src/test-identities');

async function main() {
  const config = loadConfig();
  const pool = createPool(config);
  try {
    await seedTestIdentities(pool);
    console.log(`已写入测试身份: ${Object.keys(IDENTITIES).join(' / ')}`);
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err.stack || err.message);
  process.exitCode = 1;
});


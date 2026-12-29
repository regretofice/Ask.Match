'use strict';

const { Pool } = require('pg');

function createPool(config) {
  const pool = config.databaseUrl
    ? new Pool({
      connectionString: config.databaseUrl,
      max: config.pgPoolMax || 20,
      idleTimeoutMillis: 10000,
      connectionTimeoutMillis: 10000,
      options: '-c search_path=askmatch,public',
    })
    : new Pool({
      max: config.pgPoolMax || 20,
      idleTimeoutMillis: 10000,
      connectionTimeoutMillis: 10000,
      options: '-c search_path=askmatch,public',
    });
  // 空闲连接被服务器断开时避免进程因未处理的 error 事件退出。
  pool.on('error', (err) => {
    if (config.logErrors) console.error('[pg pool]', err.message);
  });
  return pool;
}

async function withTransaction(pool, fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // 保留原始错误；连接已被服务器终止时回滚可能失败。
    }
    throw err;
  } finally {
    client.release();
  }
}

module.exports = { createPool, withTransaction };

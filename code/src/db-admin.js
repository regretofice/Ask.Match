'use strict';

const fs = require('node:fs');
const path = require('node:path');

const SCHEMA_PATH = path.resolve(__dirname, '..', '..', 'doc', '设计', 'schema.sql');

/**
 * 重建测试/开发数据库的 askmatch schema。
 * schema.sql 是唯一物理设计来源，本函数不修改它。
 */
async function resetSchema(pool) {
  await pool.query('DROP SCHEMA IF EXISTS askmatch CASCADE');
  const sql = fs.readFileSync(SCHEMA_PATH, 'utf8');
  await pool.query(sql);
}

module.exports = { resetSchema, SCHEMA_PATH };


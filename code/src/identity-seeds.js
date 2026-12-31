'use strict';

const crypto = require('node:crypto');

/**
 * M1 测试身份（测试计划 §2 的 O、A、B、X、R）。
 * 只在测试/开发环境启用；正式账户注册与校园 SSO 不属于 M1。
 */
const IDENTITIES = Object.freeze({
  O: Object.freeze({ key: 'O', loginName: 'testo', nickname: '发起者O', isOperator: false }),
  A: Object.freeze({ key: 'A', loginName: 'testa', nickname: '参与者A', isOperator: false }),
  B: Object.freeze({ key: 'B', loginName: 'testb', nickname: '参与者B', isOperator: false }),
  X: Object.freeze({ key: 'X', loginName: 'testx', nickname: '路人X', isOperator: false }),
  R: Object.freeze({ key: 'R', loginName: 'testr', nickname: '运营R', isOperator: true }),
});

function hashStudentId(key) {
  return crypto.createHash('sha256').update(`askmatch-test-identity:${key}`).digest();
}

/**
 * 幂等写入 5 个虚构测试账号及资料。不会清空既有数据。
 */
async function seedTestIdentities(pool) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const def of Object.values(IDENTITIES)) {
      const account = await client.query(
        `INSERT INTO account (login_name, student_id_hash, password_hash)
         VALUES ($1, $2, $3)
         ON CONFLICT (login_name) DO UPDATE SET login_name = EXCLUDED.login_name
         RETURNING account_id`,
        [def.loginName, hashStudentId(def.key), 'TEST-IDENTITY-PROVISIONED'],
      );
      const accountId = account.rows[0].account_id;
      const existing = await client.query(
        'SELECT user_id FROM app_user WHERE account_id = $1',
        [accountId],
      );
      let userId;
      if (existing.rows[0]) {
        userId = existing.rows[0].user_id;
        await client.query(
          'UPDATE app_user SET is_operator = $2 WHERE user_id = $1',
          [userId, def.isOperator],
        );
      } else {
        const inserted = await client.query(
          `INSERT INTO app_user (account_id, is_operator)
           VALUES ($1, $2) RETURNING user_id`,
          [accountId, def.isOperator],
        );
        userId = inserted.rows[0].user_id;
      }
      await client.query(
        `INSERT INTO profile (user_id, nickname)
         VALUES ($1, $2)
         ON CONFLICT (user_id) DO UPDATE SET nickname = EXCLUDED.nickname`,
        [userId, def.nickname],
      );
    }
    await client.query('COMMIT');
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // 保留原始错误。
    }
    throw err;
  } finally {
    client.release();
  }
}

module.exports = { IDENTITIES, seedTestIdentities, hashStudentId };


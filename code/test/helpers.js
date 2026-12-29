'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { once } = require('node:events');
const { loadConfig } = require('../src/config');
const { createPool } = require('../src/db');
const { createMutableClock } = require('../src/clock');
const { createApp } = require('../src/app');
const { resetSchema } = require('../src/db-admin');
const { seedTestIdentities } = require('../src/test-identities');
const { hashToken } = require('../src/auth');

const DEFAULT_DATABASE_URL = 'postgres://postgres:postgres@127.0.0.1:5432/askmatch';
const BASE_TIME = '2026-12-29T10:00:00.000Z';

function cookieFromResponse(res) {
  const raw = typeof res.headers.getSetCookie === 'function'
    ? res.headers.getSetCookie()
    : [res.headers.get('set-cookie')];
  for (const line of raw) {
    if (!line) continue;
    const pair = line.split(';')[0];
    if (pair && !pair.endsWith('=')) return pair;
  }
  return undefined;
}

async function setup(overrides = {}) {
  const config = loadConfig({
    NODE_ENV: 'test',
    M1_TEST_IDENTITY: 'true',
    DATABASE_URL: process.env.DATABASE_URL || DEFAULT_DATABASE_URL,
    OFFER_WINDOW_MINUTES: '30',
    ...overrides,
  });
  const pool = createPool(config);
  await resetSchema(pool);
  await seedTestIdentities(pool);
  const clock = createMutableClock(BASE_TIME);
  const app = createApp({ pool, clock, config });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  async function request(method, path, { cookie, body, headers = {}, rawBody } = {}) {
    const finalHeaders = { ...headers };
    if (body !== undefined) finalHeaders['content-type'] = 'application/json';
    if (cookie) finalHeaders.cookie = cookie;
    const response = await fetch(baseUrl + path, {
      method,
      headers: finalHeaders,
      body: rawBody !== undefined ? rawBody : (body !== undefined ? JSON.stringify(body) : undefined),
    });
    const text = await response.text();
    let json = null;
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
    }
    return {
      status: response.status,
      body: json,
      text,
      headers: response.headers,
      cookie: cookieFromResponse(response),
    };
  }

  async function login(key) {
    const res = await request('POST', '/auth/test-login', { body: { as: key } });
    assert.equal(res.status, 200, `测试身份 ${key} 登录失败: ${res.text}`);
    assert.ok(res.cookie, '登录响应必须下发会话 Cookie');
    return res.cookie;
  }

  async function reset() {
    await resetSchema(pool);
    await seedTestIdentities(pool);
    clock.set(BASE_TIME);
  }

  async function startActivity(organizerCookie, overridesBody = {}) {
    const body = {
      type: 'SPORTS',
      startAt: new Date(clock.now().getTime() + 2 * 24 * 60 * 60 * 1000).toISOString(),
      location: '操场',
      capacity: 3,
      feeMode: 'AA',
      ...overridesBody,
    };
    const res = await request('POST', '/activities', { cookie: organizerCookie, body });
    assert.equal(res.status, 201, `发布活动失败: ${res.text}`);
    return res.body;
  }

  async function apply(cookie, activityId, intent = 'APPLY') {
    return request('POST', `/activities/${activityId}/applications`, {
      cookie,
      body: { intent },
    });
  }

  async function decide(cookie, applicationId, decision) {
    return request('POST', `/applications/${applicationId}/decision`, {
      cookie,
      body: { decision },
    });
  }

  async function confirm(cookie, applicationId, arrangementVersion = 1) {
    return request('POST', `/applications/${applicationId}/confirm`, {
      cookie,
      body: { arrangementVersion },
    });
  }

  async function respondOffer(cookie, applicationId, offerId, decision, arrangementVersion = 1) {
    return request('POST', `/applications/${applicationId}/waitlist-response`, {
      cookie,
      body: { offerId: String(offerId), decision, arrangementVersion },
    });
  }

  async function notifications(cookie, query = '') {
    const res = await request('GET', `/notifications${query}`, { cookie });
    assert.equal(res.status, 200, `读取收件箱失败: ${res.text}`);
    return res.body;
  }

  async function detail(cookie, activityId) {
    return request('GET', `/activities/${activityId}`, { cookie });
  }

  async function applications(cookie, activityId, query = '') {
    return request('GET', `/activities/${activityId}/applications${query}`, { cookie });
  }

  /**
   * 直接为 N01 等并发用例创建独立账号与有效会话。
   * 返回的 Cookie 可像测试身份一样用于业务请求，但不出现在业务响应中。
   */
  async function createUsers(count, { prefix = 'perf', nicknamePrefix = '并发用户' } = {}) {
    const users = [];
    const expiresAt = new Date(clock.now().getTime() + 7 * 24 * 60 * 60 * 1000);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      for (let i = 0; i < count; i += 1) {
        const suffix = String(i + 1).padStart(3, '0');
        const loginName = `${prefix}${suffix}`;
        const account = await client.query(
          `INSERT INTO account (login_name, student_id_hash, password_hash)
           VALUES ($1, $2, 'TEST-IDENTITY-PROVISIONED') RETURNING account_id`,
          [loginName, crypto.createHash('sha256').update(`test-user:${loginName}`).digest()],
        );
        const appUser = await client.query(
          `INSERT INTO app_user (account_id) VALUES ($1) RETURNING user_id`,
          [account.rows[0].account_id],
        );
        const userId = appUser.rows[0].user_id;
        await client.query(
          'INSERT INTO profile (user_id, nickname) VALUES ($1, $2)',
          [userId, `${nicknamePrefix}${i + 1}`],
        );
        const token = crypto.randomBytes(32).toString('base64url');
        await client.query(
          `INSERT INTO session (session_id, account_id, expires_at)
           VALUES ($1, $2, $3)`,
          [hashToken(token), account.rows[0].account_id, expiresAt],
        );
        users.push({
          userId: String(userId),
          loginName,
          cookie: `${config.sessionCookie}=${token}`,
        });
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
    return users;
  }

  async function count(sql, params = []) {
    const result = await pool.query(sql, params);
    const row = result.rows[0];
    return Number(row[Object.keys(row)[0]]);
  }

  async function close() {
    await new Promise((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
    await pool.end();
  }

  return {
    config,
    pool,
    clock,
    app,
    server,
    baseUrl,
    request,
    login,
    reset,
    startActivity,
    apply,
    decide,
    confirm,
    respondOffer,
    notifications,
    detail,
    applications,
    createUsers,
    count,
    close,
  };
}

module.exports = { setup, BASE_TIME, DEFAULT_DATABASE_URL };


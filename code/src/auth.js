'use strict';

const crypto = require('node:crypto');
const { AppError, unauthenticated, asyncHandler } = require('./errors');
const { IDENTITIES } = require('./identity-seeds');

const DAY_MS = 24 * 60 * 60 * 1000;

function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest();
}

function readCookie(req, name) {
  const header = req.headers && req.headers.cookie;
  if (!header) return null;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    if (key === name) {
      const value = part.slice(idx + 1).trim();
      try {
        return decodeURIComponent(value);
      } catch {
        return value;
      }
    }
  }
  return null;
}

function sessionCookie(token, config, expiresAt) {
  const parts = [
    `${config.sessionCookie}=${token}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${config.sessionDays * 24 * 60 * 60}`,
  ];
  if (expiresAt) parts.push(`Expires=${expiresAt.toUTCString()}`);
  if (config.cookieSecure) parts.push('Secure');
  return parts.join('; ');
}

function clearSessionCookie(config) {
  const parts = [
    `${config.sessionCookie}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0',
  ];
  if (config.cookieSecure) parts.push('Secure');
  return parts.join('; ');
}

/**
 * 为账号签发随机会话。数据库只保存会话令牌的 SHA-256 摘要。
 */
async function issueSession(db, clock, config, accountId) {
  const token = crypto.randomBytes(32).toString('base64url');
  const digest = hashToken(token);
  const now = clock.now();
  const expiresAt = new Date(now.getTime() + config.sessionDays * DAY_MS);
  await db.query(
    `INSERT INTO session (session_id, account_id, expires_at)
     VALUES ($1, $2, $3)`,
    [digest, accountId, expiresAt],
  );
  return { token, expiresAt };
}

/**
 * 校验会话。到期时刻相等即失效；账号关闭或会话已撤销时返回 null。
 * 剩余有效期不足 (sessionDays - 1) 天时续期，实现按天粒度的 7 天滑动过期。
 */
async function authenticate(pool, clock, config, token) {
  const now = clock.now();
  const result = await pool.query({
    name: 'authenticate-session',
    text: `SELECT s.session_id, s.expires_at, s.invalidated_at, s.account_id,
            a.closed_at, u.user_id, u.is_operator, p.nickname
     FROM session s
     JOIN account a ON a.account_id = s.account_id
     JOIN app_user u ON u.account_id = a.account_id
     LEFT JOIN profile p ON p.user_id = u.user_id
     WHERE s.session_id = $1`,
    values: [hashToken(token)],
  });
  const row = result.rows[0];
  if (!row) return null;
  if (row.invalidated_at !== null) return null;
  if (row.closed_at !== null) return null;
  if (new Date(row.expires_at).getTime() <= now.getTime()) return null;

  let expiresAt = new Date(row.expires_at);
  let renewed = false;
  const renewThreshold = now.getTime() + (config.sessionDays - 1) * DAY_MS;
  if (expiresAt.getTime() < renewThreshold) {
    const fresh = new Date(now.getTime() + config.sessionDays * DAY_MS);
    const updated = await pool.query(
      `UPDATE session
       SET expires_at = GREATEST(expires_at, $2)
       WHERE session_id = $1 AND invalidated_at IS NULL AND expires_at > $3
       RETURNING expires_at`,
      [row.session_id, fresh, now],
    );
    if (updated.rows[0]) {
      expiresAt = new Date(updated.rows[0].expires_at);
      renewed = true;
    }
  }

  return {
    accountId: row.account_id,
    userId: row.user_id,
    isOperator: row.is_operator,
    nickname: row.nickname || `用户${row.user_id}`,
    expiresAt,
    renewed,
  };
}

function attachSession({ pool, clock, config }) {
  return asyncHandler(async (req, res, next) => {
    req.auth = null;
    const token = readCookie(req, config.sessionCookie);
    if (!token) {
      next();
      return;
    }
    const auth = await authenticate(pool, clock, config, token);
    if (auth) {
      req.auth = {
        userId: String(auth.userId),
        accountId: String(auth.accountId),
        isOperator: auth.isOperator,
        nickname: auth.nickname,
        token,
      };
      if (auth.renewed) {
        res.setHeader('Set-Cookie', sessionCookie(token, config, auth.expiresAt));
      }
    }
    next();
  });
}

function requireAuth(req, res, next) {
  if (!req.auth) {
    next(unauthenticated());
    return;
  }
  next();
}

async function loginAsTestIdentity({ pool, clock, config, key }) {
  if (!config.testIdentityEnabled) {
    throw new AppError(404, 'NOT_FOUND', '资源不存在或不可见');
  }
  const identity = IDENTITIES[String(key || '').toUpperCase()];
  if (!identity) throw new AppError(400, 'INVALID_INPUT', '未知的测试身份');
  const result = await pool.query(
    `SELECT a.account_id, a.closed_at, u.user_id, u.is_operator, p.nickname
     FROM account a
     JOIN app_user u ON u.account_id = a.account_id
     LEFT JOIN profile p ON p.user_id = u.user_id
     WHERE a.login_name = $1`,
    [identity.loginName],
  );
  const row = result.rows[0];
  if (!row || row.closed_at !== null) {
    throw new AppError(404, 'NOT_FOUND', '测试身份尚未初始化，请先执行 npm run db:seed');
  }
  const session = await issueSession(pool, clock, config, row.account_id);
  return {
    token: session.token,
    expiresAt: session.expiresAt,
    user: {
      key: identity.key,
      userId: String(row.user_id),
      nickname: row.nickname || identity.nickname,
      isOperator: row.is_operator,
    },
  };
}

module.exports = {
  hashToken,
  readCookie,
  sessionCookie,
  clearSessionCookie,
  issueSession,
  authenticate,
  attachSession,
  requireAuth,
  loginAsTestIdentity,
};


'use strict';

const crypto = require('node:crypto');
const path = require('node:path');
const express = require('express');
const { loadConfig } = require('./config');
const {
  AppError,
  invalidInput,
  notFound,
  asyncHandler,
  sendError,
} = require('./errors');
const {
  attachSession,
  requireAuth,
  loginAsTestIdentity,
  sessionCookie,
  clearSessionCookie,
  hashToken,
} = require('./auth');
const { IDENTITIES } = require('./test-identities');
const { publishActivity, listActivities, getActivityDetail } = require('./activities');
const {
  submitApplication,
  decideApplication,
  confirmApplication,
  respondToWaitlistOffer,
  listActivityApplications,
  runDueWork,
} = require('./registration');
const { listNotifications } = require('./notifications');

/**
 * 组装 Express 应用。所有依赖（连接池、时钟、配置）由调用方注入，
 * 便于验收测试推进可控时钟。
 */
function createApp({ pool, clock, config = loadConfig({}), logger = console }) {
  const app = express();
  app.disable('x-powered-by');

  app.use((req, res, next) => {
    req.id = `req-${crypto.randomUUID()}`;
    res.setHeader('X-Request-Id', req.id);
    next();
  });
  app.use(express.json({ limit: '100kb' }));
  app.use(express.static(path.join(__dirname, '..', 'public')));
  app.use(attachSession({ pool, clock, config }));

  app.get('/healthz', (req, res) => {
    res.json({ status: 'ok', requestId: req.id });
  });

  // ---- 仅测试/开发环境启用的测试身份入口（不属于正式账户契约） ----
  app.post('/auth/test-login', asyncHandler(async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const result = await loginAsTestIdentity({
      pool, clock, config, key: body.as,
    });
    res.setHeader('Set-Cookie', sessionCookie(result.token, config, result.expiresAt));
    res.json({ ...result.user, requestId: req.id });
  }));

  app.get('/auth/test-identities', (req, res, next) => {
    if (!config.testIdentityEnabled) {
      next(notFound());
      return;
    }
    res.json({
      identities: Object.values(IDENTITIES).map((it) => ({
        key: it.key,
        nickname: it.nickname,
        isOperator: it.isOperator,
      })),
      requestId: req.id,
    });
  });

  app.get('/auth/me', requireAuth, (req, res) => {
    res.json({
      userId: req.auth.userId,
      nickname: req.auth.nickname,
      isOperator: req.auth.isOperator,
      requestId: req.id,
    });
  });

  app.post('/auth/logout', requireAuth, asyncHandler(async (req, res) => {
    await pool.query(
      `UPDATE session SET invalidated_at = $2
       WHERE session_id = $1 AND invalidated_at IS NULL`,
      [hashToken(req.auth.token), clock.now()],
    );
    res.setHeader('Set-Cookie', clearSessionCookie(config));
    res.json({ ok: true, requestId: req.id });
  }));

  // ---- 测试/演示环境手动触发到期任务；正式环境关闭 ----
  app.post('/internal/jobs/run', asyncHandler(async (req, res, next) => {
    if (!config.testIdentityEnabled) {
      next(notFound());
      return;
    }
    await runDueWork(pool, clock.now(), config);
    res.json({ status: 'ok', requestId: req.id });
  }));

  // ---- UC-01 / UC-02 活动 ----
  app.post('/activities', requireAuth, asyncHandler(async (req, res) => {
    const body = await publishActivity({
      pool, clock, config, auth: req.auth, body: req.body, requestId: req.id,
    });
    res.status(201).json(body);
  }));

  app.get('/activities', requireAuth, asyncHandler(async (req, res) => {
    const body = await listActivities({
      pool, clock, config, auth: req.auth, query: req.query, requestId: req.id,
    });
    res.json(body);
  }));

  app.get('/activities/:activityId', requireAuth, asyncHandler(async (req, res) => {
    const body = await getActivityDetail({
      pool, clock, config, auth: req.auth,
      activityId: req.params.activityId, requestId: req.id,
    });
    res.json(body);
  }));

  app.get('/activities/:activityId/applications', requireAuth, asyncHandler(async (req, res) => {
    const body = await listActivityApplications({
      pool, clock, config, auth: req.auth,
      activityId: req.params.activityId, query: req.query, requestId: req.id,
    });
    res.json(body);
  }));

  app.post('/activities/:activityId/applications', requireAuth, asyncHandler(async (req, res) => {
    const result = await submitApplication({
      pool, clock, config, auth: req.auth,
      activityId: req.params.activityId, body: req.body, requestId: req.id,
    });
    res.status(result.httpStatus).json(result.body);
  }));

  // ---- UC-03 审批、确认、候补答复 ----
  app.post('/applications/:applicationId/decision', requireAuth, asyncHandler(async (req, res) => {
    const result = await decideApplication({
      pool, clock, config, auth: req.auth,
      applicationId: req.params.applicationId, body: req.body, requestId: req.id,
    });
    res.status(result.httpStatus).json(result.body);
  }));

  app.post('/applications/:applicationId/confirm', requireAuth, asyncHandler(async (req, res) => {
    const result = await confirmApplication({
      pool, clock, config, auth: req.auth,
      applicationId: req.params.applicationId, body: req.body, requestId: req.id,
    });
    res.status(result.httpStatus).json(result.body);
  }));

  app.post('/applications/:applicationId/waitlist-response', requireAuth, asyncHandler(async (req, res) => {
    const result = await respondToWaitlistOffer({
      pool, clock, config, auth: req.auth,
      applicationId: req.params.applicationId, body: req.body, requestId: req.id,
    });
    res.status(result.httpStatus).json(result.body);
  }));

  // ---- UC-05 最小站内通知 ----
  app.get('/notifications', requireAuth, asyncHandler(async (req, res) => {
    await runDueWork(pool, clock.now(), config);
    const body = await listNotifications({
      pool, clock, config, auth: req.auth, query: req.query, requestId: req.id,
    });
    res.json(body);
  }));

  app.use((req, res, next) => {
    next(notFound());
  });

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    const requestId = req.id || `req-${crypto.randomUUID()}`;
    if (err instanceof AppError) {
      sendError(res, err, requestId);
      return;
    }
    if (err && (err.type === 'entity.parse.failed' || err instanceof SyntaxError)) {
      sendError(res, invalidInput('请求体不是有效的 JSON'), requestId);
      return;
    }
    if (err && err.type === 'entity.too.large') {
      const tooLarge = new AppError(413, 'INVALID_INPUT', '请求体过大');
      sendError(res, tooLarge, requestId);
      return;
    }
    if (config.logErrors) logger.error(`[${requestId}]`, err);
    sendError(res, new AppError(500, 'INTERNAL_ERROR', '服务器内部错误'), requestId);
  });

  return app;
}

module.exports = { createApp };

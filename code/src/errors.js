'use strict';

class AppError extends Error {
  constructor(status, code, message, options = {}) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
    this.reason = options.reason;
    this.remainingSlots = options.remainingSlots;
    this.expose = true;
    Error.captureStackTrace?.(this, AppError);
  }
}

const invalidInput = (message = '参数无效') => new AppError(400, 'INVALID_INPUT', message);
const unauthenticated = (message = '请先登录') => new AppError(401, 'UNAUTHENTICATED', message);
const forbidden = (message = '无权执行该操作') => new AppError(403, 'FORBIDDEN', message);
const notFound = (message = '资源不存在或不可见') => new AppError(404, 'NOT_FOUND', message);
const conflict = (reason, message, remainingSlots) => new AppError(409, 'CONFLICT', message, {
  reason,
  remainingSlots,
});
const staleVersion = (message = '活动安排已更新，请刷新后重试') => new AppError(409, 'STALE_VERSION', message);
const activityCancelled = (message = '活动已取消') => new AppError(409, 'ACTIVITY_CANCELLED', message);

function asyncHandler(fn) {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

function sendError(res, err, requestId) {
  const body = {
    error: {
      code: err.code || 'INTERNAL_ERROR',
      message: err.expose === false ? '服务器内部错误' : err.message,
      requestId,
    },
  };
  if (err.code === 'CONFLICT' && err.reason) body.error.reason = err.reason;
  if (typeof err.remainingSlots === 'number') body.remainingSlots = err.remainingSlots;
  res.status(err.status || 500).json(body);
}

module.exports = {
  AppError,
  invalidInput,
  unauthenticated,
  forbidden,
  notFound,
  conflict,
  staleVersion,
  activityCancelled,
  asyncHandler,
  sendError,
};


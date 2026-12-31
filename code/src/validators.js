'use strict';

const { invalidInput } = require('./errors');

const TIMEZONE_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:?\d{2})$/;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function requireObject(value, name = '请求体') {
  if (!isPlainObject(value)) throw invalidInput(`${name}必须是 JSON 对象`);
  return value;
}

function requireTrimmedString(value, name, maxLength) {
  if (typeof value !== 'string') throw invalidInput(`${name}必须是字符串`);
  const trimmed = value.trim();
  if (trimmed.length === 0) throw invalidInput(`${name}不能为空`);
  if (maxLength && trimmed.length > maxLength) throw invalidInput(`${name}过长`);
  return trimmed;
}

function parseDateTime(value, name) {
  if (typeof value !== 'string' || !TIMEZONE_DATE_TIME.test(value)) {
    throw invalidInput(`${name}必须是带时区的 ISO 8601 时间`);
  }
  // Date 会将 2 月 30 日等自动顺延。先核对输入的日历日期，避免时区换算跨日。
  const day = value.slice(0, 10);
  const calendar = new Date(day);
  if (Number.isNaN(calendar.getTime()) || calendar.toISOString().slice(0, 10) !== day) {
    throw invalidInput(`${name}不是有效日期`);
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime()) || value.slice(11, 13) === '24') {
    throw invalidInput(`${name}不是有效时间`);
  }
  return date;
}

function parseOptionalDateTime(value, name) {
  if (value === undefined) return undefined;
  return parseDateTime(value, name);
}

function parsePositiveInteger(value, name) {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(n) || n < 1) throw invalidInput(`${name}必须是正整数`);
  return n;
}

function parseLimit(value, fallback = 20) {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !/^\d+$/.test(value)) {
    throw invalidInput('limit 必须是 1 到 100 的整数');
  }
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 100) {
    throw invalidInput('limit 必须是 1 到 100 的整数');
  }
  return n;
}

function parseId(value, name = '资源') {
  if (typeof value !== 'string' || !/^\d{1,18}$/.test(value) || value === '0') {
    return null;
  }
  return value;
}

function encodeCursor(obj) {
  return Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
}

function decodeCursor(value, name = 'cursor') {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512) {
    throw invalidInput(`${name} 无效`);
  }
  let cursor;
  try {
    cursor = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
  } catch {
    throw invalidInput(`${name} 无效`);
  }
  if (!isPlainObject(cursor)) throw invalidInput(`${name} 无效`);
  return cursor;
}

module.exports = {
  TIMEZONE_DATE_TIME,
  isPlainObject,
  requireObject,
  requireTrimmedString,
  parseDateTime,
  parseOptionalDateTime,
  parsePositiveInteger,
  parseLimit,
  parseId,
  encodeCursor,
  decodeCursor,
};


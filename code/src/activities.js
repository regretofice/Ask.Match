'use strict';

const { invalidInput, notFound } = require('./errors');
const { withTransaction } = require('./db');
const {
  requireObject,
  requireTrimmedString,
  parseDateTime,
  parseLimit,
  parseId,
  encodeCursor,
  decodeCursor,
} = require('./validators');
const { runDueWork, lockAtOf } = require('./registration');
const { remainingSlotsExpression, visibleNicknameExpression } = require('./activity-sql');

function iso(value) {
  return value === null || value === undefined ? null : new Date(value).toISOString();
}

function feeModeOf(row) {
  return row.share_cost ? 'AA' : 'FREE';
}

function toSummary(row) {
  return {
    activityId: String(row.activity_id),
    type: row.activity_type,
    startAt: iso(row.starts_at),
    location: row.location,
    capacity: row.capacity,
    remainingSlots: row.remaining_slots,
    feeMode: feeModeOf(row),
  };
}

/**
 * UC-01 M1：指定时间发布。开始时间必须晚于服务端当前时间；
 * 距开场不超过 5 分钟时直接锁定。
 */
async function publishActivity({ pool, clock, auth, body, requestId }) {
  const input = requireObject(body);
  const type = requireTrimmedString(input.type, 'type', 40);
  const startAt = parseDateTime(input.startAt, 'startAt');
  const location = requireTrimmedString(input.location, 'location', 200);
  if (!Number.isInteger(input.capacity) || input.capacity < 2 || input.capacity > 2147483647) {
    throw invalidInput('capacity 必须是不小于 2 的整数');
  }
  if (input.feeMode !== 'AA' && input.feeMode !== 'FREE') {
    throw invalidInput('feeMode 只能是 AA 或 FREE');
  }
  const now = clock.now();
  if (startAt.getTime() <= now.getTime()) {
    throw invalidInput('startAt 必须晚于当前时间');
  }
  const lockAt = new Date(startAt.getTime() - 5 * 60 * 1000);
  const lockedNow = now.getTime() >= lockAt.getTime();

  const row = await withTransaction(pool, async (client) => {
    const inserted = await client.query(
      `INSERT INTO activity
         (organizer_user_id, activity_type, time_mode, starts_at, location, capacity,
          share_cost, status, arrangement_version, roster_locked_at)
       VALUES ($1, $2, 'FIXED', $3, $4, $5, $6, 'SCHEDULED', 1, $7)
       RETURNING *`,
      [auth.userId, type, startAt, location, input.capacity, input.feeMode === 'AA', lockedNow ? lockAt : null],
    );
    const created = inserted.rows[0];
    // 发起者默认是已确认参与者：发布即占一席，不需要也不应该再申请自己发起的活动。
    // 若发布时已到锁定时刻（距开场不超过 5 分钟），直接写入 locked 快照标记，
    // 使锁定后的余量仍为 capacity - 1。
    await client.query(
      `INSERT INTO application
         (activity_id, user_id, status, submitted_at, was_confirmed_at_lock)
       VALUES ($1, $2, 'CONFIRMED', $3, $4)`,
      [created.activity_id, auth.userId, now, lockedNow],
    );
    return created;
  });
  const remaining = row.capacity - 1;
  return {
    activityId: String(row.activity_id),
    type: row.activity_type,
    startAt: iso(row.starts_at),
    location: row.location,
    capacity: row.capacity,
    remainingSlots: remaining,
    feeMode: feeModeOf(row),
    activityStatus: row.status,
    arrangementVersion: row.arrangement_version,
    rosterLocked: row.roster_locked_at !== null,
    rosterLockAt: iso(lockAt),
    canJoinWaitlist: row.status === 'SCHEDULED' && row.roster_locked_at === null && remaining === 0,
    requestId,
  };
}

function requireQueryString(query, name, { allowEmpty = false } = {}) {
  const value = query[name];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw invalidInput(`${name} 无效`);
  const trimmed = value.trim();
  if (!allowEmpty && trimmed.length === 0) throw invalidInput(`${name} 不能为空`);
  return trimmed;
}

/**
 * UC-02 浏览活动列表。仅展示未下架、未取消且仍处于 SCHEDULED 的活动。
 */
async function listActivities({ pool, clock, config, auth, query, requestId }) {
  await runDueWork(pool, clock.now(), config);
  const limit = parseLimit(query.limit);
  const params = [];
  const where = ["a.status = 'SCHEDULED'", 'a.unlisting_reason IS NULL'];

  const type = requireQueryString(query, 'type');
  if (type !== undefined) {
    params.push(type);
    where.push(`a.activity_type = $${params.length}`);
  }
  const startFrom = query.startFrom !== undefined ? parseDateTime(query.startFrom, 'startFrom') : undefined;
  const startTo = query.startTo !== undefined ? parseDateTime(query.startTo, 'startTo') : undefined;
  if (startFrom && startTo && startFrom.getTime() > startTo.getTime()) {
    throw invalidInput('开始时间范围无效');
  }
  if (startFrom) {
    params.push(startFrom);
    where.push(`a.starts_at >= $${params.length}`);
  }
  if (startTo) {
    params.push(startTo);
    where.push(`a.starts_at <= $${params.length}`);
  }
  const location = requireQueryString(query, 'location');
  if (location !== undefined) {
    params.push(location);
    where.push(`a.location = $${params.length}`);
  }
  const feeMode = requireQueryString(query, 'feeMode');
  if (feeMode !== undefined) {
    if (feeMode !== 'AA' && feeMode !== 'FREE') {
      throw invalidInput('feeMode 只能是 AA 或 FREE');
    }
    params.push(feeMode === 'AA');
    where.push(`a.share_cost = $${params.length}`);
  }
  if (query.cursor !== undefined) {
    const cursor = decodeCursor(query.cursor);
    const at = typeof cursor.s === 'string' ? new Date(cursor.s) : null;
    if (!at || Number.isNaN(at.getTime()) || !/^\d{1,18}$/.test(String(cursor.i || ''))) {
      throw invalidInput('cursor 无效');
    }
    params.push(at, String(cursor.i));
    where.push(`(a.starts_at, a.activity_id) > ($${params.length - 1}::timestamptz, $${params.length}::bigint)`);
  }
  params.push(limit + 1);

  const result = await pool.query(
    `SELECT a.*, ${remainingSlotsExpression('a')} AS remaining_slots
     FROM activity a
     WHERE ${where.join(' AND ')}
     ORDER BY a.starts_at ASC, a.activity_id ASC
     LIMIT $${params.length}`,
    params,
  );
  const hasMore = result.rows.length > limit;
  const rows = hasMore ? result.rows.slice(0, limit) : result.rows;
  let nextCursor = null;
  if (hasMore) {
    const last = rows[rows.length - 1];
    nextCursor = encodeCursor({ s: iso(last.starts_at), i: String(last.activity_id) });
  }
  return {
    items: rows.map(toSummary),
    nextCursor,
    requestId,
  };
}

async function presentUser(pool, userId) {
  const result = await pool.query(
    `SELECT u.user_id, u.current_no_show_count,
            ${visibleNicknameExpression('u', 'p')} AS nickname
     FROM app_user u
     LEFT JOIN profile p ON p.user_id = u.user_id
     WHERE u.user_id = $1`,
    [userId],
  );
  if (!result.rows[0]) return null;
  const row = result.rows[0];
  return {
    userId: String(row.user_id),
    nickname: row.nickname,
    noShowCount: row.current_no_show_count,
  };
}

/**
 * 活动详情与本人当前报名。已取消活动仍可回查；不返回任何联系方式。
 */
async function getActivityDetail({ pool, clock, config, auth, activityId, requestId }) {
  const id = parseId(activityId);
  if (!id) throw notFound('活动不可查看');
  await runDueWork(pool, clock.now(), config);
  const result = await pool.query(
    `SELECT a.*, ${remainingSlotsExpression('a')} AS remaining_slots
     FROM activity a WHERE a.activity_id = $1`,
    [id],
  );
  const row = result.rows[0];
  if (!row) throw notFound('活动不可查看');
  const now = clock.now();
  const lockAt = lockAtOf(row);
  const locked = row.roster_locked_at !== null || now.getTime() >= lockAt.getTime();

  const organizer = await presentUser(pool, row.organizer_user_id);
  const participantsResult = await pool.query(
    `SELECT u.user_id, u.current_no_show_count,
            ${visibleNicknameExpression('u', 'p')} AS nickname
     FROM application ap
     JOIN app_user u ON u.user_id = ap.user_id
     LEFT JOIN profile p ON p.user_id = u.user_id
     WHERE ap.activity_id = $1 AND ap.status = 'CONFIRMED'
       AND ($2::boolean = false OR ap.was_confirmed_at_lock)
     ORDER BY ap.application_id ASC`,
    [id, locked],
  );
  const confirmedParticipants = participantsResult.rows.map((p) => ({
    userId: String(p.user_id),
    nickname: p.nickname,
    noShowCount: p.current_no_show_count,
  }));

  const mine = await pool.query(
    'SELECT * FROM application WHERE activity_id = $1 AND user_id = $2',
    [id, auth.userId],
  );
  let myApplication = null;
  if (mine.rows[0]) {
    const app = mine.rows[0];
    let deadline = app.confirmation_deadline;
    if (!deadline && app.status === 'WAITLIST_OFFERED') {
      const offer = await pool.query(
        `SELECT deadline FROM waitlist_offer
         WHERE application_id = $1 AND status = 'OPEN'
         ORDER BY offer_id DESC LIMIT 1`,
        [app.application_id],
      );
      deadline = offer.rows[0] ? offer.rows[0].deadline : null;
    }
    myApplication = {
      applicationId: String(app.application_id),
      status: app.status,
      statusReason: app.status_reason || null,
      inRoster: app.status === 'CONFIRMED',
      confirmationDeadline: iso(deadline),
    };
  }

  return {
    activityId: String(row.activity_id),
    type: row.activity_type,
    startAt: iso(row.starts_at),
    location: row.location,
    capacity: row.capacity,
    remainingSlots: row.remaining_slots,
    feeMode: feeModeOf(row),
    activityStatus: row.status,
    arrangementVersion: row.arrangement_version,
    rosterLocked: locked,
    rosterLockAt: iso(lockAt),
    canJoinWaitlist: row.status === 'SCHEDULED' && !locked && row.remaining_slots === 0,
    organizer,
    confirmedParticipants,
    myApplication,
    requestId,
  };
}

module.exports = { publishActivity, listActivities, getActivityDetail };

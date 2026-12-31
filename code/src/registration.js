'use strict';

const {
  AppError,
  invalidInput,
  forbidden,
  notFound,
  conflict,
  staleVersion,
  activityCancelled,
} = require('./errors');
const { withTransaction } = require('./db');
const { parseId, parseLimit, requireObject } = require('./validators');
const { createEvent } = require('./notifications');
const { remainingSlotsExpression, visibleNicknameExpression } = require('./activity-sql');

const MINUTE_MS = 60 * 1000;
const LOCK_BEFORE_MS = 5 * MINUTE_MS;
const LAST_HOUR_MS = 60 * MINUTE_MS;
const LAST_HOUR_CAP_MS = 30 * MINUTE_MS;

const APPLICATION_STATUSES = Object.freeze([
  'SUBMITTED', 'ACCEPTED', 'CONFIRMED', 'REJECTED', 'WAITLISTED', 'WAITLIST_OFFERED',
  'WAITLIST_ENDED', 'PENDING_RECONFIRMATION', 'WITHDRAWN', 'EXPIRED', 'ACTIVITY_CANCELLED',
]);
const HOLDER_STATUSES = "('ACCEPTED','CONFIRMED','PENDING_RECONFIRMATION')";
const PENDING_AT_LOCK = Object.freeze([
  'SUBMITTED', 'ACCEPTED', 'PENDING_RECONFIRMATION', 'WAITLISTED', 'WAITLIST_OFFERED',
]);

/**
 * 业务写事务。
 *
 * 到期物化（锁定、确认超时释放、邀请超时顺延）与随后的业务校验共用同一事务。
 * 若校验以 409/业务错误结束，物化结果仍须提交；只有真正的数据库/程序异常才回滚。
 * 因此业务错误先在事务内暂存，提交后再抛给 HTTP 层。
 */
async function withBusinessTransaction(pool, fn) {
  let businessError = null;
  let result;
  await withTransaction(pool, async (client) => {
    try {
      result = await fn(client);
      return result;
    } catch (err) {
      if (err instanceof AppError) {
        businessError = err;
        return undefined;
      }
      throw err;
    }
  });
  if (businessError) throw businessError;
  return result;
}

function iso(value) {
  return value === null || value === undefined ? null : new Date(value).toISOString();
}

function lockAtOf(activity) {
  return new Date(new Date(activity.starts_at).getTime() - LOCK_BEFORE_MS);
}

/**
 * 普通接受报名的确认截止：申请时刻 + 设定时限，与锁定时刻取较早者；
 * 开场前 1 小时内提交的申请还与“申请时刻 + 30 分钟”取较早者。
 * 审批不重置期限。
 */
function computeConfirmationDeadline(submittedAt, startsAt, windowMinutes) {
  const submittedMs = new Date(submittedAt).getTime();
  const startsMs = new Date(startsAt).getTime();
  let deadlineMs = submittedMs + windowMinutes * MINUTE_MS;
  // SRS 判定式：仅当申请时刻严格晚于“开始时刻 − 1 小时”时压缩到 30 分钟。
  if (startsMs - submittedMs < LAST_HOUR_MS) {
    deadlineMs = Math.min(deadlineMs, submittedMs + LAST_HOUR_CAP_MS);
  }
  const lockAtMs = startsMs - LOCK_BEFORE_MS;
  deadlineMs = Math.min(deadlineMs, lockAtMs);
  return new Date(deadlineMs);
}

async function remainingSlots(client, activity) {
  let count;
  if (activity.roster_locked_at !== null) {
    const r = await client.query(
      `SELECT count(*)::int AS c FROM application
       WHERE activity_id = $1 AND was_confirmed_at_lock`,
      [activity.activity_id],
    );
    count = r.rows[0].c;
  } else {
    const r = await client.query({
      name: 'count-reserved-seats',
      text: `SELECT count(*)::int AS c FROM application
       WHERE activity_id = $1 AND status IN ${HOLDER_STATUSES}`,
      values: [activity.activity_id],
    });
    count = r.rows[0].c;
  }
  return Math.max(0, activity.capacity - count);
}

async function openOfferDeadline(client, applicationId) {
  const r = await client.query(
    `SELECT deadline FROM waitlist_offer
     WHERE application_id = $1 AND status = 'OPEN'
     ORDER BY offer_id DESC LIMIT 1`,
    [applicationId],
  );
  return r.rows[0] ? new Date(r.rows[0].deadline) : null;
}

function formatSubmission(row, activity, remaining, requestId, offerDeadline = null) {
  const deadline = row.confirmation_deadline
    || (row.status === 'WAITLIST_OFFERED' ? offerDeadline : null);
  return {
    applicationId: String(row.application_id),
    activityId: String(row.activity_id),
    status: row.status,
    statusReason: row.status_reason || null,
    remainingSlots: remaining,
    arrangementVersion: activity.arrangement_version,
    requestId,
    confirmationDeadline: iso(deadline),
  };
}

function formatRosterResult(row, activity, remaining, requestId) {
  return {
    applicationId: String(row.application_id),
    activityId: String(row.activity_id),
    status: row.status,
    statusReason: row.status_reason || null,
    remainingSlots: remaining,
    arrangementVersion: activity.arrangement_version,
    requestId,
    inRoster: row.status === 'CONFIRMED',
  };
}

async function hasRosterConflict(client, activityId, userId) {
  const result = await client.query({
    name: 'check-roster-conflict',
    text: `SELECT (
       EXISTS (
         SELECT 1 FROM block b
         JOIN application ap ON ap.user_id = b.blocked_user_id
         WHERE b.blocker_user_id = $1 AND ap.activity_id = $2
           AND ap.status IN ${HOLDER_STATUSES}
       ) OR EXISTS (
         SELECT 1 FROM block b
         JOIN activity a ON a.organizer_user_id = b.blocked_user_id
         WHERE b.blocker_user_id = $1 AND a.activity_id = $2
       )
     ) AS conflict`,
    values: [userId, activityId],
  });
  return result.rows[0].conflict === true;
}

/**
 * 为当前空位顺延候补邀请。
 * 仅在未锁定且有 “余量 - 进行中的邀请数 > 0” 时，按入队时间、报名编号取队首。
 * 发邀请不占席；同一报名至多一份 OPEN 邀请（部分唯一索引兜底）。
 */
async function ensureOffers(client, activity, now, config) {
  if (activity.status !== 'SCHEDULED' || activity.roster_locked_at !== null) return 0;
  const lockAt = lockAtOf(activity);
  if (now.getTime() >= lockAt.getTime()) return 0;
  const remaining = await remainingSlots(client, activity);
  if (remaining <= 0) return 0;
  const open = await client.query(
    `SELECT count(*)::int AS c
     FROM waitlist_offer o
     JOIN application ap ON ap.application_id = o.application_id
     WHERE ap.activity_id = $1 AND o.status = 'OPEN'`,
    [activity.activity_id],
  );
  let available = remaining - open.rows[0].c;
  let created = 0;
  while (available > 0) {
    const next = await client.query(
      `SELECT * FROM application
       WHERE activity_id = $1 AND status = 'WAITLISTED'
       ORDER BY waitlisted_at ASC NULLS FIRST, application_id ASC
       LIMIT 1 FOR UPDATE`,
      [activity.activity_id],
    );
    const app = next.rows[0];
    if (!app) break;
    const deadlineMs = Math.min(
      now.getTime() + config.offerWindowMinutes * MINUTE_MS,
      lockAt.getTime(),
    );
    if (deadlineMs <= now.getTime()) break;
    const deadline = new Date(deadlineMs);
    const moved = await client.query(
      `UPDATE application SET status = 'WAITLIST_OFFERED'
       WHERE application_id = $1 AND status = 'WAITLISTED'
       RETURNING application_id`,
      [app.application_id],
    );
    if (moved.rowCount === 0) continue;
    const offer = await client.query(
      `INSERT INTO waitlist_offer (application_id, arrangement_version, deadline, status)
       VALUES ($1, $2, $3, 'OPEN') RETURNING offer_id`,
      [app.application_id, activity.arrangement_version, deadline],
    );
    await createEvent(client, {
      event: 'WAITLIST_OFFERED',
      businessKey: `offer:${offer.rows[0].offer_id}`,
      ref: { offerId: offer.rows[0].offer_id },
      recipientUserIds: [app.user_id],
      now,
    });
    created += 1;
    available -= 1;
  }
  return created;
}

/**
 * 到达开场前 5 分钟：固化已确认名单，未决报名统一失效并通知本人和发起者，
 * 关闭未决邀请。重复调用不会重复通知（roster_locked_at 已有值时直接返回）。
 */
async function lockActivity(client, activity, now) {
  if (activity.status !== 'SCHEDULED' || activity.roster_locked_at !== null) return activity;
  const lockAt = lockAtOf(activity);
  if (now.getTime() < lockAt.getTime()) return activity;

  const updated = await client.query(
    `UPDATE activity SET roster_locked_at = $2
     WHERE activity_id = $1 AND roster_locked_at IS NULL
     RETURNING *`,
    [activity.activity_id, lockAt],
  );
  if (!updated.rows[0]) {
    const again = await client.query('SELECT * FROM activity WHERE activity_id = $1', [activity.activity_id]);
    return again.rows[0];
  }
  const locked = updated.rows[0];
  const apps = await client.query(
    `SELECT * FROM application WHERE activity_id = $1 ORDER BY application_id FOR UPDATE`,
    [locked.activity_id],
  );
  for (const app of apps.rows) {
    if (app.status === 'CONFIRMED') {
      await client.query(
        'UPDATE application SET was_confirmed_at_lock = true WHERE application_id = $1',
        [app.application_id],
      );
    } else if (PENDING_AT_LOCK.includes(app.status)) {
      await client.query(
        `UPDATE application
         SET status = 'EXPIRED', status_reason = 'ROSTER_LOCKED', was_confirmed_at_lock = false
         WHERE application_id = $1`,
        [app.application_id],
      );
      await createEvent(client, {
        event: 'APPLICATION_EXPIRED',
        businessKey: `application:${app.application_id}:lock`,
        ref: { applicationId: app.application_id },
        recipientUserIds: [app.user_id, locked.organizer_user_id],
        now,
      });
    }
  }
  await client.query(
    `UPDATE waitlist_offer o SET status = 'CANCELLED'
     FROM application ap
     WHERE o.application_id = ap.application_id
       AND ap.activity_id = $1 AND o.status = 'OPEN'`,
    [locked.activity_id],
  );
  return locked;
}

/**
 * 在已持有活动行锁的事务内物化该活动的到期事实：
 * 锁定、确认超时释放、补位邀请超时顺延。所有写入口共用这一入口，
 * 因此定时任务迟到也不会延长任何截止窗口。
 */
async function refreshActivityLocked(client, activity, now, config) {
  if (activity.status !== 'SCHEDULED') return activity;
  const lockAt = lockAtOf(activity);
  if (now.getTime() >= lockAt.getTime() || activity.roster_locked_at !== null) {
    if (activity.roster_locked_at === null) return lockActivity(client, activity, now);
    return activity;
  }

  const dueApps = await client.query({
    name: 'lock-expired-acceptances',
    text: `SELECT * FROM application
     WHERE activity_id = $1 AND status = 'ACCEPTED' AND confirmation_deadline <= $2
     ORDER BY application_id FOR UPDATE`,
    values: [activity.activity_id, now],
  });
  for (const app of dueApps.rows) {
    const changed = await client.query(
      `UPDATE application
       SET status = 'EXPIRED', status_reason = 'CONFIRMATION_EXPIRED'
       WHERE application_id = $1 AND status = 'ACCEPTED'`,
      [app.application_id],
    );
    if (changed.rowCount > 0) {
      await ensureOffers(client, activity, now, config);
    }
  }

  const dueOffers = await client.query({
    name: 'lock-expired-offers',
    text: `SELECT o.offer_id, o.application_id
     FROM waitlist_offer o
     JOIN application ap ON ap.application_id = o.application_id
     WHERE ap.activity_id = $1 AND o.status = 'OPEN' AND o.deadline <= $2
     ORDER BY o.offer_id FOR UPDATE OF o`,
    values: [activity.activity_id, now],
  });
  for (const offer of dueOffers.rows) {
    const closed = await client.query(
      `UPDATE waitlist_offer SET status = 'EXPIRED'
       WHERE offer_id = $1 AND status = 'OPEN'`,
      [offer.offer_id],
    );
    if (closed.rowCount > 0) {
      await client.query(
        `UPDATE application SET status = 'WAITLIST_ENDED'
         WHERE application_id = $1 AND status = 'WAITLIST_OFFERED'`,
        [offer.application_id],
      );
      await ensureOffers(client, activity, now, config);
    }
  }
  return activity;
}

/**
 * 处理全部到期事实。普通读和定时任务调用；失败整笔回滚，可安全重跑。
 */
async function runDueWork(pool, now, config) {
  return withTransaction(pool, async (client) => {
    const due = await client.query(
      `SELECT a.activity_id
       FROM activity a
       WHERE a.status = 'SCHEDULED' AND a.roster_locked_at IS NULL
         AND (
           a.starts_at - interval '5 minutes' <= $1
           OR EXISTS (
             SELECT 1 FROM application ap
             WHERE ap.activity_id = a.activity_id AND ap.status = 'ACCEPTED'
               AND ap.confirmation_deadline <= $1
           )
           OR EXISTS (
             SELECT 1 FROM waitlist_offer o
             JOIN application ap ON ap.application_id = o.application_id
             WHERE ap.activity_id = a.activity_id AND o.status = 'OPEN' AND o.deadline <= $1
           )
         )
       ORDER BY a.activity_id
       FOR UPDATE`,
      [now],
    );
    for (const row of due.rows) {
      const activity = await client.query('SELECT * FROM activity WHERE activity_id = $1', [row.activity_id]);
      await refreshActivityLocked(client, activity.rows[0], now, config);
    }
    await client.query(
      `UPDATE activity SET status = 'IN_PROGRESS'
       WHERE status = 'SCHEDULED' AND roster_locked_at IS NOT NULL AND starts_at <= $1`,
      [now],
    );
    await client.query(
      `UPDATE activity SET status = 'ENDED'
       WHERE status = 'IN_PROGRESS' AND starts_at + interval '24 hours' <= $1`,
      [now],
    );
  });
}

async function loadApplicationForPermission(pool, applicationId) {
  const result = await pool.query(
    `SELECT ap.application_id, ap.activity_id, ap.user_id, ap.status,
            a.organizer_user_id
     FROM application ap
     JOIN activity a ON a.activity_id = ap.activity_id
     WHERE ap.application_id = $1`,
    [applicationId],
  );
  return result.rows[0] || null;
}

/**
 * 提交报名 / 主动加入候补。
 * 已存在记录优先返回 200 和最新状态；首次创建才检查取消、锁定、余量与入口。
 */
async function submitApplication({ pool, clock, config, auth, activityId, body, requestId }) {
  const input = requireObject(body);
  if (input.intent !== 'APPLY' && input.intent !== 'JOIN_WAITLIST') {
    throw invalidInput('intent 只能是 APPLY 或 JOIN_WAITLIST');
  }
  const id = parseId(activityId);
  if (!id) throw notFound('活动不存在');

  return withBusinessTransaction(pool, async (client) => {
    // 同一活动的申请串行持锁。让 pg 在每条连接上复用固定 SQL 的预备语句。
    const activityRes = await client.query({
      name: 'lock-application-activity',
      text: 'SELECT * FROM activity WHERE activity_id = $1 FOR UPDATE',
      values: [id],
    });
    if (!activityRes.rows[0]) throw notFound('活动不存在');
    const now = clock.now();
    let activity = activityRes.rows[0];
    activity = await refreshActivityLocked(client, activity, now, config);

    const existing = await client.query({
      name: 'find-existing-application',
      text: 'SELECT * FROM application WHERE activity_id = $1 AND user_id = $2',
      values: [id, auth.userId],
    });
    let remaining = await remainingSlots(client, activity);
    if (existing.rows[0]) {
      const row = existing.rows[0];
      const deadline = row.status === 'WAITLIST_OFFERED'
        ? await openOfferDeadline(client, row.application_id)
        : null;
      return {
        httpStatus: 200,
        body: formatSubmission(row, activity, remaining, requestId, deadline),
      };
    }

    if (activity.status === 'CANCELLED') throw activityCancelled();
    if (activity.roster_locked_at !== null) {
      throw conflict('ROSTER_LOCKED', '名单已锁定，无法提交报名', remaining);
    }

    if (input.intent === 'APPLY') {
      if (remaining <= 0) {
        throw conflict('NO_SLOTS', '名额已满，请选择加入候补', remaining);
      }
      const inserted = await client.query({
        name: 'submit-application',
        text: `INSERT INTO application (activity_id, user_id, status, submitted_at)
         VALUES ($1, $2, 'SUBMITTED', $3) RETURNING *`,
        values: [id, auth.userId, now],
      });
      const row = inserted.rows[0];
      await createEvent(client, {
        event: 'APPLICATION_SUBMITTED',
        businessKey: `application:${row.application_id}`,
        ref: { applicationId: row.application_id },
        recipientUserIds: [activity.organizer_user_id],
        now,
      });
      const result = formatSubmission(row, activity, remaining, requestId);
      if (await hasRosterConflict(client, id, auth.userId)) result.rosterConflict = true;
      return { httpStatus: 201, body: result };
    }

    if (remaining > 0) {
      throw conflict('WAITLIST_UNAVAILABLE', '当前仍有余位，可直接报名，候补入口未开放', remaining);
    }
    const inserted = await client.query(
      `INSERT INTO application (activity_id, user_id, status, waitlisted_at, submitted_at)
       VALUES ($1, $2, 'WAITLISTED', $3, $3) RETURNING *`,
      [id, auth.userId, now],
    );
    const row = inserted.rows[0];
    const result = formatSubmission(row, activity, remaining, requestId);
    if (await hasRosterConflict(client, id, auth.userId)) result.rosterConflict = true;
    return { httpStatus: 201, body: result };
  });
}

/**
 * 发起者审批。事务内锁活动行，再读余量和报名，最后一席只可能被一笔审批取得。
 */
async function decideApplication({ pool, clock, config, auth, applicationId, body, requestId }) {
  const input = requireObject(body);
  if (input.decision !== 'ACCEPT' && input.decision !== 'REJECT') {
    throw invalidInput('decision 只能是 ACCEPT 或 REJECT');
  }
  const id = parseId(applicationId);
  if (!id) throw notFound('报名不存在');
  const permission = await loadApplicationForPermission(pool, id);
  if (!permission) throw notFound('报名不存在');
  if (String(permission.organizer_user_id) !== String(auth.userId)) {
    throw forbidden('仅活动发起者可审批报名');
  }

  return withBusinessTransaction(pool, async (client) => {
    const activityRes = await client.query(
      'SELECT * FROM activity WHERE activity_id = $1 FOR UPDATE',
      [permission.activity_id],
    );
    if (!activityRes.rows[0]) throw notFound('活动不存在');
    const now = clock.now();
    let activity = activityRes.rows[0];
    if (activity.status === 'CANCELLED') throw activityCancelled();
    activity = await refreshActivityLocked(client, activity, now, config);
    const appRes = await client.query(
      'SELECT * FROM application WHERE application_id = $1 FOR UPDATE',
      [id],
    );
    let app = appRes.rows[0];
    if (!app) throw notFound('报名不存在');
    let remaining = await remainingSlots(client, activity);

    const currentResult = async () => {
      const offerDeadline = app.status === 'WAITLIST_OFFERED'
        ? await openOfferDeadline(client, app.application_id)
        : null;
      return {
        httpStatus: 200,
        body: formatSubmission(app, activity, remaining, requestId, offerDeadline),
      };
    };

    if (app.status === 'ACCEPTED' || app.status === 'CONFIRMED' || app.status === 'PENDING_RECONFIRMATION') {
      if (input.decision === 'ACCEPT') return currentResult();
      throw conflict('INVALID_STATE', '该报名已有生效的接受决定', remaining);
    }
    if (app.status === 'REJECTED') {
      if (input.decision === 'REJECT') return currentResult();
      throw conflict('INVALID_STATE', '该报名已被拒绝', remaining);
    }
    if (app.status === 'WAITLISTED' || app.status === 'WAITLIST_OFFERED' || app.status === 'WAITLIST_ENDED') {
      if (input.decision === 'ACCEPT') return currentResult();
      throw conflict('INVALID_STATE', '候补报名不能执行该审批', remaining);
    }
    if (app.status === 'EXPIRED') {
      if (app.status_reason === 'ROSTER_LOCKED') {
        throw conflict('ROSTER_LOCKED', '名单已锁定，该报名已失效', remaining);
      }
      if (input.decision === 'ACCEPT' && app.status_reason === 'CONFIRMATION_EXPIRED') {
        throw conflict('CONFIRMATION_EXPIRED', '确认期限已结束，无法接受报名', remaining);
      }
      throw conflict('INVALID_STATE', '当前报名状态不允许该操作', remaining);
    }
    if (app.status !== 'SUBMITTED') {
      throw conflict('INVALID_STATE', '当前报名状态不允许该操作', remaining);
    }
    if (activity.roster_locked_at !== null) {
      throw conflict('ROSTER_LOCKED', '名单已锁定，无法审批报名', remaining);
    }

    if (input.decision === 'ACCEPT') {
      const deadline = computeConfirmationDeadline(
        app.submitted_at,
        activity.starts_at,
        activity.confirmation_window_minutes,
      );
      if (now.getTime() >= deadline.getTime()) {
        throw conflict('CONFIRMATION_EXPIRED', '确认期限已结束，无法接受报名', remaining);
      }
      if (remaining > 0) {
        const updated = await client.query(
          `UPDATE application
           SET status = 'ACCEPTED', status_reason = NULL,
               confirmation_deadline = $2, waitlisted_at = NULL
           WHERE application_id = $1
           RETURNING *`,
          [id, deadline],
        );
        app = updated.rows[0];
        await createEvent(client, {
          event: 'APPLICATION_ACCEPTED',
          businessKey: `application:${id}:accepted`,
          ref: { applicationId: id },
          recipientUserIds: [app.user_id],
          now,
        });
      } else {
        const updated = await client.query(
          `UPDATE application
           SET status = 'WAITLISTED', status_reason = NULL,
               confirmation_deadline = NULL, waitlisted_at = $2
           WHERE application_id = $1
           RETURNING *`,
          [id, now],
        );
        app = updated.rows[0];
      }
      remaining = await remainingSlots(client, activity);
      return {
        httpStatus: 200,
        body: formatSubmission(app, activity, remaining, requestId),
      };
    }

    const updated = await client.query(
      `UPDATE application
       SET status = 'REJECTED', status_reason = NULL,
           confirmation_deadline = NULL, waitlisted_at = NULL
       WHERE application_id = $1
       RETURNING *`,
      [id],
    );
    app = updated.rows[0];
    await createEvent(client, {
      event: 'APPLICATION_REJECTED',
      businessKey: `application:${id}:rejected`,
      ref: { applicationId: id },
      recipientUserIds: [app.user_id],
      now,
    });
    remaining = await remainingSlots(client, activity);
    return {
      httpStatus: 200,
      body: formatSubmission(app, activity, remaining, requestId),
    };
  });
}

/**
 * 申请人本人确认参加。沿用预留席位，不再扣减余量。
 */
async function confirmApplication({ pool, clock, config, auth, applicationId, body, requestId }) {
  const input = requireObject(body);
  const version = input.arrangementVersion;
  if (!Number.isInteger(version) || version < 1) {
    throw invalidInput('arrangementVersion 必须是正整数');
  }
  const id = parseId(applicationId);
  if (!id) throw notFound('报名不存在');
  const pre = await loadApplicationForPermission(pool, id);
  if (!pre) throw notFound('报名不存在');
  if (String(pre.user_id) !== String(auth.userId)) {
    throw forbidden('只能确认本人的报名');
  }

  return withBusinessTransaction(pool, async (client) => {
    const activityRes = await client.query(
      'SELECT * FROM activity WHERE activity_id = $1 FOR UPDATE',
      [pre.activity_id],
    );
    if (!activityRes.rows[0]) throw notFound('活动不存在');
    const now = clock.now();
    let activity = activityRes.rows[0];
    if (activity.status === 'CANCELLED') throw activityCancelled();
    if (version !== activity.arrangement_version) throw staleVersion();
    activity = await refreshActivityLocked(client, activity, now, config);

    const appRes = await client.query(
      'SELECT * FROM application WHERE application_id = $1 FOR UPDATE',
      [id],
    );
    let app = appRes.rows[0];
    if (!app) throw notFound('报名不存在');
    const remaining = await remainingSlots(client, activity);

    if (app.status === 'CONFIRMED') {
      return { httpStatus: 200, body: formatRosterResult(app, activity, remaining, requestId) };
    }
    if (app.status === 'EXPIRED') {
      if (app.status_reason === 'ROSTER_LOCKED') {
        throw conflict('ROSTER_LOCKED', '名单已锁定，无法确认参加', remaining);
      }
      if (app.status_reason === 'CONFIRMATION_EXPIRED') {
        throw conflict('CONFIRMATION_EXPIRED', '确认期限已结束', remaining);
      }
    }
    if (app.status === 'ACCEPTED') {
      if (activity.roster_locked_at !== null) {
        throw conflict('ROSTER_LOCKED', '名单已锁定，无法确认参加', remaining);
      }
      if (now.getTime() >= new Date(app.confirmation_deadline).getTime()) {
        throw conflict('CONFIRMATION_EXPIRED', '确认期限已结束', remaining);
      }
      const updated = await client.query(
        `UPDATE application SET status = 'CONFIRMED'
         WHERE application_id = $1 AND status = 'ACCEPTED'
         RETURNING *`,
        [id],
      );
      app = updated.rows[0];
      return {
        httpStatus: 200,
        body: formatRosterResult(app, activity, remaining, requestId),
      };
    }
    throw conflict('INVALID_STATE', '当前报名状态不允许确认参加', remaining);
  });
}

/**
 * 候补获邀者确认补位或拒绝。
 * 处理顺序：活动取消 → 安排版本 → 同一有效答复重放 → 锁定/期限/邀请状态 → 余量。
 */
async function respondToWaitlistOffer({ pool, clock, config, auth, applicationId, body, requestId }) {
  const input = requireObject(body);
  const offerId = typeof input.offerId === 'string' ? parseId(input.offerId) : null;
  if (!offerId) throw invalidInput('offerId 无效');
  if (input.decision !== 'CONFIRM' && input.decision !== 'DECLINE') {
    throw invalidInput('decision 只能是 CONFIRM 或 DECLINE');
  }
  if (!Number.isInteger(input.arrangementVersion) || input.arrangementVersion < 1) {
    throw invalidInput('arrangementVersion 必须是正整数');
  }
  const id = parseId(applicationId);
  if (!id) throw notFound('报名不存在');
  const pre = await loadApplicationForPermission(pool, id);
  if (!pre) throw notFound('报名不存在');
  if (String(pre.user_id) !== String(auth.userId)) {
    throw forbidden('只能答复本人的补位邀请');
  }

  return withBusinessTransaction(pool, async (client) => {
    const activityRes = await client.query(
      'SELECT * FROM activity WHERE activity_id = $1 FOR UPDATE',
      [pre.activity_id],
    );
    if (!activityRes.rows[0]) throw notFound('活动不存在');
    const now = clock.now();
    let activity = activityRes.rows[0];
    if (activity.status === 'CANCELLED') throw activityCancelled();
    if (input.arrangementVersion !== activity.arrangement_version) throw staleVersion();

    const offerPre = await client.query(
      'SELECT * FROM waitlist_offer WHERE offer_id = $1 AND application_id = $2',
      [offerId, id],
    );
    if (!offerPre.rows[0]) throw notFound('补位邀请不存在');
    if (offerPre.rows[0].arrangement_version !== activity.arrangement_version) throw staleVersion();

    activity = await refreshActivityLocked(client, activity, now, config);
    const appRes = await client.query(
      'SELECT * FROM application WHERE application_id = $1 FOR UPDATE',
      [id],
    );
    let app = appRes.rows[0];
    const offerRes = await client.query(
      'SELECT * FROM waitlist_offer WHERE offer_id = $1 FOR UPDATE',
      [offerId],
    );
    const offer = offerRes.rows[0];
    let remaining = await remainingSlots(client, activity);

    const replay = (offer.status === 'ACCEPTED' && input.decision === 'CONFIRM')
      || (offer.status === 'DECLINED' && input.decision === 'DECLINE');
    if (replay) {
      return { httpStatus: 200, body: formatRosterResult(app, activity, remaining, requestId) };
    }

    if (activity.roster_locked_at !== null) {
      if (app.status === 'EXPIRED' && app.status_reason === 'ROSTER_LOCKED') {
        throw conflict('ROSTER_LOCKED', '名单已锁定，补位邀请已失效', remaining);
      }
      throw conflict('ROSTER_LOCKED', '名单已锁定，无法答复补位邀请', remaining);
    }
    if (offer.status !== 'OPEN') {
      throw conflict('OFFER_EXPIRED', '本次补位邀请已失效', remaining);
    }
    if (app.status !== 'WAITLIST_OFFERED') {
      throw conflict('INVALID_STATE', '当前报名状态不允许答复补位邀请', remaining);
    }
    if (now.getTime() >= new Date(offer.deadline).getTime()) {
      throw conflict('OFFER_EXPIRED', '本次补位邀请已失效', remaining);
    }

    if (input.decision === 'DECLINE') {
      await client.query(
        `UPDATE waitlist_offer SET status = 'DECLINED' WHERE offer_id = $1 AND status = 'OPEN'`,
        [offerId],
      );
      const updated = await client.query(
        `UPDATE application SET status = 'WAITLIST_ENDED'
         WHERE application_id = $1 AND status = 'WAITLIST_OFFERED'
         RETURNING *`,
        [id],
      );
      app = updated.rows[0];
      await ensureOffers(client, activity, now, config);
      remaining = await remainingSlots(client, activity);
      return {
        httpStatus: 200,
        body: formatRosterResult(app, activity, remaining, requestId),
      };
    }

    if (remaining <= 0) {
      throw conflict('NO_SLOTS', '当前已无余位，无法确认补位', remaining);
    }
    await client.query(
      `UPDATE waitlist_offer SET status = 'ACCEPTED' WHERE offer_id = $1 AND status = 'OPEN'`,
      [offerId],
    );
    const updated = await client.query(
      `UPDATE application SET status = 'CONFIRMED'
       WHERE application_id = $1 AND status = 'WAITLIST_OFFERED'
       RETURNING *`,
      [id],
    );
    app = updated.rows[0];
    remaining = await remainingSlots(client, activity);
    return {
      httpStatus: 200,
      body: formatRosterResult(app, activity, remaining, requestId),
    };
  });
}

/**
 * 发起者查看本活动申请列表，可按状态筛选。到锁定时刻未审批的报名
 * 已在 refresh/runDueWork 中转为 EXPIRED，因此不会出现在 SUBMITTED 列表。
 */
async function listActivityApplications({ pool, clock, config, auth, activityId, query, requestId }) {
  const id = parseId(activityId);
  if (!id) throw notFound('活动不存在');
  const activityPre = await pool.query('SELECT * FROM activity WHERE activity_id = $1', [id]);
  if (!activityPre.rows[0]) throw notFound('活动不存在');
  if (String(activityPre.rows[0].organizer_user_id) !== String(auth.userId)) {
    throw forbidden('仅活动发起者可查看申请列表');
  }
  if (query.status !== undefined) {
    if (typeof query.status !== 'string' || !APPLICATION_STATUSES.includes(query.status)) {
      throw invalidInput('status 无效');
    }
  }
  const limit = parseLimit(query.limit);
  const params = [id];
  const where = ['ap.activity_id = $1'];
  if (query.status !== undefined) {
    params.push(query.status);
    where.push(`ap.status = $${params.length}`);
  }
  if (query.cursor !== undefined) {
    const cursor = typeof query.cursor === 'string' && /^\d{1,18}$/.test(query.cursor)
      ? query.cursor
      : null;
    if (!cursor) throw invalidInput('cursor 无效');
    params.push(cursor);
    where.push(`ap.application_id > $${params.length}::bigint`);
  }
  params.push(limit + 1);

  await runDueWork(pool, clock.now(), config);
  const activityRes = await pool.query(
    `SELECT a.activity_id, ${remainingSlotsExpression('a')} AS remaining_slots
     FROM activity a WHERE a.activity_id = $1`,
    [id],
  );
  const rows = await pool.query(
    `SELECT ap.application_id, ap.status, ap.status_reason,
            u.user_id, u.current_no_show_count,
            ${visibleNicknameExpression('u', 'p')} AS nickname
     FROM application ap
     JOIN app_user u ON u.user_id = ap.user_id
     LEFT JOIN profile p ON p.user_id = u.user_id
     WHERE ${where.join(' AND ')}
     ORDER BY ap.application_id ASC
     LIMIT $${params.length}`,
    params,
  );
  const hasMore = rows.rows.length > limit;
  const page = hasMore ? rows.rows.slice(0, limit) : rows.rows;
  const items = page.map((row) => ({
    applicationId: String(row.application_id),
    status: row.status,
    statusReason: row.status_reason || null,
    applicant: {
      userId: String(row.user_id),
      nickname: row.nickname,
      noShowCount: row.current_no_show_count,
    },
  }));
  const nextCursor = hasMore ? String(page[page.length - 1].application_id) : null;
  return {
    items,
    remainingSlots: activityRes.rows[0].remaining_slots,
    nextCursor,
    requestId,
  };
}

module.exports = {
  APPLICATION_STATUSES,
  lockAtOf,
  computeConfirmationDeadline,
  remainingSlots,
  runDueWork,
  refreshActivityLocked,
  ensureOffers,
  submitApplication,
  decideApplication,
  confirmApplication,
  respondToWaitlistOffer,
  listActivityApplications,
  formatSubmission,
  formatRosterResult,
};

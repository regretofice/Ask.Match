'use strict';

const { invalidInput } = require('./errors');
const { parseLimit, encodeCursor, decodeCursor } = require('./validators');

const REF_COLUMNS = Object.freeze({
  activityId: 'activity_id',
  applicationId: 'application_id',
  offerId: 'offer_id',
  changeId: 'change_id',
  invitationId: 'invitation_id',
  reportId: 'report_id',
});

function iso(value) {
  return value === null || value === undefined ? null : new Date(value).toISOString();
}

/**
 * 写入业务事件和每位收件人的站内消息。
 *
 * - 事件以 (event, business_key) 去重；冲突时复用原事件编号。
 * - 消息以 (event_id, recipient_user_id) 去重；重试不新增收件记录。
 * - 与业务状态写入共用调用方事务；失败时随事务回滚。
 * - M1 不接外部推送渠道，channel 状态统一为 SKIPPED（未授权推送）。
 */
async function createEvent(db, { event, businessKey, ref, recipientUserIds, now }) {
  const refs = Object.entries(ref || {}).filter(([, v]) => v !== null && v !== undefined);
  if (refs.length !== 1) {
    throw new Error('notification_event 必须且只能关联一个业务对象');
  }
  const column = REF_COLUMNS[refs[0][0]];
  if (!column) throw new Error(`未知通知关联字段: ${refs[0][0]}`);
  const recipients = [...new Set(
    (recipientUserIds || []).filter((v) => v !== null && v !== undefined).map(String),
  )];
  if (recipients.length === 0) return { eventId: null, notificationIds: [] };

  const result = await db.query({
    // pg 同一连接上的语句名必须对应同一份 SQL，关联列来自 REF_COLUMNS。
    name: `create-notification-${column}`,
    text: `WITH ev AS (
       INSERT INTO notification_event (event, business_key, ${column})
       VALUES ($1, $2, $3)
       ON CONFLICT (event, business_key) DO UPDATE SET event = EXCLUDED.event
       RETURNING event_id
     ), ins AS (
       INSERT INTO notification (event_id, recipient_user_id, created_at)
       SELECT ev.event_id, r, $4
       FROM ev CROSS JOIN unnest($5::bigint[]) AS r
       ON CONFLICT (event_id, recipient_user_id) DO NOTHING
       RETURNING notification_id
     )
     SELECT ev.event_id, ins.notification_id
     FROM ev LEFT JOIN ins ON true`,
    values: [event, businessKey, refs[0][1], now, recipients],
  });
  return {
    eventId: result.rows[0] ? String(result.rows[0].event_id) : null,
    notificationIds: result.rows.map((r) => r.notification_id).filter(Boolean).map(String),
  };
}

function summaryFor(row) {
  switch (row.event) {
    case 'APPLICATION_SUBMITTED':
      return '收到新的报名申请，请及时审批';
    case 'APPLICATION_ACCEPTED':
      return row.confirmation_deadline
        ? `报名已接受，请在 ${iso(row.confirmation_deadline)} 前确认参加`
        : '报名已接受，请尽快确认参加';
    case 'APPLICATION_REJECTED':
      return '很遗憾，本次报名未通过';
    case 'APPLICATION_EXPIRED':
      return '报名已失效（名单已锁定）';
    case 'WAITLIST_OFFERED':
      return `有空位可补位：邀请 ${row.offer_id}，请在 ${iso(row.offer_deadline)} 前答复`;
    default:
      return row.event;
  }
}

/**
 * 当前会话用户的站内收件箱，按创建时间与通知编号倒序。
 */
async function listNotifications({ pool, auth, query, requestId }) {
  const limit = parseLimit(query.limit);
  const params = [auth.userId];
  const where = ['n.recipient_user_id = $1'];

  if (query.cursor !== undefined) {
    const cursor = decodeCursor(query.cursor);
    const at = typeof cursor.c === 'string' ? new Date(cursor.c) : null;
    if (!at || Number.isNaN(at.getTime()) || !/^\d{1,18}$/.test(String(cursor.i || ''))) {
      throw invalidInput('cursor 无效');
    }
    params.push(at, String(cursor.i));
    where.push(`(n.created_at, n.notification_id) < ($${params.length - 1}::timestamptz, $${params.length}::bigint)`);
  }
  params.push(limit + 1);

  const result = await pool.query(
    `SELECT n.notification_id, n.created_at, n.inbox_status, n.push_status,
            e.event, e.business_key, e.activity_id AS event_activity_id,
            e.application_id AS event_application_id, e.offer_id,
            a.confirmation_deadline, a.status AS application_status,
            a.status_reason AS application_status_reason,
            a.activity_id AS application_activity_id,
            o.deadline AS offer_deadline, o.status AS offer_status,
            oa.application_id AS offer_application_id,
            oa.activity_id AS offer_activity_id
     FROM notification n
     JOIN notification_event e ON e.event_id = n.event_id
     LEFT JOIN application a ON a.application_id = e.application_id
     LEFT JOIN waitlist_offer o ON o.offer_id = e.offer_id
     LEFT JOIN application oa ON oa.application_id = o.application_id
     WHERE ${where.join(' AND ')}
     ORDER BY n.created_at DESC, n.notification_id DESC
     LIMIT $${params.length}`,
    params,
  );

  const hasMore = result.rows.length > limit;
  const rows = hasMore ? result.rows.slice(0, limit) : result.rows;
  const items = rows.map((row) => {
    const applicationId = row.event_application_id || row.offer_application_id || null;
    const activityId = row.event_activity_id || row.application_activity_id || row.offer_activity_id || null;
    let deadline = null;
    if (row.event === 'APPLICATION_ACCEPTED' && row.confirmation_deadline) {
      deadline = iso(row.confirmation_deadline);
    } else if (row.event === 'WAITLIST_OFFERED' && row.offer_deadline) {
      deadline = iso(row.offer_deadline);
    }
    return {
      notificationId: String(row.notification_id),
      type: row.event,
      summary: summaryFor(row),
      createdAt: iso(row.created_at),
      activityId: activityId ? String(activityId) : null,
      applicationId: applicationId ? String(applicationId) : null,
      offerId: row.offer_id ? String(row.offer_id) : null,
      confirmationDeadline: deadline,
      inboxStatus: row.inbox_status,
      pushStatus: row.push_status,
    };
  });

  let nextCursor = null;
  if (hasMore) {
    const last = rows[rows.length - 1];
    nextCursor = encodeCursor({ c: iso(last.created_at), i: String(last.notification_id) });
  }
  return { items, nextCursor, requestId };
}

module.exports = { createEvent, listNotifications, summaryFor };

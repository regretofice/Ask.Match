'use strict';

const state = {
  me: null,
  activities: [],
  notifications: [],
  selectedActivityId: null,
  selectedDetail: null,
  applications: [],
  detailRequest: 0,
};

const STATUS_LABELS = {
  SUBMITTED: '已提交',
  ACCEPTED: '已接受',
  CONFIRMED: '已确认',
  REJECTED: '已拒绝',
  WAITLISTED: '候补中',
  WAITLIST_OFFERED: '待确认补位',
  WAITLIST_ENDED: '候补结束',
  PENDING_RECONFIRMATION: '待重新确认',
  WITHDRAWN: '已退出',
  EXPIRED: '已失效',
  ACTIVITY_CANCELLED: '活动已取消',
};

const TYPE_LABELS = {
  APPLICATION_SUBMITTED: '新申请',
  APPLICATION_ACCEPTED: '报名已接受',
  APPLICATION_REJECTED: '报名被拒绝',
  APPLICATION_EXPIRED: '报名失效',
  WAITLIST_OFFERED: '候补补位邀请',
};

const $ = (id) => document.getElementById(id);

function esc(value) {
  return String(value == null ? '' : value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function fmtTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return esc(iso);
  return d.toLocaleString('zh-CN', { hour12: false });
}

function statusLabel(status, reason) {
  const base = STATUS_LABELS[status] || status;
  if (status !== 'EXPIRED') return base;
  const reasonText = {
    ROSTER_LOCKED: '名单已锁定',
    CONFIRMATION_EXPIRED: '确认超时',
    RECONFIRMATION_EXPIRED: '重新确认超时',
  }[reason];
  return reasonText ? `${base}（${reasonText}）` : base;
}

function statusClass(status) {
  if (status === 'CONFIRMED') return 'good';
  if (['ACCEPTED', 'WAITLIST_OFFERED', 'PENDING_RECONFIRMATION'].includes(status)) return 'warn';
  if (['REJECTED', 'EXPIRED', 'ACTIVITY_CANCELLED', 'WAITLIST_ENDED', 'WITHDRAWN'].includes(status)) return 'bad';
  return '';
}

function showFlash(message, isError = false) {
  const el = $('flash');
  el.textContent = message;
  el.className = `flash${isError ? ' error' : ''}`;
  window.clearTimeout(showFlash.timer);
  showFlash.timer = window.setTimeout(() => el.classList.add('hidden'), 4500);
}

async function api(path, options = {}) {
  const session = state.me;
  const init = {
    method: options.method || 'GET',
    headers: { Accept: 'application/json' },
    credentials: 'same-origin',
  };
  if (options.body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(options.body);
  }
  const response = await fetch(path, init);
  let data = null;
  const text = await response.text();
  if (session !== state.me) throw new Error('登录身份已切换');
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }
  if (!response.ok) {
    if (response.status === 401) {
      showLogin();
    }
    const err = new Error(data?.error?.message || `请求失败（${response.status}）`);
    err.status = response.status;
    err.code = data?.error?.code;
    err.reason = data?.error?.reason;
    throw err;
  }
  return data;
}

function showLogin() {
  state.me = null;
  state.notifications = [];
  state.activities = [];
  closeDetail();
  // 退出或会话过期后，下一位用户登录时不能短暂看到上一位的收件箱和提示。
  for (const id of ['who', 'activity-list', 'list-status', 'notification-list', 'flash']) {
    $(id).textContent = '';
  }
  $('flash').classList.add('hidden');
  $('app-view').classList.add('hidden');
  $('login-view').classList.remove('hidden');
  loadIdentities().catch((err) => showFlash(err.message, true));
}

function closeDetail() {
  state.detailRequest += 1;
  state.selectedActivityId = null;
  state.selectedDetail = null;
  state.applications = [];
  $('detail-card').classList.add('hidden');
  for (const id of ['detail-title', 'detail-body', 'my-application', 'organizer-area']) {
    $(id).textContent = '';
  }
}

async function showApp() {
  $('login-view').classList.add('hidden');
  $('app-view').classList.remove('hidden');
  $('who').textContent = `${state.me.nickname}（${state.me.isOperator ? '运营 / ' : ''}${state.me.userId}）`;
  await refreshAll();
}

async function loadIdentities() {
  const data = await api('/auth/test-identities');
  const container = $('identity-buttons');
  container.innerHTML = '';
  for (const identity of data.identities) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'identity-btn';
    btn.innerHTML = `<strong>${esc(identity.key)} · ${esc(identity.nickname)}</strong><span>${identity.isOperator ? '运营测试账号' : '普通测试账号'}</span>`;
    btn.addEventListener('click', async () => {
      try {
        await api('/auth/test-login', { method: 'POST', body: { as: identity.key } });
        await boot();
      } catch (err) {
        showFlash(err.message, true);
      }
    });
    container.appendChild(btn);
  }
}

async function boot() {
  try {
    state.me = await api('/auth/me');
    await showApp();
  } catch (err) {
    if (err.status !== 401) {
      showLogin();
      showFlash(err.message, true);
    }
  }
}

async function refreshAll() {
  await Promise.all([loadActivities(), loadNotifications()]);
  if (state.selectedActivityId) {
    await openDetail(state.selectedActivityId, { keepSelection: true });
  }
}

// 单页上限是 100。N01 的 200 笔申请和较早的补位邀请都可能在下一页。
async function loadItems(path) {
  const items = [];
  let cursor;
  do {
    const suffix = cursor ? `&cursor=${encodeURIComponent(cursor)}` : '';
    const page = await api(`${path}?limit=100${suffix}`);
    items.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor);
  return items;
}

async function loadActivities() {
  state.activities = await loadItems('/activities');
  $('list-status').textContent = `共 ${state.activities.length} 个可见活动`;
  const container = $('activity-list');
  if (state.activities.length === 0) {
    container.innerHTML = '<div class="empty">暂时没有活动。先在上方发布一个吧。</div>';
    return;
  }
  container.innerHTML = state.activities.map((a) => `
    <article class="activity-item" data-id="${esc(a.activityId)}">
      <div>
        <div class="title">${esc(a.type)} · ${esc(a.location)}</div>
        <div class="meta">${esc(fmtTime(a.startAt))} · ${esc(a.feeMode)} · 容量 ${a.capacity}</div>
      </div>
      <div class="seat">余 ${a.remainingSlots} 席</div>
    </article>
  `).join('');
  for (const el of container.querySelectorAll('.activity-item')) {
    el.addEventListener('click', () => openDetail(el.dataset.id));
  }
}

function noticeSummary(notice) {
  // 截止时间单独按本地时间显示，不再并列展示摘要里的 UTC 时间。
  if (notice.confirmationDeadline) {
    if (notice.type === 'WAITLIST_OFFERED') return `有空位可补位，请答复邀请 #${notice.offerId}`;
    if (notice.type === 'APPLICATION_ACCEPTED') return '请由本人确认参加';
  }
  return notice.summary;
}

async function loadNotifications() {
  state.notifications = await loadItems('/notifications');
  const container = $('notification-list');
  if (state.notifications.length === 0) {
    container.innerHTML = '<div class="empty">还没有消息。</div>';
    return;
  }
  container.innerHTML = state.notifications.map((n) => `
    <div class="notice">
      <div class="type">${esc(TYPE_LABELS[n.type] || n.type)} · ${esc(fmtTime(n.createdAt))}</div>
      <div class="summary">${esc(noticeSummary(n))}</div>
      ${n.confirmationDeadline ? `<time>答复截止：${esc(fmtTime(n.confirmationDeadline))}</time>` : ''}
      ${n.activityId ? `<button type="button" class="btn ghost small" data-id="${esc(n.activityId)}">查看活动 #${esc(n.activityId)}</button>` : ''}
    </div>
  `).join('');
  for (const btn of container.querySelectorAll('button[data-id]')) {
    btn.addEventListener('click', () => openDetail(btn.dataset.id));
  }
}

async function openDetail(activityId, { keepSelection = false } = {}) {
  const request = ++state.detailRequest;
  try {
    const detail = await api(`/activities/${activityId}`);
    if (request !== state.detailRequest) return;
    let applications = [];
    if (state.me && detail.organizer.userId === state.me.userId) {
      applications = await loadItems(`/activities/${activityId}/applications`);
    }
    // 登录后才收到的邀请，其 offerId 只随站内通知返回。
    const mine = detail.myApplication;
    if (mine?.status === 'WAITLIST_OFFERED' && !findOfferNotice(mine.applicationId)) {
      await loadNotifications();
    }
    if (request !== state.detailRequest) return;
    state.selectedActivityId = detail.activityId;
    state.selectedDetail = detail;
    state.applications = applications;
    renderDetail();
    $('detail-card').classList.remove('hidden');
    if (!keepSelection) $('detail-card').scrollIntoView({ block: 'nearest' });
  } catch (err) {
    if (request === state.detailRequest) showFlash(err.message, true);
  }
}

function renderDetail() {
  const d = state.selectedDetail;
  if (!d) return;
  const isOrganizer = Boolean(state.me && d.organizer && d.organizer.userId === state.me.userId);
  $('detail-title').textContent = `${d.type} · ${d.location}${isOrganizer ? ' · 我发起的活动' : ''}`;
  $('detail-body').innerHTML = `
    <dl class="kv">
      <div><dt>开始时间</dt><dd>${esc(fmtTime(d.startAt))}</dd></div>
      <div><dt>名单锁定时间</dt><dd>${esc(fmtTime(d.rosterLockAt))}${d.rosterLocked ? '（已锁定）' : ''}</dd></div>
      <div><dt>地点</dt><dd>${esc(d.location)}</dd></div>
      <div><dt>费用</dt><dd>${esc(d.feeMode)}</dd></div>
      <div><dt>剩余名额</dt><dd>${d.remainingSlots} / ${d.capacity}</dd></div>
      <div><dt>安排版本</dt><dd>v${d.arrangementVersion}</dd></div>
      <div><dt>发起者（自动占 1 席）</dt><dd>${esc(d.organizer.nickname)}（失约 ${d.organizer.noShowCount} 次）</dd></div>
      <div><dt>已确认名单</dt><dd>${d.confirmedParticipants.length
        ? d.confirmedParticipants.map((p) => `${esc(p.nickname)}${p.userId === d.organizer.userId ? '（发起者）' : ''}（失约 ${p.noShowCount} 次）`).join('、')
        : '暂无'}</dd></div>
    </dl>
  `;
  renderMyApplication(d);
  renderOrganizerArea(d);
}

function findOfferNotice(applicationId) {
  return state.notifications.find((n) => n.type === 'WAITLIST_OFFERED' && n.applicationId === applicationId && n.offerId)
    || null;
}

function renderMyApplication(d) {
  const box = $('my-application');
  const app = d.myApplication;
  const isOrganizer = Boolean(state.me && d.organizer && d.organizer.userId === state.me.userId);
  if (!app) {
    const canApply = !d.rosterLocked && d.activityStatus === 'SCHEDULED' && d.remainingSlots > 0;
    const canWaitlist = d.canJoinWaitlist;
    box.className = 'application-box empty';
    box.innerHTML = `
      <div class="status-line"><strong>我还没有报名</strong></div>
      <div class="actions">
        ${canApply ? '<button class="btn primary small" data-action="apply">申请加入</button>' : ''}
        ${canWaitlist ? '<button class="btn primary small" data-action="waitlist">加入候补</button>' : ''}
        ${!canApply && !canWaitlist ? '<span class="muted">当前不可报名（已满/已锁定/已取消）。</span>' : ''}
      </div>
    `;
    box.querySelector('[data-action="apply"]')?.addEventListener('click', () => submitApplication(d.activityId, 'APPLY'));
    box.querySelector('[data-action="waitlist"]')?.addEventListener('click', () => submitApplication(d.activityId, 'JOIN_WAITLIST'));
    return;
  }
  const label = statusLabel(app.status, app.statusReason);
  let hint = '';
  if (app.status === 'SUBMITTED') hint = '尚未确认，请勿按已确认安排行程。此状态不占用名额。';
  if (app.status === 'ACCEPTED') hint = `已预留一席，请在 ${fmtTime(app.confirmationDeadline)} 前由本人确认参加。`;
  if (app.status === 'CONFIRMED') {
    hint = isOrganizer
      ? '你是发起者，已自动加入确认名单并占用 1 席，无需申请自己发起的活动；可在下方审批其他报名。'
      : '已进入确认名单，沿用原有预留名额。';
  }
  if (app.status === 'WAITLISTED') hint = '候补中，不占用名额；有空位时按入队顺序邀请。';
  if (app.status === 'WAITLIST_OFFERED') hint = `获得补位邀请，请在 ${fmtTime(app.confirmationDeadline)} 前答复。`;
  if (app.status === 'EXPIRED') hint = '本次报名已失效，不再占用或恢复名额。';
  if (app.status === 'REJECTED') hint = '发起者已拒绝本次申请。';
  if (app.status === 'WAITLIST_ENDED') hint = '候补已结束（拒绝或超时），不计失约。';

  const offer = app.status === 'WAITLIST_OFFERED' ? findOfferNotice(app.applicationId) : null;
  box.className = 'application-box';
  box.innerHTML = `
    <div class="status-line">
      <strong>我的报名 #${esc(app.applicationId)}</strong>
      <span class="status-pill ${statusClass(app.status)}">${esc(label)}</span>
      ${app.inRoster ? '<span class="status-pill good">在确认名单</span>' : ''}
    </div>
    <div class="muted">${esc(hint)}</div>
    <div class="actions">
      ${app.status === 'ACCEPTED' && !d.rosterLocked
        ? '<button class="btn primary small" data-action="confirm">确认参加</button>' : ''}
      ${app.status === 'WAITLIST_OFFERED' && offer
        ? '<button class="btn primary small" data-action="offer-confirm">确认补位</button>'
          + '<button class="btn danger small" data-action="offer-decline">放弃补位</button>' : ''}
      ${app.status === 'WAITLIST_OFFERED' && !offer
        ? '<span class="muted">未找到补位邀请编号，请刷新或查看“我的消息”。</span>' : ''}
    </div>
  `;
  box.querySelector('[data-action="confirm"]')?.addEventListener('click', () => confirmApplication(app.applicationId, d.arrangementVersion));
  box.querySelector('[data-action="offer-confirm"]')?.addEventListener('click', () => respondOffer(app.applicationId, offer, 'CONFIRM', d.arrangementVersion));
  box.querySelector('[data-action="offer-decline"]')?.addEventListener('click', () => respondOffer(app.applicationId, offer, 'DECLINE', d.arrangementVersion));
}

function renderOrganizerArea(d) {
  const area = $('organizer-area');
  if (!state.me || d.organizer.userId !== state.me.userId) {
    area.innerHTML = '';
    return;
  }
  if (state.applications.length === 0) {
    area.innerHTML = '<div class="organizer-area"><strong>申请与候补队列</strong><div class="empty">还没有人报名。</div></div>';
    return;
  }
  area.innerHTML = `
    <div class="organizer-area">
      <strong>申请与候补队列</strong>
      <div class="muted">按报名编号展示；仅待审批（已提交）的报名可接受或拒绝。</div>
      <div style="margin-top:10px">
        ${state.applications.map((a) => `
          <div class="app-row">
            <div class="who-line">
              <strong>${esc(a.applicant.nickname)}</strong>
              ${a.applicant.userId === d.organizer.userId ? '<span class="status-pill good">发起者</span>' : ''}
              <span class="muted">#${esc(a.applicationId)} · 失约 ${a.applicant.noShowCount} 次</span>
              <span class="status-pill ${statusClass(a.status)}">${esc(statusLabel(a.status, a.statusReason))}</span>
            </div>
            <div class="actions">
              ${a.status === 'SUBMITTED'
                ? `<button class="btn primary small" data-action="accept" data-id="${esc(a.applicationId)}">接受</button>
                   <button class="btn danger small" data-action="reject" data-id="${esc(a.applicationId)}">拒绝</button>` : ''}
            </div>
          </div>
        `).join('')}
      </div>
    </div>
  `;
  for (const btn of area.querySelectorAll('[data-action="accept"]')) {
    btn.addEventListener('click', () => decideApplication(btn.dataset.id, 'ACCEPT'));
  }
  for (const btn of area.querySelectorAll('[data-action="reject"]')) {
    btn.addEventListener('click', () => decideApplication(btn.dataset.id, 'REJECT'));
  }
}

async function act(fn, successMessage) {
  try {
    const result = await fn();
    if (successMessage) showFlash(typeof successMessage === 'function' ? successMessage(result) : successMessage);
    await refreshAll();
  } catch (err) {
    showFlash(err.message, true);
    if (err.status !== 401) await refreshAll().catch(() => {});
  }
}

function submitApplication(activityId, intent) {
  return act(
    async () => {
      try {
        const result = await api(`/activities/${activityId}/applications`, { method: 'POST', body: { intent } });
        if (result?.status) return result;
      } catch (err) {
        if (err.status) throw err;
      }
      throw new Error('报名结果待确认，请联网后刷新详情或重试');
    },
    (result) => `当前报名状态：${statusLabel(result.status, result.statusReason)}`
      + (result.rosterConflict === true ? '。名单中有你已屏蔽的用户。' : ''),
  );
}

function decideApplication(applicationId, decision) {
  return act(
    () => api(`/applications/${applicationId}/decision`, { method: 'POST', body: { decision } }),
    (result) => `审批结果：${statusLabel(result.status, result.statusReason)}，余 ${result.remainingSlots} 席`,
  );
}

function confirmApplication(applicationId, arrangementVersion) {
  return act(
    () => api(`/applications/${applicationId}/confirm`, {
      method: 'POST',
      body: { arrangementVersion },
    }),
    '已确认参加',
  );
}

function respondOffer(applicationId, notice, decision, arrangementVersion) {
  return act(
    () => api(`/applications/${applicationId}/waitlist-response`, {
      method: 'POST',
      body: { offerId: notice.offerId, decision, arrangementVersion },
    }),
    decision === 'CONFIRM' ? '已确认补位' : '已放弃补位',
  );
}

function defaultStartValue() {
  const d = new Date(Date.now() + 24 * 60 * 60 * 1000);
  d.setMinutes(0, 0, 0);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function bindEvents() {
  $('publish-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const startValue = $('f-start').value;
    if (!startValue) {
      showFlash('请选择开始时间', true);
      return;
    }
    const startAt = new Date(startValue).toISOString();
    const body = {
      type: $('f-type').value.trim(),
      startAt,
      location: $('f-location').value.trim(),
      capacity: Number($('f-capacity').value),
      feeMode: $('f-fee').value,
    };
    try {
      const created = await api('/activities', { method: 'POST', body });
      showFlash('活动已发布');
      await refreshAll();
      await openDetail(created.activityId);
    } catch (err) {
      showFlash(err.message, true);
    }
  });
  $('refresh-btn').addEventListener('click', () => {
    refreshAll().then(() => showFlash('已刷新')).catch((err) => showFlash(err.message, true));
  });
  $('logout-btn').addEventListener('click', async () => {
    try {
      await api('/auth/logout', { method: 'POST' });
    } catch (err) {
      if (err.status !== 401) showFlash('退出失败，请联网后重试。', true);
      return;
    }
    showLogin();
  });
  $('detail-close').addEventListener('click', closeDetail);
}

bindEvents();
$('f-start').value = defaultStartValue();
boot();

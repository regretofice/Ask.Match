'use strict';

/**
 * 手工浏览器走查工具：用两个独立 Chrome 会话走通 M01–M05 与候补/补位。
 *
 * 用法（仅用于测试库，脚本会重建 askmatch schema 并写入 O/A/B/X/R）：
 *   $env:DATABASE_URL='postgres://postgres:postgres@127.0.0.1:5432/askmatch'
 *   $env:UI_PORT='3210'                # 可选
 *   $env:CHROME_PATH='C:\...\chrome.exe' # 可选，默认探测 Chrome/Edge
 *   node tools/browser-walkthrough.cjs
 *
 * 截图与结果写入 test/evidence/ui/，可用 UI_EVIDENCE_DIR 另存本轮证据。
 * 该脚本不在 npm test 中自动执行。
 */

const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const codeDir = path.resolve(__dirname, '..');
const { Client } = require(path.join(codeDir, 'node_modules', 'pg'));
const evidenceDir = process.env.UI_EVIDENCE_DIR || path.join(codeDir, 'test', 'evidence', 'ui');
fs.mkdirSync(evidenceDir, { recursive: true });

const DATABASE_URL = process.env.DATABASE_URL || 'postgres://postgres:postgres@127.0.0.1:5432/askmatch';
const UI_PORT = Number(process.env.UI_PORT || 3210);
const BASE = `http://127.0.0.1:${UI_PORT}`;
const env = { ...process.env, DATABASE_URL, PORT: String(UI_PORT), NODE_ENV: 'test', M1_TEST_IDENTITY: 'true' };
const CHROME_PATH = process.env.CHROME_PATH || [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].find((candidate) => fs.existsSync(candidate));

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function waitFor(fn, label, timeoutMs = 15000) {
  const started = Date.now();
  let lastError;
  while (Date.now() - started < timeoutMs) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (err) {
      lastError = err;
    }
    await sleep(150);
  }
  throw new Error(`等待超时: ${label}${lastError ? ` (${lastError.message})` : ''}`);
}

class CDP {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.id = 0;
    this.pending = new Map();
  }
  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve);
      this.ws.addEventListener('error', (e) => reject(new Error(`websocket error: ${e.message || e.type}`)));
    });
    this.ws.addEventListener('message', (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(JSON.stringify(msg.error)));
        else resolve(msg.result);
      }
    });
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async evaluate(expression) {
    const result = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (result.exceptionDetails) {
      throw new Error(`页面脚本异常: ${JSON.stringify(result.exceptionDetails.exception?.description || result.exceptionDetails)}`);
    }
    return result.result.value;
  }
  async navigate(url) {
    await this.send('Page.enable');
    await this.send('Runtime.enable');
    await this.send('Page.navigate', { url });
    await waitFor(() => this.evaluate('document.readyState === "complete"'), `页面加载 ${url}`);
  }
  async screenshot(name) {
    const result = await this.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    const file = path.join(evidenceDir, name);
    fs.writeFileSync(file, Buffer.from(result.data, 'base64'));
    return file;
  }
  close() {
    try { this.ws.close(); } catch { /* ignore */ }
  }
}

function killTree(pid) {
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      process.kill(pid, 'SIGKILL');
    }
  } catch {
    // 进程可能已退出。
  }
}

async function launchChrome(port) {
  if (!CHROME_PATH) {
    throw new Error('未找到 Chrome/Edge，请通过 CHROME_PATH 指定浏览器可执行文件');
  }
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), `askmatch-chrome-${port}-`));
  const child = spawn(CHROME_PATH, [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--remote-allow-origins=*',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${userDataDir}`,
    '--window-size=1280,1500',
    'about:blank',
  ], { stdio: 'ignore' });
  const version = await waitFor(async () => {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`);
    return res.ok ? res.json() : null;
  }, `Chrome ${port} 启动`, 20000);
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const page = targets.find((t) => t.type === 'page');
  const cdp = new CDP(page.webSocketDebuggerUrl);
  await cdp.connect();
  return { child, cdp, version, userDataDir };
}

async function login(cdp, key) {
  await cdp.navigate(BASE);
  await waitFor(
    () => cdp.evaluate("document.querySelectorAll('.identity-btn').length === 5"),
    `测试身份列表 ${key}`,
  );
  await cdp.evaluate(`(() => {
    const btn = [...document.querySelectorAll('.identity-btn')].find((b) => b.textContent.includes('${key} ·'));
    if (!btn) throw new Error('未找到身份 ${key}');
    btn.click();
    return true;
  })()`);
  await waitFor(
    () => cdp.evaluate("!document.getElementById('app-view').classList.contains('hidden')"),
    `${key} 登录后进入主界面`,
  );
}

async function logout(cdp) {
  await cdp.evaluate("document.getElementById('logout-btn').click(); true");
  await waitFor(
    () => cdp.evaluate("!document.getElementById('login-view').classList.contains('hidden')"),
    '退出后回到登录页',
  );
}

async function clickActivity(cdp, activityId) {
  await cdp.evaluate('document.getElementById("refresh-btn").click(); true');
  await sleep(250);
  await cdp.evaluate(`(() => {
    const el = [...document.querySelectorAll('.activity-item')].find((e) => e.dataset.id === ${JSON.stringify(activityId)});
    if (!el) throw new Error('活动列表中没有目标活动');
    el.click();
    return true;
  })()`);
  await waitFor(
    () => cdp.evaluate("!document.getElementById('detail-card').classList.contains('hidden')"),
    '活动详情展开',
  );
}

async function checkSeats(cdp, activityId, remaining) {
  await waitFor(() => cdp.evaluate(`(() => {
    const item = [...document.querySelectorAll('.activity-item')].find((el) => el.dataset.id === ${JSON.stringify(activityId)});
    const field = [...document.querySelectorAll('#detail-body dt')].find((el) => el.textContent === '剩余名额');
    return item?.querySelector('.seat')?.textContent === '余 ${remaining} 席'
      && field?.nextElementSibling?.textContent === '${remaining} / 4';
  })()`), `列表与详情均显示余 ${remaining} 席`);
}

async function acceptApplicant(cdp, nickname, expectedStatusAfter) {
  await waitFor(
    () => cdp.evaluate(`(() => {
      const row = [...document.querySelectorAll('#organizer-area .app-row')]
        .find((r) => r.textContent.includes(${JSON.stringify(nickname)}) && r.textContent.includes('已提交'));
      return Boolean(row);
    })()`),
    `发起者看到 ${nickname} 的待审申请`,
  );
  await cdp.evaluate(`(() => {
    const row = [...document.querySelectorAll('#organizer-area .app-row')]
      .find((r) => r.textContent.includes(${JSON.stringify(nickname)}) && r.textContent.includes('已提交'));
    row.querySelector('[data-action="accept"]').click();
    return true;
  })()`);
  await waitFor(
    () => cdp.evaluate(`(() => {
      const row = [...document.querySelectorAll('#organizer-area .app-row')]
        .find((r) => r.textContent.includes(${JSON.stringify(nickname)}));
      return Boolean(row && row.textContent.includes(${JSON.stringify(expectedStatusAfter)}));
    })()`),
    `发起者接受 ${nickname} 后状态为 ${expectedStatusAfter}`,
  );
}

async function main() {
  const children = [];
  try {
    execFileSync(process.execPath, ['db/reset.js'], { cwd: codeDir, env, stdio: 'inherit' });
    execFileSync(process.execPath, ['db/seed.js'], { cwd: codeDir, env, stdio: 'inherit' });
    const server = spawn(process.execPath, ['src/server.js'], { cwd: codeDir, env, stdio: 'ignore' });
    children.push(server);
    await waitFor(async () => {
      const res = await fetch(`${BASE}/healthz`);
      return res.ok;
    }, 'M1 服务器启动', 15000);

    const organizer = await launchChrome(9222);
    const applicant = await launchChrome(9223);
    children.push(organizer.child, applicant.child);
    const O = organizer.cdp;
    const A = applicant.cdp;

    await O.navigate(BASE);
    await waitFor(() => O.evaluate("document.querySelectorAll('.identity-btn').length === 5"), 'O 登录页');
    await O.screenshot('01-login.png');
    await login(O, 'O');
    await O.screenshot('02-organizer-home.png');

    // O 发布活动（使用页面默认的明天开始时间）。
    await O.evaluate(`(() => {
      const set = (id, value) => {
        const el = document.getElementById(id);
        el.value = value;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      };
      set('f-type', 'SPORTS');
      set('f-location', '操场');
      // 容量 4 = 发起者自动占 1 席 + 3 个对外名额。
      set('f-capacity', '4');
      set('f-fee', 'AA');
      document.getElementById('publish-form').requestSubmit();
      return true;
    })()`);
    await waitFor(
      () => O.evaluate("!document.getElementById('detail-card').classList.contains('hidden') && document.getElementById('detail-title').textContent.includes('操场')"),
      'O 发布后打开详情',
    );
    const activityId = await O.evaluate("document.querySelector('.activity-item').dataset.id");
    await checkSeats(O, activityId, 3);
    await O.screenshot('03-organizer-published.png');

    // A 登录、打开活动、申请加入。
    await login(A, 'A');
    await A.screenshot('04-applicant-home.png');
    await clickActivity(A, activityId);
    await waitFor(
      () => A.evaluate("document.getElementById('my-application').textContent.includes('我还没有报名')"),
      'A 看到未报名状态',
    );
    await A.evaluate("document.querySelector('[data-action=\"apply\"]').click(); true");
    await waitFor(
      () => A.evaluate("document.getElementById('my-application').textContent.includes('已提交') && document.getElementById('my-application').textContent.includes('尚未确认')"),
      'A 报名后显示已提交',
    );
    const applicationId = await A.evaluate("document.querySelector('#my-application strong').textContent.match(/#(\\d+)/)[1]");
    await checkSeats(A, activityId, 3);
    await A.screenshot('05-applicant-submitted.png');

    // O 刷新，看到 A 的待审批申请，点击接受。
    await clickActivity(O, activityId);
    await waitFor(
      () => O.evaluate("document.getElementById('organizer-area').textContent.includes('参与者A') && document.getElementById('organizer-area').textContent.includes('接受')"),
      'O 看到 A 的待审申请',
    );
    await O.screenshot('06-organizer-pending.png');
    await O.evaluate("document.querySelector('#organizer-area [data-action=\"accept\"]').click(); true");
    await waitFor(
      () => O.evaluate("document.getElementById('organizer-area').textContent.includes('参与者A') && document.getElementById('organizer-area').textContent.includes('已接受')"),
      'O 接受后 A 显示已接受',
    );
    await checkSeats(O, activityId, 2);
    await O.screenshot('07-organizer-accepted.png');

    // A 刷新：收到接受通知，页面显示已接受与确认按钮。
    await clickActivity(A, activityId);
    await waitFor(
      () => A.evaluate("document.getElementById('my-application').textContent.includes('已接受') && document.getElementById('my-application').textContent.includes('确认参加')"),
      'A 看到已接受与确认按钮',
    );
    await waitFor(
      () => A.evaluate("document.getElementById('notification-list').textContent.includes('报名已接受')"),
      'A 收到接受站内通知',
    );
    await checkSeats(A, activityId, 2);
    await A.screenshot('08-applicant-accepted-notification.png');

    // A 确认参加。
    await A.evaluate("document.querySelector('[data-action=\"confirm\"]').click(); true");
    await waitFor(
      () => A.evaluate("document.getElementById('my-application').textContent.includes('已确认') && document.getElementById('my-application').textContent.includes('在确认名单')"),
      'A 确认后显示已确认',
    );
    await checkSeats(A, activityId, 2);
    await A.screenshot('09-applicant-confirmed.png');

    // O 刷新：确认名单中出现 A。
    await clickActivity(O, activityId);
    await waitFor(
      () => O.evaluate("document.getElementById('detail-body').textContent.includes('参与者A') && document.getElementById('detail-body').textContent.includes('已确认名单')"),
      'O 看到已确认名单包含 A',
    );
    await O.screenshot('10-organizer-confirmed.png');

    // 双方重新登录回查：状态一致，报名编号不变。
    await logout(O);
    await login(O, 'O');
    await clickActivity(O, activityId);
    await waitFor(
      () => O.evaluate("document.getElementById('detail-body').textContent.includes('参与者A')"),
      'O 重新登录后仍看到 A 在名单',
    );
    await checkSeats(O, activityId, 2);
    await waitFor(() => O.evaluate(`[...document.querySelectorAll('#organizer-area .app-row')].some(
      (row) => row.textContent.includes('参与者A') && row.textContent.includes('#${applicationId} ·')
        && row.textContent.includes('已确认'))`), 'O 重新登录后原报名编号与状态一致');
    await logout(A);
    await login(A, 'A');
    await clickActivity(A, activityId);
    await waitFor(
      () => A.evaluate("document.getElementById('my-application').textContent.includes('已确认')"),
      'A 重新登录后仍为已确认',
    );
    const applicationIdAfter = await A.evaluate("document.getElementById('my-application').textContent.match(/#(\\d+)/)[1]");
    if (applicationIdAfter !== applicationId) {
      throw new Error(`重登录后报名编号变化: ${applicationId} -> ${applicationIdAfter}`);
    }
    await checkSeats(A, activityId, 2);
    await A.screenshot('11-applicant-after-relogin.png');

    // ---- 浏览器候补/补位流程：B 接受后不确认，X 确认占满，R 入候补 ----
    // 当前容量 3：A 已确认占 1 席，余 2 席。
    await logout(A);
    await login(A, 'B');
    await clickActivity(A, activityId);
    await waitFor(
      () => A.evaluate("document.getElementById('my-application').textContent.includes('我还没有报名')"),
      'B 看到未报名状态',
    );
    await A.evaluate("document.querySelector('[data-action=\"apply\"]').click(); true");
    await waitFor(
      () => A.evaluate("document.getElementById('my-application').textContent.includes('已提交')"),
      'B 申请提交',
    );
    await clickActivity(O, activityId);
    await acceptApplicant(O, '参与者B', '已接受');

    await logout(A);
    await login(A, 'X');
    await clickActivity(A, activityId);
    await waitFor(
      () => A.evaluate("document.getElementById('my-application').textContent.includes('我还没有报名')"),
      'X 看到未报名状态',
    );
    await A.evaluate("document.querySelector('[data-action=\"apply\"]').click(); true");
    await waitFor(
      () => A.evaluate("document.getElementById('my-application').textContent.includes('已提交')"),
      'X 申请提交',
    );
    await clickActivity(O, activityId);
    await acceptApplicant(O, '路人X', '已接受');
    await clickActivity(A, activityId);
    await waitFor(
      () => A.evaluate("document.getElementById('my-application').textContent.includes('已接受') && document.getElementById('my-application').textContent.includes('确认参加')"),
      'X 看到已接受与确认按钮',
    );
    await A.evaluate("document.querySelector('[data-action=\"confirm\"]').click(); true");
    await waitFor(
      () => A.evaluate("document.getElementById('my-application').textContent.includes('已确认')"),
      'X 确认参加',
    );

    // R 登录：已满员且未锁定，只能加入候补。
    await logout(A);
    await login(A, 'R');
    await clickActivity(A, activityId);
    await waitFor(
      () => A.evaluate("Boolean(document.querySelector('[data-action=\"waitlist\"]'))"),
      'R 看到加入候补按钮',
    );
    await A.evaluate("document.querySelector('[data-action=\"waitlist\"]').click(); true");
    await waitFor(
      () => A.evaluate("document.getElementById('my-application').textContent.includes('候补中')"),
      'R 加入候补',
    );
    await checkSeats(A, activityId, 0);
    await A.screenshot('12-waitlisted.png');

    // 令 B 的确认截止已过（等价于可控时钟推进），触发服务端到期处理 → R 获得补位邀请。
    const db = new Client({ connectionString: DATABASE_URL, options: '-c search_path=askmatch,public' });
    await db.connect();
    try {
      await db.query(
        `UPDATE application
         SET confirmation_deadline = now() - interval '1 minute'
         WHERE activity_id = $1 AND status = 'ACCEPTED'
           AND user_id = (
             SELECT u.user_id FROM app_user u
             JOIN account a ON a.account_id = u.account_id
             WHERE a.login_name = 'testb'
           )`,
        [activityId],
      );
    } finally {
      await db.end();
    }
    const jobRes = await fetch(`${BASE}/internal/jobs/run`, { method: 'POST' });
    if (!jobRes.ok) throw new Error('触发到期任务失败');

    await clickActivity(A, activityId);
    await waitFor(
      () => A.evaluate("document.getElementById('my-application').textContent.includes('待确认补位') && Boolean(document.querySelector('[data-action=\"offer-confirm\"]'))"),
      'R 看到补位邀请与确认按钮',
    );
    await waitFor(
      () => A.evaluate("document.getElementById('notification-list').textContent.includes('有空位可补位')"),
      'R 收到补位邀请通知',
    );
    await checkSeats(A, activityId, 1);
    await A.screenshot('13-waitlist-offer.png');
    await A.evaluate("document.querySelector('[data-action=\"offer-confirm\"]').click(); true");
    await waitFor(
      () => A.evaluate("document.getElementById('my-application').textContent.includes('已确认') && document.getElementById('my-application').textContent.includes('在确认名单')"),
      'R 确认补位后进入确认名单',
    );
    await checkSeats(A, activityId, 0);
    await A.screenshot('14-waitlist-confirmed.png');
    await clickActivity(O, activityId);
    await waitFor(
      () => O.evaluate("document.getElementById('detail-body').textContent.includes('运营R')"),
      'O 看到 R 进入确认名单',
    );
    await checkSeats(O, activityId, 0);
    await O.screenshot('15-organizer-waitlist-confirmed.png');

    const checkDb = new Client({ connectionString: DATABASE_URL, options: '-c search_path=askmatch,public' });
    await checkDb.connect();
    let finalState;
    try {
      const apps = await checkDb.query(
        `SELECT a.login_name, ap.status, ap.status_reason
         FROM application ap
         JOIN app_user u ON u.user_id = ap.user_id
         JOIN account a ON a.account_id = u.account_id
         WHERE ap.activity_id = $1 ORDER BY a.login_name`,
        [activityId],
      );
      const offers = await checkDb.query(
        `SELECT o.offer_id, o.arrangement_version, o.status, a.login_name
         FROM waitlist_offer o
         JOIN application ap ON ap.application_id = o.application_id
         JOIN app_user u ON u.user_id = ap.user_id
         JOIN account a ON a.account_id = u.account_id
         WHERE ap.activity_id = $1 ORDER BY o.offer_id`,
        [activityId],
      );
      finalState = { applications: apps.rows, offers: offers.rows };
    } finally {
      await checkDb.end();
    }
    const rApp = finalState.applications.find((row) => row.login_name === 'testr');
    const bApp = finalState.applications.find((row) => row.login_name === 'testb');
    if (!rApp || rApp.status !== 'CONFIRMED') throw new Error(`R 最终状态不是 CONFIRMED: ${JSON.stringify(rApp)}`);
    if (!bApp || bApp.status !== 'EXPIRED' || bApp.status_reason !== 'CONFIRMATION_EXPIRED') {
      throw new Error(`B 最终状态不是确认超时: ${JSON.stringify(bApp)}`);
    }
    if (!finalState.offers.some((o) => o.login_name === 'testr' && o.status === 'ACCEPTED')) {
      throw new Error(`R 的补位邀请未记录 ACCEPTED: ${JSON.stringify(finalState.offers)}`);
    }

    const result = {
      status: 'passed',
      executedAt: new Date().toISOString(),
      node: process.version,
      platform: `${process.platform}-${process.arch}`,
      activityId,
      applicationId,
      browser: organizer.version.Browser,
      steps: [
        'O 登录并发布活动',
        'A 登录、打开详情并申请（已提交）',
        'O 刷新看到待审申请并接受（已接受，余量减一）',
        'A 收到接受通知并看到确认截止时间',
        'A 确认参加（已确认，在确认名单）',
        'O 看到确认名单包含 A',
        '双方退出并重新登录回查，状态一致且报名编号不变',
        'B 申请并由 O 接受（已接受，未确认），X 申请、被接受并确认占满名额',
        'R 登录看到满员，加入候补（候补中）',
        'B 的确认截止到期后 R 收到补位邀请（待确认补位），在浏览器确认补位（已确认）',
        'O 刷新看到 R 进入确认名单，数据库记录 B 确认超时失效、R 的补位邀请 ACCEPTED',
      ],
      finalState,
      screenshots: fs.readdirSync(evidenceDir).filter((f) => f.endsWith('.png')).sort(),
    };
    fs.writeFileSync(path.join(evidenceDir, 'walkthrough-result.json'), `${JSON.stringify(result, null, 2)}\n`);
    console.log(JSON.stringify(result, null, 2));
  } finally {
    for (const child of children.reverse()) {
      if (child && child.pid) killTree(child.pid);
    }
  }
}

main().catch((err) => {
  console.error(err.stack || err.message);
  process.exit(1);
});

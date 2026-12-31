'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { setup } = require('../test-support/helpers');

let t;

before(async () => {
  t = await setup();
});

async function createBrowser() {
  const script = await t.request('GET', '/app.js');
  const elements = new Map();
  function getElementById(id) {
    if (!elements.has(id)) elements.set(id, {
      addEventListener() {}, scrollIntoView() {}, querySelectorAll: () => [], querySelector: () => null,
      classList: { add() {}, remove() {} },
    });
    return elements.get(id);
  }
  const browser = vm.createContext({
    document: { getElementById },
    window: { clearTimeout() {}, setTimeout() {} },
    // 登录初始化不参与本例，单独驱动提交与刷新。
    fetch: () => new Promise(() => {}),
  });
  vm.runInContext(script.text, browser);
  return { browser, el: getElementById, flash: getElementById('flash') };
}

test('N03 页面：断网提示待确认，重试显示服务器最新状态，业务错误保留原提示', async () => {
  const { browser, flash } = await createBrowser();
  browser.fetch = async () => { throw new TypeError('offline'); };
  await browser.submitApplication(1, 'APPLY');
  assert.match(flash.textContent, /结果待确认/);
  for (const [status, body, expected] of [
    [201, { status: 'SUBMITTED', rosterConflict: true }, '当前报名状态：已提交。名单中有你已屏蔽的用户。'],
    [200, { status: 'ACCEPTED' }, '当前报名状态：已接受'],
    [409, { error: { message: '名单已锁定' } }, '名单已锁定'],
  ]) {
    browser.fetch = async (url, init) => init.method === 'POST'
      ? Response.json(body, { status })
      : Response.json({ items: [] });
    await browser.submitApplication(1, 'APPLY');
    assert.equal(flash.textContent, expected);
  }
});

test('M06/M08 页面：审批提示使用实际状态和余量，满员时不误报接受', async () => {
  const { browser, flash } = await createBrowser();
  for (const [decision, status, label, remainingSlots] of [
    ['ACCEPT', 'WAITLISTED', '候补中', 0],
    ['ACCEPT', 'ACCEPTED', '已接受', 1],
    ['REJECT', 'REJECTED', '已拒绝', 1],
  ]) {
    browser.fetch = async (url, init) => init.method === 'POST'
      ? Response.json({ status, remainingSlots })
      : Response.json({ items: [] });
    await browser.decideApplication('8', decision);
    assert.equal(flash.textContent, `审批结果：${label}，余 ${remainingSlots} 席`);
  }
});

test('N01/M12 页面：申请、活动和消息能读到下一页，旧页的补位邀请可答复', async () => {
  const { browser, el } = await createBrowser();
  const user = { userId: '1', nickname: '发起者O', noShowCount: 0 };
  const activity = { activityId: '9', organizer: user, confirmedParticipants: [], capacity: 2, remainingSlots: 1 };
  const rows = {
    '/activities': [{ activityId: '8' }, { ...activity, location: '操场' }],
    '/activities/9/applications': ['1', '2'].map((applicationId) => ({ applicationId, applicant: user, status: 'SUBMITTED' })),
    '/notifications': [{ type: 'APPLICATION_ACCEPTED' }, {
      type: 'WAITLIST_OFFERED', applicationId: '7', offerId: '6', activityId: '9',
      summary: '请在 2026-12-31T00:30:00.000Z 前答复', confirmationDeadline: '2026-12-31T00:30:00.000Z',
    }],
  };
  browser.fetch = async (url) => {
    const [path, query] = url.split('?');
    if (path === '/activities/9') return Response.json(activity);
    const cursor = new URLSearchParams(query).get('cursor');
    if (cursor !== null && cursor !== 'next+/=') throw new Error('游标编码错误');
    return Response.json({ items: [rows[path][cursor ? 1 : 0]], nextCursor: cursor ? null : 'next+/=' });
  };
  vm.runInContext('state.me = { userId: "1" }', browser);
  await browser.refreshAll();
  await browser.openDetail('9');
  assert.match(el('activity-list').innerHTML, /操场/);
  assert.match(el('organizer-area').innerHTML, /#2 /);
  assert.match(el('notification-list').innerHTML, /查看活动 #9/);
  assert.match(el('notification-list').innerHTML, /答复截止/);
  assert.doesNotMatch(el('notification-list').innerHTML, /T00:30:00.000Z/);
  browser.renderMyApplication({ myApplication: { applicationId: '7', status: 'WAITLIST_OFFERED' } });
  assert.match(el('my-application').innerHTML, /确认补位/);
  assert.match(el('my-application').innerHTML, /放弃补位/);
});

test('M07/N02 页面：结束会话清空报名和消息，旧的详情响应不再显示', async () => {
  const { browser, el } = await createBrowser();
  vm.runInContext('state.me = { userId: "1" }', browser);
  el('notification-list').textContent = '报名已接受';
  el('my-application').textContent = '我的报名 #7';
  el('flash').textContent = '名单中有你已屏蔽的用户。';
  let finish;
  browser.fetch = () => new Promise((resolve) => { finish = resolve; });
  const pending = browser.openDetail('9');
  browser.fetch = async () => Response.json({ identities: [] });
  browser.showLogin();
  finish(Response.json({ activityId: '9', organizer: { userId: '2' }, confirmedParticipants: [] }));
  await pending;
  for (const id of ['my-application', 'notification-list', 'flash']) assert.equal(el(id).textContent, '');
  assert.equal(vm.runInContext('state.selectedDetail', browser), null);
});

after(async () => {
  await t.close();
});

test('最小界面：原生 HTML/CSS/JS 由 Express 提供，无构建链', async () => {
  const page = await t.request('GET', '/');
  assert.equal(page.status, 200);
  assert.ok(page.text.includes('有问必搭'));
  assert.ok(page.text.includes('id="publish-form"'));
  assert.ok(page.text.includes('id="activity-list"'));
  assert.ok(page.text.includes('id="my-application"'));
  assert.ok(page.text.includes('id="notification-list"'));
  assert.ok(page.text.includes('/app.js'));
  assert.ok(page.text.includes('/styles.css'));

  const script = await t.request('GET', '/app.js');
  assert.equal(script.status, 200);
  assert.ok(script.text.includes('/auth/test-login'));
  assert.ok(script.text.includes('/waitlist-response'));
  assert.ok(script.text.includes('/applications/'));
  assert.ok(!/react|vue|angular|webpack|vite/i.test(page.text + script.text));

  const css = await t.request('GET', '/styles.css');
  assert.equal(css.status, 200);
  assert.ok(css.text.includes('.activity-item'));

  const identities = await t.request('GET', '/auth/test-identities');
  assert.equal(identities.status, 200);
  assert.deepEqual(identities.body.identities.map((i) => i.key), ['O', 'A', 'B', 'X', 'R']);

  const health = await t.request('GET', '/healthz');
  assert.equal(health.status, 200);
  assert.equal(health.body.status, 'ok');
});

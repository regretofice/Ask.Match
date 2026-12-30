'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { setup } = require('../test-support/helpers');

let t;

before(async () => {
  t = await setup();
});

test('N03 页面：断网提示待确认，重试显示服务器最新状态，业务错误保留原提示', async () => {
  const script = await t.request('GET', '/app.js');
  const flash = {};
  const element = { addEventListener() {} };
  const browser = vm.createContext({
    document: { getElementById: (id) => id === 'flash' ? flash : element },
    window: { clearTimeout() {}, setTimeout() {} },
    // 登录初始化不参与本例，单独驱动提交与刷新。
    fetch: () => new Promise(() => {}),
  });
  vm.runInContext(script.text, browser);
  browser.fetch = async () => { throw new TypeError('offline'); };
  await browser.submitApplication(1, 'APPLY');
  assert.match(flash.textContent, /结果待确认/);
  for (const [status, body, expected] of [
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

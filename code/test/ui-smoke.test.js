'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { setup } = require('../test-support/helpers');

let t;

before(async () => {
  t = await setup();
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

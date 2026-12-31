'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { setup } = require('../test-support/helpers');

test('测试身份隔离：关闭 M1_TEST_IDENTITY 后，测试登录与身份列表不可用', async () => {
  const t = await setup({ M1_TEST_IDENTITY: 'false' });
  try {
    const list = await t.request('GET', '/auth/test-identities');
    assert.equal(list.status, 404);
    const login = await t.request('POST', '/auth/test-login', { body: { as: 'O' } });
    assert.equal(login.status, 404);
    assert.equal(login.headers.get('set-cookie'), null);

    const startAt = new Date(t.clock.now().getTime() + 24 * 60 * 60 * 1000).toISOString();
    const publish = await t.request('POST', '/activities', {
      body: {
        type: 'SPORTS', startAt, location: '操场', capacity: 2, feeMode: 'AA',
      },
    });
    assert.equal(publish.status, 401);
    assert.equal(publish.body.error.code, 'UNAUTHENTICATED');

    const jobs = await t.request('POST', '/internal/jobs/run');
    assert.equal(jobs.status, 404);
    const health = await t.request('GET', '/healthz');
    assert.equal(health.status, 200);
  } finally {
    await t.close();
  }
});

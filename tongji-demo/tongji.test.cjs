'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright-core');
const { authenticate } = require('./tongji.cjs');

const demo = 'https://dev.tongji.edu.cn/authorization-demo/';
const oidc = 'https://api.tongji.edu.cn/keycloak/realms/OpenPlatform/protocol/openid-connect';

let browser;
test.before(async () => {
  browser = await chromium.launch({ channel: 'msedge', headless: true });
});
test.after(async () => browser?.close());

// 在临时浏览器中拦截全部请求。测试不连接学校，也没有账号输入框。
async function simulate(scenario) {
  const context = await browser.newContext({ serviceWorkers: 'block' });
  await context.route('**/*', async route => {
    const url = route.request().url();
    const html = body => route.fulfill({ contentType: 'text/html', body });
    if (url === demo) {
      const auth = oidc + '/auth?state=abc&redirect_uri=' + encodeURIComponent(demo);
      return html(`<a id="login-btn" href="${auth}">继续</a>`);
    }
    if (url.startsWith(oidc + '/auth?')) {
      if (scenario === 'close' || scenario === 'timeout') return html('等待');
      const callback = {
        deny: 'error=access_denied&state=abc',
        mismatch: 'code=example&state=wrong'
      }[scenario] || 'code=example&state=abc';
      return html(`<script>location.replace('${demo}?${callback}')</script>`);
    }
    if (url.startsWith(demo + '?')) {
      return html(`<div id="user-details"></div><script>
        fetch('${oidc}/userinfo').then(() => {
          history.replaceState({}, '', location.pathname);
          document.querySelector('#user-details').innerHTML =
            '<div class="${scenario === 'error' ? 'error-message' : 'user-info-item'}">结果</div>';
        });
      </script>`);
    }
    if (url === oidc + '/userinfo') {
      return route.fulfill({
        status: scenario === 'unauthorized' ? 401 : 200,
        headers: { 'access-control-allow-origin': '*' },
        json: {}
      });
    }
    return route.abort();
  });
  return {
    async newPage() {
      const page = await context.newPage();
      if (scenario === 'close') {
        page.on('domcontentloaded', () => {
          if (page.url().startsWith(oidc + '/auth?')) void page.close();
        });
      }
      return page;
    },
    close: () => context.close()
  };
}

for (const scenario of ['success', 'deny', 'mismatch', 'error', 'unauthorized', 'close', 'timeout']) {
  test(scenario, { timeout: 5000 }, async () => {
    const result = await authenticate(() => simulate(scenario), scenario === 'timeout' ? 500 : 6000);
    assert.equal(result, scenario === 'success');
  });
}

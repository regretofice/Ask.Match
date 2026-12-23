'use strict';

const { chromium } = require('playwright-core');

const DEMO = 'https://dev.tongji.edu.cn/authorization-demo/';
const OIDC = 'https://api.tongji.edu.cn/keycloak/realms/OpenPlatform/protocol/openid-connect';

async function openBrowser() {
  for (const channel of ['msedge', 'chrome']) {
    try {
      return await chromium.launch({ channel, headless: false, handleSIGINT: false });
    } catch {
      // 本机可能只安装了其中一种浏览器。
    }
  }
  throw new Error('请安装 Edge 或 Chrome。');
}

async function login(page) {
  const start = await page.goto(DEMO, { waitUntil: 'domcontentloaded', timeout: 30000 });
  if (!start?.ok() || page.url() !== DEMO) return false;

  // 授权请求和令牌交换都由同济官方演示页完成。这里只核对本次跳转及结果。
  let userInfoOk = false;
  page.on('response', response => {
    if (response.url() === OIDC + '/userinfo' && response.request().method() === 'GET') {
      userInfoOk = response.status() === 200;
    }
  });

  const [request, frame] = await Promise.all([
    page.waitForRequest(req => req.url().startsWith(OIDC + '/auth?'), { timeout: 30000 }),
    page.waitForEvent('framenavigated', {
      predicate: frame => frame === page.mainFrame() && frame.url().startsWith(DEMO + '?'),
      timeout: 0
    }),
    page.locator('#login-btn').click({ noWaitAfter: true, timeout: 15000 })
  ]);
  const auth = new URL(request.url()).searchParams;
  const state = auth.get('state');
  if (!request.isNavigationRequest() || auth.get('redirect_uri') !== DEMO) return false;
  const params = new URL(frame.url()).searchParams;
  if (!state || params.get('state') !== state || params.has('error') || !params.get('code')) {
    return false;
  }

  // 官方演示页的成功和错误信息共用一个容器，不能仅根据容器可见判断。
  const success = page.locator('#user-details > .user-info-item');
  const failure = page.locator('#user-details > .error-message');
  await success.or(failure).first().waitFor({ state: 'visible', timeout: 30000 });
  const result = new URL(page.url());
  return result.origin + result.pathname === DEMO && userInfoOk
    && await success.first().isVisible() && !await failure.isVisible();
}

async function authenticate(launch = openBrowser, timeoutMs = 180000) {
  let browser;
  let timer;
  let cancel;
  try {
    browser = await launch();
    const page = await browser.newPage({ viewport: null });
    const cancelled = new Promise(resolve => {
      cancel = () => resolve(false);
      timer = setTimeout(cancel, timeoutMs);
      process.once('SIGINT', cancel);
      page.once('close', cancel);
      page.once('crash', cancel);
    });
    return await Promise.race([login(page), cancelled]);
  } catch {
    // 浏览器异常可能包含回调 URL，不向控制台写入错误详情。
    return false;
  } finally {
    clearTimeout(timer);
    if (cancel) process.off('SIGINT', cancel);
    if (browser) await browser.close().catch(() => {});
  }
}

if (require.main === module) {
  authenticate().then(result => console.log(result));
}

module.exports = { authenticate };

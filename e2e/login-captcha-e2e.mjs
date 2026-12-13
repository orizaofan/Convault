// Exercise the real login UI without sending credentials or locking out an account.
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { mockApi } from './conversation-fixture.mjs';

const base = process.env.BASE_URL || 'http://127.0.0.1:5173';
const png = process.env.CAPTCHA_PNG || 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
for (const [engine, width] of [[webkit, 402], [chromium, 1280], [webkit, 320]]) {
  const browser = await engine.launch();
  try {
    const page = await browser.newPage({viewport:{width, height:width === 320 ? 568 : 874},
      locale:'zh-CN', colorScheme:width === 320 ? 'dark' : 'light', serviceWorkers:'block'});
    page.setDefaultTimeout(5000);
    const requests = [];
    await mockApi(page);
    await page.route('**/api/auth/me', route => route.fulfill({status:401, json:{detail:'Authentication required'}}));
    await page.route('**/api/auth/login*', async route => {
      requests.push(route.request().postDataJSON());
      if (requests.length === 1) return route.fulfill({status:401, json:{detail:'密码错误'}});
      if (requests.length === 2) return route.fulfill({status:401, json:{detail:'密码错误',captcha:{id:'a',png}}});
      if (requests.length === 3) return route.fulfill({status:429, headers:{'Retry-After':'2'},json:{detail:'稍后重试'}});
      if (requests.length === 4) return route.fulfill({status:401, json:{detail:'密码错误',captcha:{id:'c',png}}});
      return route.fulfill({json:{user_id:1, username:'mobile-reader', role:'admin'}});
    });
    await page.route('**/api/auth/login/captcha', route => {
      assert.deepEqual(route.request().postDataJSON(), {username:'demo'});
      return route.fulfill({json:{captcha:{id:'b',png}}});
    });
    await page.goto(base);
    const submit = page.locator('.login-card .btn.primary');
    const code = page.locator('.login-captcha input');
    await page.getByLabel('用户名').fill('demo');
    await page.getByLabel('密码').fill('fake-password');
    await submit.click();
    await page.getByRole('alert').waitFor();
    assert.equal(await code.count(), 0);
    await submit.click();
    await code.waitFor();
    assert.ok(await submit.isDisabled());
    await code.fill('12345');
    await page.getByRole('button',{name:'更换验证码'}).click();
    await page.waitForFunction(() => document.querySelector('.login-captcha input')?.value === '');
    assert.equal(await page.getByLabel('密码').inputValue(), 'fake-password');
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth &&
      document.querySelector('.login-card').scrollWidth <= document.querySelector('.login-card').clientWidth));
    if (process.env.SHOTS_DIR) await page.screenshot({path:process.env.SHOTS_DIR + '/login-' + width + '.png'});
    await code.fill('01234');
    await submit.evaluate(b => { b.click(); b.click(); });
    await page.getByRole('button',{name:/秒后可重试/,disabled:true}).waitFor();
    assert.equal(requests.length, 3);
    assert.equal(requests[2].captcha_answer, '01234');
    assert.equal(requests[2].captcha_id, 'b');
    await page.getByRole('button',{name:'登录',exact:true,disabled:false}).waitFor();
    await page.getByLabel('用户名').fill('other');
    await code.waitFor({state:'detached'});
    await submit.click();
    await code.waitFor();
    assert.equal(requests[3].captcha_id, undefined);
    await code.fill('02345');
    await page.unroute('**/api/auth/me');
    await submit.click();
    await page.locator('.list-tabs').waitFor();
    await page.getByText(/QuarterlyPlanning/).first().waitFor();
    assert.equal(requests[4].captcha_id, 'c');
    console.log(engine.name(), width, 'login, refresh, duplicate prevention and retry passed');
  } finally {
    await browser.close();
  }
}

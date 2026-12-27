// Settings › Account › 登录设备: what it lists, ending one device, ending all others, and a failed request.
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { mockApi } from './conversation-fixture.mjs';

const base = process.env.BASE_URL ?? 'http://127.0.0.1:5173';
const ago = hours => new Date(Date.now() - hours * 3600e3).toISOString();
const device = (id, browser, system, kind, seen, more = {}) =>
  ({ id, current: false, browser, system, kind, last_seen_at: ago(seen), created_at: ago(seen + 200), ...more });

for (const [engine, width, scheme] of [[chromium, 1280, 'light'], [webkit, 390, 'dark']]) {
  const browser = await engine.launch();
  try {
    const phone = width < 500;
    const page = await browser.newPage({ viewport: { width, height: 860 }, isMobile: phone, hasTouch: phone,
      colorScheme: scheme, locale: 'zh-CN', serviceWorkers: 'block' });
    page.setDefaultTimeout(6000);
    const shot = async name => {
      if (process.env.SHOTS_DIR) await section.screenshot({ path: `${process.env.SHOTS_DIR}/sessions-${width}-${name}.png` });
    };
    let items = [
      device('a', 'Chrome', 'macOS', 'computer', 0, { current: true }),
      device('b', 'Safari', 'iPhone', 'phone', 3),
      device('c', 'Edge', 'Windows', 'computer', 50),
      device('d', null, null, 'unknown', 24 * 20),
      device('e', 'Chrome', 'Android', 'phone', 24 * 21),
      device('f', 'Firefox', 'Linux', 'computer', 24 * 25),
    ];
    let fail = false;
    const calls = [];
    await mockApi(page);
    await page.route('**/api/auth/sessions', r => r.fulfill({ json: { items } }));
    await page.route('**/api/auth/sessions/*', r => {
      const name = r.request().url().split('/').pop();
      calls.push(r.request().method() + ' ' + name);
      if (fail) return r.fulfill({ status: 503, json: { detail: 'Unavailable' } });
      const before = items.length;
      items = name === 'end-others' ? items.filter(i => i.current) : items.filter(i => i.id !== name);
      return r.fulfill({ json: name === 'end-others' ? { ended: before - items.length } : { ok: true } });
    });
    await page.goto(base + '/#/settings/account');
    const section = page.getByRole('region', { name: '登录设备' });
    const rows = section.getByRole('listitem');
    const button = name => section.getByRole('button', { name, exact: true });
    const settle = async count => {
      for (let i = 0; i < 100 && await rows.count() !== count; i++) await page.waitForTimeout(30);
      assert.equal(await rows.count(), count);
    };

    await rows.first().waitFor();
    assert.equal(await rows.count(), 5);
    assert.match(await rows.first().innerText(), /Chrome · macOS\s*本机\s*正在使用/);
    assert.equal(await rows.first().getByRole('button').count(), 0, 'this device signs out from the account menu');
    assert.match(await rows.nth(1).innerText(), /Safari · iPhone\s*3\s*小时前使用/);
    assert.match(await rows.nth(3).innerText(), /未知设备/);
    await shot('list');
    await button('再显示 1 台').click();
    assert.equal(await rows.count(), 6);

    // One device: one click, the row leaves and the keyboard stays in the list.
    await button('退出 Safari · iPhone').focus();
    await page.keyboard.press('Enter');
    await settle(5);
    assert.equal(await section.getByRole('status').innerText(), '已退出 Safari · iPhone');
    assert.equal(await page.evaluate(() => document.activeElement.getAttribute('aria-label')), '退出 Edge · Windows');

    // A failure keeps the row and says why.
    fail = true;
    await button('退出 Edge · Windows').click();
    await page.getByText('Unavailable').first().waitFor();
    assert.equal(await rows.count(), 5);
    await button('退出 Edge · Windows').click({ trial: true }); // waits until it can be pressed again
    fail = false;

    // All others: asked once, in place. Escape goes back without a request.
    const before = calls.length;
    await button('退出其他所有设备').click();
    await section.getByText('其他 4 台设备需要重新登录。').waitFor();
    await shot('confirm');
    await page.keyboard.press('Escape');
    await button('退出其他所有设备').waitFor();
    assert.equal(calls.length, before);
    await page.waitForFunction(() => document.activeElement.textContent === '退出其他所有设备');
    await button('退出其他所有设备').click();
    await button('全部退出').click();
    await settle(1);
    assert.equal(calls.at(-1), 'POST end-others');
    assert.equal(await button('退出其他所有设备').count(), 0);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await shot('done');
    console.log('PASS', engine.name(), width, 'signed-in devices');
  } finally { await browser.close(); }
}

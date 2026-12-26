// BASE_URL=http://127.0.0.1:5173 node e2e/token-list-recovery-e2e.mjs
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { conversation, list, mockApi } from './conversation-fixture.mjs';

const base = process.env.BASE_URL ?? 'http://127.0.0.1:5173';
const token = {
  id: 'tok_scope_review', name: '复核助手', prefix: 'review', active: true, created_at: conversation.created_at,
  permissions: ['read', 'export'], conversations: [conversation],
};
const failure = { status: 503, json: { detail: 'fixture temporarily unavailable' } };
for (const engine of [chromium, webkit]) {
  const browser = await engine.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale: 'zh-CN', serviceWorkers: 'block' });
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await mockApi(page);
    // Hold a known request without relying on timing. Each route gets the response selected when it arrived.
    let response;
    const hold = () => {
      let release;
      response = new Promise(resolve => { release = resolve; });
      return release;
    };
    await page.route('**/api/tokens', async route => route.fulfill(await response));
    const showFailure = hold();
    await page.goto(base + '/#/settings/tokens', { waitUntil: 'domcontentloaded' });
    const region = page.getByRole('region', { name: '有效的令牌' });
    const alert = region.getByRole('alert');
    const empty = region.getByText('还没有有效的令牌。');
    await region.getByRole('status').waitFor();
    assert.equal(await region.getByRole('heading').count(), 0);
    showFailure(failure);
    await alert.getByText(/无法读取令牌.*fixture temporarily unavailable/).waitFor();
    assert.equal(await empty.count(), 0);

    response = { json: list([token]) };
    await alert.getByRole('button', { name: '重试' }).click();
    const row = region.locator('[data-token-id="' + token.id + '"]');
    await row.getByText(token.name, { exact: true }).waitFor();
    assert.equal(await alert.count(), 0);
    await row.locator('.token-row').click();
    await row.getByRole('button', { name: '修改有效期' }).click();
    await page.route('**/api/tokens/' + token.id + '/expiry', route => {
      assert.equal(route.request().method(), 'PUT');
      return route.fulfill({ json: {} });
    });
    response = failure;
    await row.getByRole('button', { name: '保存有效期' }).click();
    await alert.getByText(/显示上次的结果.*fixture temporarily unavailable/).waitFor();
    assert.ok(await row.getByText(token.name, { exact: true }).isVisible());

    const lateFailure = hold();
    const retried = page.waitForRequest('**/api/tokens');
    await alert.getByRole('button', { name: '重试' }).click();
    await retried;
    await region.getByRole('status').waitFor();
    assert.ok(await row.getByText(token.name, { exact: true }).isVisible());
    await page.locator('.cv-settings-title').click();
    await page.locator('.settings-tabs a[href="#/settings/account"]').click();
    await page.getByRole('region', { name: '我的工作区' }).waitFor();
    // Re-enter and finish the new read first, then fail the abandoned request.
    response = { json: list([]) };
    await page.locator('.cv-settings-title').click();
    await page.locator('.settings-tabs a[href="#/settings/tokens"]').click();
    await empty.waitFor();
    const abandoned = page.waitForResponse(r => r.url().endsWith('/api/tokens') && r.status() === 503);
    lateFailure(failure);
    await (await abandoned).finished();
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await alert.count(), 0);
    assert.ok(await empty.isVisible());
    assert.deepEqual(errors, []);
    console.log('PASS', engine.name(), 'initial read, retry, stale list after refresh, departure and re-entry');
  } finally {
    await browser.close();
  }
}

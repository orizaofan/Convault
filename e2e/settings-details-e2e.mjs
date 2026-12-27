// BASE_URL=http://127.0.0.1:5173 node e2e/settings-details-e2e.mjs
// A token's details: each fact has its own action, history stays folded, and a saved value is pointed out.
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { conversation, list, mockApi } from './conversation-fixture.mjs';

const base = process.env.BASE_URL ?? 'http://127.0.0.1:5173';
const at = '2026-11-20T12:00:00Z';
const token = (id, extra) => ({
  id, name: id, prefix: 'cv_', recorder: false, all_conversations: false, legacy: false, all_but_private: true,
  permissions: ['read', 'append_messages', 'upload_attachments', 'execute_work'], scope_updated_at: null,
  conversations: [conversation], created_at: at, last_used_at: null, revoked_at: null, active: true,
  expires_at: '2027-12-01T12:00:00Z', ...extra,
});

for (const engine of [chromium, webkit]) {
  const browser = await engine.launch();
  try {
    for (const [width, locale, reducedMotion] of [[1280, 'zh-CN', 'no-preference'], [390, 'zh-CN', 'reduce'], [320, 'en-US', 'no-preference']]) {
      const zh = locale === 'zh-CN';
      const page = await browser.newPage({ viewport: { width, height: 844 }, locale, reducedMotion, serviceWorkers: 'block' });
      page.setDefaultTimeout(5000);
      const errors = [];
      page.on('pageerror', e => errors.push(e.message));
      await mockApi(page, { '/api/tokens': list([
        token('connected', { last_mcp_success_at: at, last_used_at: at, last_check_in_at: at }), token('waiting'),
        token('revoked', { active: false, revoked_at: at }),
      ]) });
      await page.route('**/api/tokens/connected/expiry', r => r.fulfill({ json: {} }));
      await page.goto(base + '/#/settings/tokens');
      const row = id => page.locator(`[data-token-id="${id}"]`);
      const button = (id, name) => row(id).getByRole('button', { name, exact: true });

      await row('connected').locator('.token-row').click();
      assert.equal(await row('connected').locator('.bot-check').evaluate(el => el.open), false, 'a connected agent needs no checklist');
      const log = row('connected').locator('.token-log');
      assert.equal(await log.evaluate(el => el.open), false, 'history is folded');
      await log.locator('summary').click();
      await log.getByText(zh ? '没有领取任务的记录' : 'No task claims recorded', { exact: true }).waitFor();
      const change = button('connected', zh ? '修改有效期' : 'Change expiry');
      assert.ok(await change.evaluate(el => el.closest('dd').previousElementSibling.textContent).then(t => /到期|Expires/i.test(t)),
        'the action sits with the fact it changes');
      assert.ok(await page.locator('.settings-content').evaluate(el => el.scrollWidth <= el.clientWidth + 1), 'details fit');

      await change.click();
      await button('connected', zh ? '保存有效期' : 'Save expiry').click();
      const saved = row('connected').locator('.fact-saved');
      await saved.waitFor();
      const confirmation = page.locator('.notice-toast.info');
      await confirmation.waitFor();
      assert.equal(await row('connected').locator('.fact-saved').count(), 1, 'only the saved value is tinted');
      assert.equal(await saved.evaluate(el => getComputedStyle(el).animationName), reducedMotion === 'reduce' ? 'none' : 'fact-saved');

      await row('connected').locator('.token-row').click();
      await row('connected').locator('.token-row').click();
      assert.equal(await saved.count(), 0, 'reopening a token does not replay a previous save');
      await row('waiting').locator('.token-row').click();
      assert.equal(await row('waiting').locator('.bot-check').evaluate(el => el.open), true, 'the checklist shows what is missing');
      await page.locator('.token-inactive > summary').click();
      await row('revoked').locator('.token-row').click();
      assert.equal(await row('revoked').locator('.bot-check, .token-actions').count(), 0, 'a revoked token offers nothing to do');
      await page.evaluate(() => { location.hash = '#/settings/appearance'; });
      await page.locator('[data-settings-tab="appearance"]').waitFor();
      assert.equal(await confirmation.count(), 0, 'the saved expiry notice stays on the token page');

      // A late save must not post a second toast on the next page.
      await page.evaluate(() => { location.hash = '#/settings/tokens'; });
      await row('connected').locator('.token-row').click();
      await change.click();
      let release, started;
      const gate = new Promise(resolve => { release = resolve; });
      const saving = new Promise(resolve => { started = resolve; });
      await page.route('**/api/tokens/connected/expiry', async route => {
        started();
        await gate;
        await route.fulfill({ json: {} });
      });
      await button('connected', zh ? '保存有效期' : 'Save expiry').click();
      await saving;
      await page.evaluate(() => { location.hash = '#/settings/appearance'; });
      await page.locator('[data-settings-tab="appearance"]').waitFor();
      const savedResponse = page.waitForResponse('**/api/tokens/connected/expiry');
      release();
      await savedResponse;
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.equal(await confirmation.count(), 0, 'a late response cannot show a stale confirmation');
      assert.deepEqual(errors, []);
      await page.close();
      console.log('PASS', engine.name(), width, locale);
    }
  } finally {
    await browser.close();
  }
}

// BASE_URL=http://127.0.0.1:5173 node e2e/settings-read-e2e.mjs
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { list, mockApi } from './conversation-fixture.mjs';

const base = process.env.BASE_URL ?? 'http://127.0.0.1:5173';
const provider = { provider: 'local', label: 'Review storage', configured: true };
const copy = { id: 'stg_local_sample', provider: 'local', state: 'active', size_bytes: 34, expires_at: '2026-12-11T00:00:00Z' };
const responses = {
  '/api/staging/providers': list([provider]), '/api/staging': list([copy]),
  '/api/im/adapters': { items: [{ provider: 'mock', label: 'Review adapter', implementation_status: 'working' }], outbound_messaging_enabled: false },
  '/api/im/connections': list([{ id: 'fixture', display_name: 'Review connection', provider: 'mock', secret_env: {} }]),
  '/api/im/events': list([{ id: 'evt1', dedupe_key: 'review-event', received_at: '2026-11-02T12:00:00Z', status: 'received', provider: 'mock' }]),
  '/api/ops/status': { jobs: { queued_or_running: 0, recent_failed: [] }, im: { failed_events: 0 }, workers: [{ worker_id: 'review-worker', healthy: true }], staging: { deletion_problems: [] } },
  '/api/account/usage': { username: 'review-owner', role: 'admin', conversation_count: 2, quota_bytes: 1024, storage: { attachment_bytes: 128, attachment_count: 1 } },
};

for (const engine of [chromium, webkit]) {
  const browser = await engine.launch();
  try {
    for (const zh of [true, false]) {
      const page = await browser.newPage({ viewport: { width: zh ? 320 : 768, height: 765 }, locale: zh ? 'zh-CN' : 'en-US', serviceWorkers: 'block' });
      page.setDefaultTimeout(5000);
      const errors = [];
      page.on('pageerror', e => errors.push(e.message));
      await mockApi(page, responses);
      const fail = new Set(Object.keys(responses));
      fail.delete('/api/staging');
      for (const [path, data] of Object.entries(responses)) {
        await page.route('**' + path, route => route.fulfill(fail.has(path)
          ? { status: 503, json: { detail: 'fixture failure ' + path } }
          : { json: data }));
      }
      const open = async tab => {
        if (page.viewportSize().width <= 760) await page.locator('.cv-settings-title').click();
        await page.locator('.settings-tabs a[href="#/settings/' + tab + '"]').click();
      };
      const issue = path => page.getByRole('alert').filter({ hasText: 'fixture failure ' + path });
      const recover = async path => {
        await issue(path).waitFor();
        fail.delete(path);
        await issue(path).getByRole('button', { name: zh ? '重试' : 'Retry' }).click();
        await issue(path).waitFor({ state: 'detached' });
      };
      await page.goto(base + '/#/settings/staging');
      const remove = page.getByRole('button', { name: zh ? '删除副本' : 'Delete copy' });
      await remove.waitFor();
      await recover('/api/staging/providers');
      await page.locator('.stage-destination').getByText(zh ? '服务器本地目录' : 'Local server storage').waitFor();
      // Keep the previous copies until the refresh succeeds.
      await page.route('**/api/staging/' + copy.id, route => {
        assert.equal(route.request().method(), 'DELETE');
        return route.fulfill({ json: {} });
      });
      fail.add('/api/staging');
      await remove.click();
      await page.getByRole('alertdialog').getByRole('button', { name: zh ? '删除副本' : 'Delete copy' }).click();
      await issue('/api/staging').getByText(zh ? /显示上次的结果/ : /Showing previous results/).waitFor();
      assert.ok(await remove.isVisible());
      await recover('/api/staging');

      await open('im');
      await recover('/api/im/adapters');
      await page.getByRole('cell', { name: 'Review adapter' }).waitFor();
      assert.equal(await page.getByText(zh ? '尚无连接。' : 'No connections yet.').count(), 0);
      await recover('/api/im/connections');
      await page.getByRole('cell', { name: 'Review connection' }).waitFor();
      await recover('/api/im/events');
      await page.getByRole('cell', { name: 'review-event' }).waitFor();

      await open('status');
      await recover('/api/ops/status');
      await page.getByText(/review-worker/).waitFor();
      await open('account');
      const current = page.locator('input[autocomplete="current-password"]');
      const next = page.locator('input[autocomplete="new-password"]');
      await current.fill('local-fixture');
      await next.fill('replacement-fixture');
      await page.route('**/api/auth/password', () => assert.fail('Retry must not submit the password form'));
      await recover('/api/account/usage');
      await page.getByText('review-owner').waitFor();
      assert.equal(await next.inputValue(), 'replacement-fixture');
      assert.deepEqual(errors, []);
      await page.close();
      console.log('PASS', engine.name(), zh ? 'zh 320' : 'en 768', 'independent reads, retry, retained data and password form');
    }
  } finally {
    await browser.close();
  }
}

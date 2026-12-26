// BASE_URL=http://127.0.0.1:5173 node e2e/settings-layout-e2e.mjs
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { mockApi } from './conversation-fixture.mjs';

const base = process.env.BASE_URL ?? 'http://127.0.0.1:5173';
const stagedCopy = {
  id: 'stg_review_copy_example', object_name: 'long-'.repeat(20) + '.zip', provider: 'oss', state: 'active', size_bytes: 2048,
  expires_at: '2026-12-02T03:20:00Z', delete_attempts: 0,
};

for (const engine of [chromium, webkit]) {
  const browser = await engine.launch();
  try {
    for (const [width, locale] of [[320, 'en-US'], [768, 'zh-CN'], [820, 'en-US']]) {
      const context = await browser.newContext({ viewport: { width: 1440, height: 1024 }, locale, serviceWorkers: 'block' });
      try {
        const page = await context.newPage();
        await mockApi(page, {
          '/api/im/adapters': { items: [], outbound_messaging_enabled: false },
          '/api/im/connections': { items: [] }, '/api/im/events': { items: [] },
          '/api/staging': { items: [stagedCopy] }, '/api/staging/providers': { items: [
            { provider: 's3', label: 'S3', enabled: true, error: 'Missing ' + 'CONFIG_KEY_'.repeat(12) },
            { provider: 'local', label: '本地临时目录 (local staging directory)', configured: true,
              capabilities: { download_methods: ['proxy'] }, live_verification: 'verified (automated tests)' },
            { provider: 'gdrive', label: 'Google Drive', configured: true },
            { provider: 'oss', label: 'Aliyun OSS', configured: false },
          ] },
          '/api/ops/status': { jobs: { queued_or_running: 0, recent_failed: [] }, im: { failed_events: 0 }, workers: [{ worker_id: 'worker-1', healthy: false, last_seen_at: '2026-01-01T00:00:00Z' }], staging: { deletion_problems: [] } },
        });
        await page.goto(base + '/#/settings/status');
        const active = page.locator('.settings-tabs a[aria-current="page"]');
        await active.waitFor();
        assert.equal(await active.evaluate(link => getComputedStyle(link.parentElement).flexDirection), 'column');
        await page.setViewportSize({ width, height: 1024 });
        if (width <= 760) {
          await page.locator('.cv-settings-title').waitFor();
          assert.equal(await active.isVisible(), false);
        } else await page.waitForFunction(() => {
          const link = document.querySelector('.settings-tabs a.active');
          const nav = link.parentElement;
          const linkRect = link.getBoundingClientRect();
          const navRect = nav.getBoundingClientRect();
          return nav.scrollLeft > 0 && linkRect.left >= navRect.left - 1 && linkRect.right <= navRect.right + 1;
        });
        const heartbeat = page.locator('.heartbeat-strip');
        await heartbeat.locator('.down').click();
        assert.equal(await heartbeat.locator('.unknown').count(), 23);
        assert.ok(await page.locator('.heartbeat-detail').isVisible());
        await page.keyboard.press('ArrowLeft');
        assert.ok(await heartbeat.locator('.unknown:focus').isVisible());
        if (width <= 760) {
          await page.locator('.cv-settings-title').click();
          await active.waitFor();
          assert.equal(await active.evaluate(link => getComputedStyle(link.parentElement).flexDirection), 'column');
        }
        await active.focus();
        await page.keyboard.press(engine === webkit ? 'Alt+Shift+Tab' : 'Shift+Tab');
        assert.equal(await page.locator(':focus').getAttribute('href'), '#/settings/im');
        await page.keyboard.press('Enter');
        await page.waitForURL('**/#/settings/im');

        await page.goto(base + '/#/settings/staging');
        await page.route('**/api/staging/providers/local/test', route =>
          route.fulfill({ json: { ok: false, detail: 'folder ' + 'X'.repeat(96) } }));
        const providers = page.locator('.stage-destination');
        await providers.getByRole('button').click();
        await providers.getByText(/folder XXX/).waitFor();
        assert.equal(await providers.count(), 2, 'local and misconfigured S3 only');
        assert.doesNotMatch((await providers.allTextContents()).join(' '), /Google Drive|OSS|proxy|automated tests/);
        await providers.getByText(/CONFIG_KEY/).waitFor();
        assert.ok(await providers.locator('.settings-row-text, .pill').evaluateAll(cells =>
          cells.every(el => el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1)),
          'configuration errors and test results must fit their rows');
        const action = page.getByRole('button', { name: locale === 'zh-CN' ? '删除副本' : 'Delete copy' });
        await action.scrollIntoViewIfNeeded();
        const geometry = await action.evaluate(button => {
          const range = document.createRange();
          range.selectNodeContents(button);
          const body = document.querySelector('.settings-content');
          const row = button.closest('.settings-row');
          return {
            lines: new Set([...range.getClientRects()].map(rect => Math.round(rect.top))).size,
            widthBesideContent: body.parentElement.clientWidth - body.clientWidth,
            contentOverflow: body.scrollWidth - body.clientWidth,
            rowOverflow: row.scrollWidth - row.clientWidth,
          };
        });
        assert.equal(geometry.lines, 1, JSON.stringify(geometry));
        assert.ok(geometry.contentOverflow <= 1, JSON.stringify(geometry));
        assert.ok(geometry.rowOverflow <= 1, 'all copy actions fit without horizontal scrolling');
        assert.ok(geometry.widthBesideContent <= 1, JSON.stringify(geometry));
        console.log('PASS', engine.name(), width, locale);
      } finally {
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }
}

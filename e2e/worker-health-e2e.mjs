import assert from 'node:assert/strict';
import { chromium, webkit, devices } from 'playwright';
import { mockApi } from './conversation-fixture.mjs';

const base = process.env.BASE_URL ?? 'http://127.0.0.1:5262';
for (const engine of [webkit, chromium]) {
  const browser = await engine.launch();
  try {
    for (const width of [402, 1200]) {
      const page = await browser.newPage({
        ...(width === 402 ? devices['iPhone 17 Pro'] : {}),
        viewport: { width, height: 845 }, locale: 'zh-CN', serviceWorkers: 'block',
      });
      page.setDefaultTimeout(15000);
      await page.clock.install({ time: new Date('2026-12-03T08:00:05Z') });
      const worker = { worker_id: 'worker_fixture:1', healthy: false, last_seen_at: '2026-12-03T07:50:00Z', info: { role: 'worker' } };
      await mockApi(page, { '/api/ops/status': {
        workers: [worker], jobs: { queued_or_running: 0, recent_failed: [] },
        im: { failed_events: 0 }, staging: { deletion_problems: [] },
      } });
      await page.goto(base + '/#/settings/status');
      const strip = page.locator('.heartbeat-strip');
      await strip.locator('.down').waitFor();
      worker.healthy = true;
      worker.last_seen_at = '2026-12-03T08:00:30Z';
      const refreshed = page.waitForResponse(r => r.url().endsWith('/api/ops/status'));
      await page.clock.runFor(30000);
      await refreshed;
      assert.equal(await strip.locator('.down').count(), 1, 'recovery keeps the degraded minute');
      await page.clock.runFor(30000);
      await strip.locator('.ok').waitFor();
      assert.equal(await strip.locator('.down').count(), 1);
      await page.reload();
      await strip.locator('.ok').waitFor();
      assert.equal(await strip.locator('.down').count(), 1, 'reload preserves the degraded sample');
      await page.goto(base + '/#/settings/tokens');
      await page.locator('.settings-page-head').waitFor();
      await page.goto(base + '/#/settings/status');
      await strip.locator('.ok').waitFor();
      assert.equal(await strip.locator('.down').count(), 1, 'return preserves samples');
      assert.equal(await page.locator('.heartbeat-id .pill, .heartbeat-seen').count(), 0);
      await page.route('**/api/ops/status', route => route.fulfill({ status: 503, json: { detail: 'Temporarily unavailable' } }));
      await page.clock.runFor(180000);
      await page.getByRole('alert').waitFor();
      assert.equal(await strip.locator('button').last().getAttribute('class'), 'unknown', 'failed reads leave current minutes unsampled');
      assert.equal(await strip.locator('.ok').count(), 1);
      await strip.locator('.down').click();
      assert.match(await page.locator('.heartbeat-detail').innerText(), /无响应/);
      await page.keyboard.press('ArrowRight');
      assert.match(await page.locator('.heartbeat-detail').innerText(), /正常/);
      await page.route('**/api/ops/status', route => route.fulfill({ json: {
        workers: [worker], jobs: { queued_or_running: 0, recent_failed: [] },
        im: { failed_events: 0 }, staging: { deletion_problems: [] },
      } }));
      await page.clock.runFor(25 * 60000);
      assert.equal(await strip.locator('button').count(), 24);
      assert.equal(await strip.locator('.down').count(), 0, 'expired samples leave the window');
      await page.reload();
      await strip.locator('.ok').first().waitFor();
      assert.equal(await strip.locator('.down').count(), 0);
      console.log('PASS', engine.name(), width, 'outage retention, reload, navigation, failed reads, keyboard and expiry');
      await page.close();
    }
  } finally {
    await browser.close();
  }
}

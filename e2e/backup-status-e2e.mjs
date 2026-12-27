// The backup reminder: a quiet sidebar line for administrators, and the card in Settings › System status.
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { mockApi } from './conversation-fixture.mjs';

const base = process.env.BASE_URL ?? 'http://127.0.0.1:5173';
const status = { jobs: { queued_or_running: 0, recent_failed: [] }, im: { failed_events: 0 },
  workers: [{ worker_id: 'worker-1', healthy: true }], staging: { deletion_problems: [] } };

for (const [engine, width, scheme] of [[chromium, 1280, 'light'], [webkit, 390, 'dark']]) {
  const browser = await engine.launch();
  try {
    const phone = width < 500;
    const page = await browser.newPage({ viewport: { width, height: 860 }, isMobile: phone, hasTouch: phone,
      colorScheme: scheme, locale: 'zh-CN', serviceWorkers: 'block' });
    page.setDefaultTimeout(6000);
    const shot = async (name, target = page) => {
      if (process.env.SHOTS_DIR) await target.screenshot({ path: `${process.env.SHOTS_DIR}/backup-${width}-${name}.png` });
    };
    let backup = { last_at: new Date(Date.now() - 22 * 86400e3).toISOString(), bytes: 1.4 * 1024 ** 3, reminder_days: 7, overdue: true };
    let fail = false;
    await mockApi(page);
    await page.route('**/api/ops/status', r => r.fulfill({ json: { ...status, backup } }));
    await page.route('**/api/ops/backup', r => {
      if (r.request().method() === 'PUT') {
        if (fail) return r.fulfill({ status: 503, json: { detail: 'Unavailable' } });
        const { reminder_days } = r.request().postDataJSON();
        backup = { ...backup, reminder_days, overdue: reminder_days > 0 && reminder_days < 22 };
      }
      return r.fulfill({ json: backup });
    });

    await page.goto(base + '/#/');
    if (phone) {
      await page.locator('.mobile-avatar-dot').waitFor();
      await page.getByRole('button', { name: '账户：mobile-reader' }).click();
      await page.getByRole('menuitem', { name: /^上次备份：\s*3\s*周前$/ }).click();
    } else {
      const line = page.locator('.sidebar-foot').getByRole('link', { name: /上次备份：\s*3\s*周前/ });
      await line.waitFor();
      await shot('sidebar', page.locator('.sidebar-foot'));
      await line.click();
    }
    await page.waitForURL('**/#/settings/status');
    const card = page.getByRole('region', { name: '备份', exact: true });
    await card.getByText('该备份了').waitFor();
    assert.match(await card.innerText(), /1\.4 GB/);

    // The steps open in place; closed, their buttons are out of reach.
    const how = card.getByRole('button', { name: '如何备份' });
    assert.equal(await card.getByRole('button').count(), 1);
    await how.click();
    await card.getByRole('button', { name: '复制：在服务器的安装目录运行' }).waitFor();
    assert.equal(await how.getAttribute('aria-expanded'), 'true');
    await page.waitForTimeout(260);
    await shot('open', card);
    await how.click();
    await card.getByText('scripts/backup.sh', { exact: true }).waitFor({ state: 'hidden' });

    // A failed change goes back to the stored value; a saved one also clears the sidebar line.
    const remind = card.getByRole('combobox');
    const selected = value => remind.and(page.locator(`:has(option[value="${value}"]:checked)`)).waitFor();
    fail = true;
    await remind.selectOption('30');
    await page.getByText('Unavailable').first().waitFor();
    await selected('7');
    fail = false;
    await remind.selectOption('0');
    await card.getByText('该备份了').waitFor({ state: 'detached' });
    if (!phone) await page.locator('.sidebar-foot').getByText('上次备份').waitFor({ state: 'detached' });
    await selected('0');
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));

    backup = { last_at: null, bytes: null, reminder_days: 7, overdue: false };
    await page.reload();
    await card.getByText('还没有备份过').waitFor();
    assert.equal(await card.getByText('该备份了').count(), 0);
    await shot('never', card);
    console.log('PASS', engine.name(), width, 'backup reminder');
  } finally { await browser.close(); }
}

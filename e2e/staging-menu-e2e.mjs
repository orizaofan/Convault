// BASE_URL=http://127.0.0.1:5173 node e2e/staging-menu-e2e.mjs
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { conversation, list, mockApi, prefix } from './conversation-fixture.mjs';

const base = process.env.BASE_URL ?? 'http://127.0.0.1:5173';
const local = { provider: 'local', configured: true, enabled: true, capabilities: { download_methods: ['proxy'] },
  label: '本地临时目录 (local staging directory)', live_verification: 'verified (automated tests)' };
const s3 = { provider: 's3', configured: false, enabled: false, label: 'S3' };
const legacy = [{ provider: 'oss', label: '阿里云 OSS' }, { provider: 'gdrive', label: 'Google Drive' }];
const ready = {
  export_id: 'exp_staging', status: 'ready', created_at: conversation.updated_at, expires_at: '2030-12-10T12:00:00Z',
  snapshot: { boundary: { max_seq_inclusive: 1 } }, counts: { messages: 1, attachments: 1 }, total_attachment_bytes: 128,
  archive: { size_bytes: 256, sha256: '0'.repeat(64) },
};

for (const [engine, width] of [[chromium, 1360], [webkit, 402]]) {
  const browser = await engine.launch();
  try {
    const page = await browser.newPage({ viewport: { width, height: 874 }, locale: 'zh-CN', reducedMotion: 'reduce', serviceWorkers: 'block' });
    page.setDefaultTimeout(6000);
    await mockApi(page, {
      '/api/staging/providers': list([local, ...legacy, s3]), '/api/staging': list([]),
      [prefix + '/exports']: list([ready]), [prefix + '/ingest-streams']: list([]),
      [prefix + '/invitations']: list([]), [prefix + '/share-links']: list([]),
    });
    await page.goto(base + '/#/settings/staging');
    const menu = page.locator('.staging-page');
    await menu.getByText('暂无暂存副本').waitFor();
    await menu.getByText('通过服务器下载').waitFor();
    assert.equal(await menu.locator('.stage-destination').count(), 1);
    assert.doesNotMatch(await menu.innerText(), /Google Drive|OSS|proxy|automated tests|S3|访问测试通过/);
    if (process.env.SHOT_DIR) await page.screenshot({ path: process.env.SHOT_DIR + '/staging-' + width + '.png' });
    let tests = 0;
    await page.route('**/api/staging/providers/local/test', route => {
      tests++;
      return route.fulfill({ json: { ok: true, detail: 'read/write/delete OK in default/' } });
    });
    await menu.getByRole('button', { name: '测试访问' }).click();
    await menu.getByText('访问测试通过').waitFor();
    assert.equal(tests, 1);

    // Even legacy servers reporting configured adapters must not reintroduce them in the picker.
    await page.route('**/api/staging/providers', route => route.fulfill({
      json: list([local, ...legacy, s3].map(p => ({ ...p, enabled: true, configured: true }))),
    }));
    await page.goto(base + '/#/c/' + conversation.id);
    if (width <= 760) await page.getByRole('button', { name: '会话操作', exact: true }).click();
    await page.getByRole(width <= 760 ? 'menuitem' : 'button', { name: '导出 / 智能体', exact: true }).click();
    await page.getByRole('button', { name: '暂存副本' }).click();
    const box = page.locator('.stage-box');
    const picker = box.getByRole('combobox');
    await picker.waitFor();
    assert.deepEqual(await picker.locator('option').allTextContents(), ['服务器本地目录', 'S3 兼容存储']);
    const confirm = box.getByRole('checkbox');
    await confirm.check();
    await picker.selectOption('s3');
    assert.equal(await confirm.isChecked(), false);
    assert.equal(await box.getByRole('button', { name: '开始暂存' }).isDisabled(), true);
    await page.unroute('**/api/staging/providers');
    await page.locator('.export-card').getByRole('button', { name: '收起', exact: true }).click();
    await page.getByRole('button', { name: '暂存副本' }).click();
    await box.getByText('服务器本地目录', { exact: true }).waitFor();
    assert.equal(await picker.count(), 0);
    assert.equal(await confirm.isChecked(), false);
    console.log('PASS', engine.name(), width, 'staging menu, access test and export destinations');
  } finally {
    await browser.close();
  }
}

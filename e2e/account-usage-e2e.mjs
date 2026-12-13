// Run with a local frontend at BASE_URL. All account data is synthetic.
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { mockApi } from './conversation-fixture.mjs';

const base = process.env.BASE_URL ?? 'http://127.0.0.1:5173';
const GB = 1024 ** 3;
for (const engine of [chromium, webkit]) {
  const browser = await engine.launch();
  try {
    for (const [lang, width] of [['zh', 320], ['en', 320], ['en', 1280]]) {
      const page = await browser.newPage({
        viewport: { width, height: 740 }, isMobile: width === 320, hasTouch: width === 320,
        serviceWorkers: 'block', locale: lang,
      });
      await page.addInitScript(lang => localStorage.setItem('cv_lang', lang), lang);
      await mockApi(page);
      let account;
      await page.route('**/api/account/usage', route => route.fulfill({ json: account }));
      for (const [used, limit, label, excess] of [
        [0, GB, '0%'], [1, GB, '<0.1%'], [GB / 2, GB, '50%'],
        [GB - 1, GB, '<100%'], [GB, GB, '100%'], [GB + 1, GB, '>100%', '1 B'],
        [1.25 * GB, GB, '125%', '256 MB'], [GB, 0, null], [GB, null, null],
      ]) {
        account = {
          username: 'ReleaseVerificationWorkspaceOwner', role: 'user', conversation_count: 1234, quota_bytes: limit,
          storage: { attachment_bytes: used, attachment_count: used ? 4582 : 0, by_kind: [], top_conversations: [] },
        };
        await page.goto(base + '/#/settings/account');
        await page.reload();
        const section = page.getByRole('region', { name: lang === 'en' ? 'My workspace' : '我的工作区' });
        await section.waitFor();
        assert.equal(await section.locator('dd').first().innerText(), '1,234');
        assert.equal(await section.locator('dd').nth(1).innerText(), used ? '4,582' : '0');
        assert.equal(await section.getByRole('link').getAttribute('href'), '#/library');
        const meter = section.getByRole('meter', { name: lang === 'en' ? 'Storage quota' : '存储配额' });
        if (label !== null) {
          assert.equal(Number(await meter.getAttribute('aria-valuenow')), Math.min(100, used / limit * 100));
          assert.ok((await meter.getAttribute('aria-valuetext')).endsWith(label));
          assert.equal(await section.locator('.account-quota-excess').count(), excess ? 1 : 0);
          if (excess) assert.ok((await section.innerText()).includes(lang === 'en' ? `${excess} over quota` : `超出 ${excess}`));
        } else {
          assert.equal(await meter.count(), 0);
          const text = limit === 0 ? (lang === 'en' ? 'Quota: unlimited' : '配额：不限')
            : (lang === 'en' ? 'Quota unavailable' : '配额未知');
          assert.ok((await section.innerText()).includes(text));
        }
        assert.ok(await section.evaluate(el => el.scrollWidth === el.clientWidth &&
          document.documentElement.scrollWidth === document.documentElement.clientWidth));
      }
      account.conversation_count = 1234567890;
      account.storage.attachment_count = 2345678901;
      await page.reload();
      const stats = page.locator('.account-usage-stats');
      await stats.getByText('1,234,567,890').waitFor();
      assert.ok(await stats.locator('dd').evaluateAll(cells => cells.every(cell => {
        const range = document.createRange();
        range.selectNodeContents(cell);
        const text = range.getBoundingClientRect();
        const box = cell.getBoundingClientRect();
        return text.left >= box.left - 1 && text.right <= box.right + 1 && range.getClientRects().length === 1;
      })), 'long counts stay together within each column');
      await page.close();
      console.log('PASS', engine.name(), lang, width);
    }
  } finally {
    await browser.close();
  }
}

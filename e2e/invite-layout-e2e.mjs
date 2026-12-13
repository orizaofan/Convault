import { webkit } from 'playwright';
import assert from 'node:assert/strict';
import { conversation, list, mockApi, prefix } from './conversation-fixture.mjs';

const base = process.env.BASE_URL || 'http://localhost:56123';
const browser = await webkit.launch();
try {
  for (const locale of ['zh-CN', 'en-US']) {
    for (const width of [320, 375, 402, 1280]) {
      const page = await browser.newPage({
        viewport: {width, height: 874}, locale, serviceWorkers: 'block',
        hasTouch: width < 500, isMobile: width < 500,
      });
      await mockApi(page, {
        [prefix + '/agent-access']: {tokens: [], claims: []},
        [prefix + '/exports']: list([]), [prefix + '/share-links']: list([]),
        [prefix + '/ingest-streams']: list([]), [prefix + '/invitations']: list([]), '/api/tokens': list([]),
      });
      await page.goto(base + '/#/c/' + conversation.id);
      if (width < 500) await page.getByRole('button', {name:/会话操作|Conversation actions/}).click();
      await page.getByRole(width < 500 ? 'menuitem' : 'button', {name: /导出 \/ 智能体|Export \/ agent/i}).first().click();
      await page.locator('.panel-fold').filter({has:page.locator('.invite-agents')}).locator('summary').first().click();
      const check = page.locator('.invite-stage-fields .check');
      await check.scrollIntoViewIfNeeded();
      assert(await check.evaluate(el => el.scrollWidth <= el.clientWidth + 1 &&
        el.scrollHeight <= el.clientHeight + 1), locale + ' ' + width);
      const box = check.locator('input');
      const before = await box.isChecked();
      await check.click();
      assert.notEqual(await box.isChecked(), before);
      await page.close();
    }
  }
  console.log('Invitation layout and upload toggle passed');
} finally { await browser.close(); }

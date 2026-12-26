// Mobile web uses the iPhone layout without installing native navigation.
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { list, mockApi } from './conversation-fixture.mjs';
import { draftRoutes } from './draft-quotes.mjs';

const base = process.env.BASE_URL ?? 'http://127.0.0.1:5173';
for (const engine of [webkit, chromium]) {
  const browser = await engine.launch();
  try {
    for (const width of [320, 402]) {
      const page = await browser.newPage({ viewport: { width, height: 690 }, locale: 'zh-CN', isMobile: true,
        hasTouch: true, serviceWorkers: 'block', reducedMotion: 'reduce', colorScheme: width === 320 ? 'dark' : 'light' });
      page.setDefaultTimeout(5000);
      await mockApi(page, { ...draftRoutes(), '/api/tokens': list([]) });
      await page.goto(base + '/#/settings/tokens');
      const title = page.locator('.cv-settings-title');
      const tabs = page.locator('.settings-tabs');
      await page.getByRole('button', { name: '创建令牌', exact: true }).click();
      const name = page.getByPlaceholder('如 Codex 笔记本');
      await name.fill('未保存的名称');
      for (const back of ['escape', 'button', 'browser']) {
        await title.click();
        await tabs.waitFor();
        assert.ok(await tabs.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
        assert.equal(await name.isVisible(), false);
        if (back === 'escape') await page.keyboard.press('Escape');
        if (back === 'button') await page.getByRole('button', { name: '返回', exact: true }).click();
        if (back === 'browser') await page.goBack();
        await name.waitFor();
        assert.equal(await name.inputValue(), '未保存的名称');
        await page.waitForFunction(() => !history.state?.cvLayer);
      }
      await title.click();
      await tabs.locator('a[href="#/settings/account"]').click();
      await page.locator('.account-usage').waitFor();
      await page.goBack();
      await page.waitForURL('**/#/settings/tokens');
      assert.equal(await tabs.isVisible(), false);
      await title.click();
      await page.setViewportSize({width: 1280, height: 800});
      await title.waitFor({ state: 'detached' });
      await tabs.waitFor();
      await page.setViewportSize({width, height: 690});
      await title.waitFor();
      assert.equal(await tabs.isVisible(), false);
      // Only the DOM flag is visible across WKContentWorld boundaries.
      await page.evaluate(() => { document.documentElement.dataset.cvUi = '1'; });
      await title.waitFor({ state: 'detached' });
      await page.evaluate(() => document.documentElement.removeAttribute('data-cv-ui'));
      await title.waitFor();
      await page.goto(base + '/#/');
      await page.locator('.conv-item').click();
      const editor = page.locator('.composer textarea');
      await editor.waitFor();
      await page.waitForFunction(() => document.querySelector('.composer').clientHeight < 75);
      await editor.fill('第一行\n第二行');
      await page.waitForFunction(() => document.querySelector('.composer').clientHeight > 85);
      await editor.fill('');
      await page.waitForFunction(() => document.querySelector('.composer').clientHeight < 75);
      await page.locator('#msg-1 .quote-btn').evaluate(el => el.click());
      await page.locator('.quote-material').selectOption('att_selected');
      const caption = page.locator('.material-caption');
      assert.match(await caption.innerText(), /2\.[\s\S]*周报[\s\S]*\.txt/);
      assert.ok(await caption.evaluate(el => el.scrollWidth <= el.clientWidth + 1 && el.clientHeight >= 44));
      await page.locator('#msg-2 .quote-btn').evaluate(el => el.click());
      await editor.fill('第一行\n第二行');
      await page.setViewportSize({width, height: 346});
      await page.waitForFunction(() => document.querySelector('#root').clientHeight <= 346);
      assert.ok(await page.locator('.stream').evaluate(el => el.clientHeight >= 80));
      assert.equal(await page.locator('.quote-material').inputValue(), 'att_selected');
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await page.close();
      console.log('PASS', engine.name(), width, 'directory, draft, bridge, two quotes');
    }
  } finally {
    await browser.close();
  }
}

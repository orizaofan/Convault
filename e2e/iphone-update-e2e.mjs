// Built web client, synthetic account, real iPhone bridge. A DOM overlay models SwiftUI hit testing.
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { mockApi } from './conversation-fixture.mjs';
import { navigationAssets } from './iphone-navigation.mjs';

for (const engine of [webkit, chromium]) {
  const browser = await engine.launch();
  try {
    for (const [width, height, mode, locale] of [
      [402, 874, 'chats', 'zh-CN'], [320, 568, 'tasks', 'en-US'],
      [844, 390, 'chats', 'zh-CN'], [402, 874, 'search', 'en-US'],
    ]) {
      const page = await browser.newPage({ viewport: {width, height}, locale, isMobile: true,
        hasTouch: true, reducedMotion: 'reduce', serviceWorkers: 'block' });
      page.setDefaultTimeout(6000);
      await mockApi(page);
      await page.route('**/api/auth/me', route => route.fulfill({
        headers: { 'X-Convault-UI': '/assets/next.js' },
        json: {kind: 'user', user_id: 1, username: 'mobile-reader', role: 'admin'},
      }), { times: 1 });
      await page.goto((process.env.BASE_URL ?? 'http://127.0.0.1:5173') + (mode === 'search' ? '/#/search' : '/#/'));
      const refresh = page.locator('.update-toast button');
      await refresh.waitFor();
      await page.evaluate(([source, styles]) => {
        Object.defineProperty(window, 'webkit', { configurable: true, value: {
          messageHandlers: {cvNavigation: {postMessage() {}}},
        } });
        new Function('documentID', 'styles', 'nativeSettings', source)('fixture', styles, true);
      }, navigationAssets);
      if (mode === 'search') {
        await page.locator('.search-input').waitFor();
        await page.locator('.search-input').blur();
      }
      if (mode === 'tasks') {
        await page.locator('html[data-cv-iphone=chats]').waitFor();
        await page.evaluate(() => window.cvPhone.perform('tasks', 'personal', 'fixture'));
      }
      await page.locator('html[data-cv-iphone=' + mode + ']').waitFor();
      for (const inset of [null, height < 500 ? 61 : 93, 106]) {
        const bounds = await page.evaluate(async value => {
          if (value) window.cvPhone.insets(value, false, 'fixture');
          const dock = document.getElementById('test-dock') ?? document.body.appendChild(document.createElement('div'));
          dock.id = 'test-dock';
          dock.style.cssText = 'position:fixed;inset:auto 0 0;height:' + (value ?? 88) + 'px;z-index:99999';
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          const toast = document.querySelector('.update-toast').getBoundingClientRect();
          const button = document.querySelector('.update-toast button').getBoundingClientRect();
          return { top: toast.top, bottom: toast.bottom, dock: dock.getBoundingClientRect().top,
            buttonHeight: button.height, left: button.left, right: button.right };
        }, inset);
        assert.ok(bounds.top >= 0 && bounds.bottom <= bounds.dock,
          engine.name() + ' ' + mode + ' ' + width + ' ' + JSON.stringify(bounds));
        assert.ok(bounds.left >= 0 && bounds.right <= width && bounds.buttonHeight >= 44);
        await refresh.tap({ trial: true });
      }
      await Promise.all([page.waitForEvent('load'), refresh.tap()]);
      await page.locator('.layout').waitFor();
      assert.equal(await refresh.count(), 0);
      console.log('PASS', engine.name(), mode, width, locale, 'insets and reload');
      await page.close();
    }
  } finally {
    await browser.close();
  }
}

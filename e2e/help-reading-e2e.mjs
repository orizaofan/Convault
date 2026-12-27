// Check keyboard chapter navigation and the space above a phone's landscape keyboard.
import assert from 'node:assert/strict';
import { chromium, devices, webkit } from 'playwright';
import { mockApi } from './conversation-fixture.mjs';
import { openHelpTopics } from './ui-helpers.mjs';

const base = process.env.BASE_URL ?? 'http://127.0.0.1:5173';
const config = { '/api/config': { mcp_url: 'https://vault.example.test/mcp' } };

async function waitFocused(locator) {
  await locator.evaluate(el => new Promise((resolve, reject) => {
    const deadline = performance.now() + 2500;
    function check() {
      if (document.activeElement === el) resolve();
      else if (performance.now() > deadline) reject(new Error('Focused ' + document.activeElement?.outerHTML.slice(0, 200)));
      else requestAnimationFrame(check);
    }
    check();
  }));
}

async function keyboardReading(browser) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 820 }, locale: 'zh-CN', serviceWorkers: 'block' });
  try {
    await mockApi(page, config);
    await page.goto(base + '/#/help/admin');
    const chapterLink = page.locator('.help-toc a[href$="section=staging"]');
    const heading = page.locator('[data-help-section="staging"] > h2');
    await chapterLink.focus();
    await page.keyboard.press('Enter');
    await waitFocused(heading);
    await page.keyboard.press('Tab');
    await waitFocused(page.locator('[data-help-section="im"] .help-code-copy'));

    // Revisiting the same link has no hashchange. It must still move focus into the chapter.
    await chapterLink.focus();
    await page.keyboard.press('Enter');
    await waitFocused(heading);
    await page.goBack();
    await waitFocused(chapterLink);
    await page.goForward();
    await waitFocused(heading);

    await openHelpTopics(page);
    await page.locator('.help-nav-item[href="#/help/mcp"]').click();
    await page.waitForFunction(() => document.querySelector('[data-help-section="endpoint"]') &&
      document.querySelector('.help-content').scrollTop === 0);
    await page.goBack();
    await waitFocused(heading);

    await page.goto(base + '/#/help/mcp?section=endpoint');
    await waitFocused(page.locator('[data-help-section="endpoint"] > h2'));
    await page.goto(base + '/#/settings/tokens');
    const trigger = page.getByRole('button', { name: /客户端配置指南/ });
    await trigger.click();
    const drawer = page.locator('dialog.help-drawer');
    await waitFocused(drawer.getByRole('button', { name: '关闭', exact: true }));
    await page.keyboard.press('Escape');
    await waitFocused(trigger);
  } finally {
    await page.close();
  }
}

async function landscapeKeyboard(browser) {
  const page = await browser.newPage({ ...devices['iPhone 17 Pro landscape'], locale: 'zh-CN', serviceWorkers: 'block', reducedMotion: 'reduce' });
  try {
    await mockApi(page, config);
    await page.goto(base + '/#/help/admin');
    const filter = page.locator('.help-nav-search input');
    await filter.fill('webhook');
    await page.addStyleTag({ content: ':root { --safe-left: 56px; --safe-right: 56px; --safe-bottom: 21px; }' });
    const match = page.locator('.help-nav-item[href="#/help/mcp"]');
    for (const height of [165, 142, 120]) {
      await page.evaluate(height => {
        Object.defineProperty(visualViewport, 'height', { configurable: true, value: height });
        Object.defineProperty(visualViewport, 'offsetTop', { configurable: true, value: 20 });
        visualViewport.dispatchEvent(new Event('resize'));
      }, height);
      await page.waitForFunction(height =>
        Math.abs(document.querySelector('#root').getBoundingClientRect().height - height) < 1, height);
      await match.scrollIntoViewIfNeeded();
      for (const control of [filter, match, page.locator('.help-back')]) {
        assert.ok(await control.evaluate(el => {
          const r = el.getBoundingClientRect();
          return r.height >= 40 && r.top >= visualViewport.offsetTop && r.bottom <= visualViewport.offsetTop + visualViewport.height &&
            el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
        }), 'Unreachable control at keyboard height ' + height + ': ' + control);
      }
      const content = page.locator('.help-content');
      const visible = await content.evaluate(el => {
        const r = el.getBoundingClientRect();
        return Math.min(r.bottom, visualViewport.offsetTop + visualViewport.height) - Math.max(r.top, visualViewport.offsetTop);
      });
      assert.ok(visible >= 44, 'Only ' + visible + 'px of article at height ' + height);
    }
    await match.tap();
    await page.waitForURL('**/#/help/mcp');
    const content = page.locator('.help-content');
    await content.locator('[data-help-section="endpoint"] > h2').waitFor();
    assert.ok(await content.evaluate(el => {
      el.scrollBy(0, 125);
      return el.scrollTop > 0;
    }));
    await page.evaluate(() => {
      delete visualViewport.height;
      delete visualViewport.offsetTop;
      visualViewport.dispatchEvent(new Event('resize'));
    });
    await page.waitForFunction(() => document.querySelector('.help-content').getBoundingClientRect().height > 100);
  } finally {
    await page.close();
  }
}

for (const engine of [webkit, chromium]) {
  const browser = await engine.launch();
  try {
    await keyboardReading(browser);
    await landscapeKeyboard(browser);
    console.log('PASS', engine.name(), 'help chapter focus and landscape keyboard');
  } finally {
    await browser.close();
  }
}

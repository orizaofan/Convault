// Run against a production build. Compare the same branch before and after rotating the viewport.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chromium, webkit } from 'playwright';
import { mockApi } from './conversation-fixture.mjs';
import { revisionRoutes } from './revision-compare.mjs';

const base = process.env.BASE_URL ?? 'http://127.0.0.1:5173';
const png = readFileSync(new URL('../frontend/public/icon-512.png', import.meta.url));

async function expectFit(page, width, height) {
  await page.setViewportSize({ width, height });
  await page.waitForFunction(() => {
    const canvas = document.querySelector('.viewer-canvas');
    const image = canvas?.querySelector('img');
    return image?.naturalWidth === 512 && image.clientWidth > 0 && canvas.clientHeight > 0 &&
      canvas.scrollWidth <= canvas.clientWidth + 1 && canvas.scrollHeight <= canvas.clientHeight + 1;
  }, null, { timeout: 5000 });
  assert.equal(await page.locator('.viewer-info > label.field select').inputValue(), 'rev1');
  assert.equal(await page.locator('.viewer-note').textContent(), 'note-3');
}

for (const engine of [webkit, chromium]) {
  const browser = await engine.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 402, height: 690 },
      locale: 'zh-CN', hasTouch: true, isMobile: true, serviceWorkers: 'block' });
    await mockApi(page, revisionRoutes());
    await page.route(/\/api\/attachments\/rev\d+\/(view|thumbnail|content)/, route =>
      route.fulfill({ contentType: 'image/png', body: png }));
    await page.goto(base + '/#/');
    await page.locator('.conv-item').first().click();
    await page.locator('#att-rev3 .thumb').click();
    await page.locator('.viewer-actions button[aria-pressed]').click();
    await page.locator('.viewer-switch').waitFor();
    for (const [width, height] of [[402, 690], [744, 340], [402, 690], [320, 570], [844, 390]]) {
      await expectFit(page, width, height);
      console.log('PASS', engine.name(), width, height);
    }
  } finally {
    await browser.close();
  }
}

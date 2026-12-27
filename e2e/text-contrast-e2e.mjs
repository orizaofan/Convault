// BASE_URL=http://127.0.0.1:5173 node e2e/text-contrast-e2e.mjs
// Small text keeps 4.5:1 on the selected conversation, and the help link does not rely on colour alone.
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { conversation, mockApi } from './conversation-fixture.mjs';

const base = process.env.BASE_URL ?? 'http://127.0.0.1:5173';

/** Contrast of an element's text with the backgrounds painted behind it. */
function contrast(element) {
  const parse = color => {
    const [r, g, b, a = 1] = color.match(/[\d.]+/g).map(Number);
    return { rgb: [r, g, b], a };
  };
  const layers = [];
  for (let node = element; node; node = node.parentElement) {
    const layer = parse(getComputedStyle(node).backgroundColor);
    if (layer.a) layers.unshift(layer);
    if (layer.a === 1) break;
  }
  const behind = layers.reduce((under, { rgb, a }) => rgb.map((c, i) => c * a + under[i] * (1 - a)), [255, 255, 255]);
  const luminance = rgb => rgb.map(c => c / 255)
    .map(c => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
    .reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i], 0);
  const [light, dark] = [luminance(parse(getComputedStyle(element).color).rgb), luminance(behind)].sort((a, b) => b - a);
  return (light + 0.05) / (dark + 0.05);
}

for (const engine of [chromium, webkit]) {
  const browser = await engine.launch();
  try {
    for (const colorScheme of ['light', 'dark']) {
      const context = await browser.newContext({
        viewport: { width: 1280, height: 860 }, locale: 'zh-CN', colorScheme, reducedMotion: 'reduce', serviceWorkers: 'block',
      });
      try {
        const page = await context.newPage();
        await mockApi(page);
        await page.goto(`${base}/#/c/${conversation.id}`);
        const row = page.locator('.conv-item.active');
        await row.locator('.conv-time').waitFor();
        await page.mouse.move(900, 400);
        for (const part of ['.conv-time', '.conv-sub']) {
          const ratio = await row.locator(part).first().evaluate(contrast);
          assert.ok(ratio >= 4.5, `${part} on the selected row, ${colorScheme}: ${ratio.toFixed(2)}`);
        }

        await page.goto(`${base}/#/`);
        const help = page.locator('.empty-shortcut a');
        await help.waitFor();
        assert.match(await help.evaluate(link => getComputedStyle(link).textDecorationLine), /underline/);
      } finally {
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }
}
console.log('text contrast: ok');

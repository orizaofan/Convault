import { chromium, webkit } from 'playwright';
import assert from 'node:assert/strict';
import { mockApi } from './conversation-fixture.mjs';

const base = process.env.BASE_URL || 'http://localhost:56123';
const colors = {
  indigo: ['靛蓝', 'rgb(87, 102, 207)', 'rgb(163, 176, 244)'],
  plum: ['梅紫', 'rgb(136, 100, 179)', 'rgb(195, 166, 229)'],
};
for (const [engine, width] of [[webkit, 402], [chromium, 1280]]) {
  const browser = await engine.launch();
  try {
    for (const theme of ['light', 'dark']) {
      for (const [preset, [label, light, dark]] of Object.entries(colors)) {
        const page = await browser.newPage({ viewport: { width, height: 874 }, locale: 'zh-CN', serviceWorkers: 'block' });
        page.setDefaultTimeout(5000);
        await mockApi(page);
        await page.addInitScript(({ preset, theme }) => {
          const key = 'convault.appearance.u1';
          if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify({ color: 'p:' + preset, theme }));
        }, { preset, theme });
        await page.goto(base + '/#/settings/appearance');
        const group = page.getByRole('radiogroup', { name: '全部角色的颜色' });
        const selected = group.locator('input:checked');
        assert.equal(await selected.getAttribute('aria-label'), label);
        const color = await group.locator('.ink.on .ink-dot').evaluate(el => getComputedStyle(el).backgroundColor);
        assert.equal(color, theme === 'light' ? light : dark);
        await group.locator('label[title="翠绿"]').click();
        await page.reload();
        assert.equal(await selected.getAttribute('aria-label'), '翠绿');
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
        await page.close();
      }
    }
    console.log(engine.name(), width, 'legacy colors and persistence passed');
  } finally { await browser.close(); }
}

// A private label below the list's fold must never extend the outer page.
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { conversation, list, mockApi } from './conversation-fixture.mjs';

const base = process.env.BASE_URL ?? 'http://127.0.0.1:5173';
for (const engine of [webkit, chromium]) {
  const browser = await engine.launch();
  try {
    const page = await browser.newPage({ viewport: {width:1728, height:962}, locale:'zh-CN', serviceWorkers:'block' });
    const items = Array.from({length:32}, (_, i) => ({
      ...conversation, id:i ? 'conv_' + i : conversation.id, title:'协作验收 ' + i, private:true,
    }));
    await mockApi(page, {'/api/conversations':list(items), ['/api/conversations/' + conversation.id]:items[0]});
    await page.goto(base + '/#/c/' + conversation.id);
    const sidebar = page.locator('.sidebar .conv-list:visible');
    await sidebar.getByRole('link',{name:/协作验收 31.*私密/}).waitFor({state:'attached', timeout:5000});
    await page.locator('.composer').waitFor();
    for (const [width,height] of [[1728,962],[1100,640]]) {
      await page.setViewportSize({width,height});
      await sidebar.evaluate(el => { el.scrollTop=0; });
      await page.evaluate(() => window.scrollTo(0,document.documentElement.scrollHeight));
      const dimensions = await page.evaluate(() => ({
        page:document.scrollingElement.scrollHeight, viewport:innerHeight, y:scrollY,
        foot:document.querySelector('.sidebar-foot').getBoundingClientRect().bottom,
        composer:document.querySelector('.composer').getBoundingClientRect().bottom,
      }));
      assert.equal(dimensions.page,dimensions.viewport, JSON.stringify(dimensions));
      assert.equal(dimensions.y,0);
      assert.ok(Math.abs(dimensions.foot-height)<1 && Math.abs(dimensions.composer-height)<1);
      await sidebar.hover();
      await page.mouse.wheel(0,3200);
      await page.waitForFunction(() => document.querySelector('.sidebar .conv-list:not([hidden])').scrollTop>0);
      assert.equal(await page.evaluate(() => window.scrollY),0);
    }
    console.log('PASS',engine.name(),'private labels stay inside the scrollable sidebar');
  } finally { await browser.close(); }
}

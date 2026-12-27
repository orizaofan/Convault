// Mobile production build, synthetic account. Deliberately compare opposite aspect ratios.
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { list, mockApi, prefix } from './conversation-fixture.mjs';
import { revisionRoutes } from './revision-compare.mjs';

const base = process.env.BASE_URL ?? 'http://127.0.0.1:5173';
const sizes = { rev1: [480, 1120], rev2: [1200, 420] };
const executor = { token_id: 'bot1', name: '周报审核助手（自动脚本）', has_access: true, permissions: ['read', 'execute_work'] };
const routes = revisionRoutes();
const conv = routes[prefix];
conv.title = '周报展示图';
const rows = routes[prefix + '/messages'].items.filter(m => sizes[m.attachments[0].id]);
for (const row of rows) {
  const a = row.attachments[0];
  [a.image_width, a.image_height] = sizes[a.id];
  a.revision = { group_id: 'weekly', revises_attachment_id: a.revises_attachment_id, note: null };
  const revisions = routes['/api/attachments/' + a.id + '/revisions'];
  revisions.versions = revisions.versions.filter(v => sizes[v.id]);
  revisions.latest_attachment_id = 'rev2';
  row.text = a.id === 'rev1' ? '第一版为竖图，请检查四角标记和边框。' : '改成横图后，请继续保留四角文字和边框。';
}
routes[prefix + '/messages'].items = rows;
routes['/api/files'] = list(rows.map(m => m.attachments[0]));
routes[prefix + '/executors'] = { executors: [executor] };
routes[prefix + '/work-items'] = list([{
  work_item_id: 'wi_report', title: '复核展示图', status: 'completed', executor,
  conversation_id: conv.id, created_at: conv.created_at, updated_at: conv.updated_at,
}]);

for (const engine of [webkit, chromium]) {
  const browser = await engine.launch();
  try {
    for (const [width, locale] of [[402, 'zh-CN'], [320, 'en-US']]) {
      const page = await browser.newPage({ viewport: { width, height: 778 }, locale,
        isMobile: true, hasTouch: true, serviceWorkers: 'block' });
      page.setDefaultTimeout(6000);
      await mockApi(page, routes);
      for (const [id, size] of Object.entries(sizes)) {
        const png = await page.evaluate(([w, h]) => {
          const canvas = document.createElement('canvas');
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext('2d');
          ctx.fillStyle = w > h ? '#155e75' : '#5b21b6';
          ctx.fillRect(0, 0, w, h);
          ctx.strokeStyle = '#facc15';
          ctx.lineWidth = 14;
          ctx.strokeRect(7, 7, w - 14, h - 14);
          ctx.font = 'bold 54px sans-serif';
          ctx.textAlign = 'center';
          ctx.fillStyle = 'white';
          ctx.fillText(w + ' × ' + h, w / 2, h / 2);
          for (const [x, y, t] of [[55, 80, 'A'], [w-55, 80, 'B'], [55, h-40, 'C'], [w-55, h-40, 'D']])
            ctx.fillText(t, x, y);
          return canvas.toDataURL().split(',')[1];
        }, size);
        await page.route('**/api/attachments/' + id + '/*', route => {
          if (route.request().url().endsWith('/revisions')) return route.fallback();
          return route.fulfill({ contentType: 'image/png', body: Buffer.from(png, 'base64') });
        });
      }
      await page.goto(base + '/#/c/' + conv.id);
      const checkThumbs = async selector => {
        await page.waitForFunction(s => {
          const imgs = [...document.querySelectorAll(s)];
          return imgs.length === 2 && imgs.every(e => e.naturalWidth && e.height && getComputedStyle(e).objectFit === 'contain');
        }, selector);
      };
      await checkThumbs('.thumb img');
      await page.locator('#att-rev2 .thumb').click();
      await page.locator('.viewer-actions button[aria-pressed]').click();
      await page.locator('.viewer-switch').waitFor();
      for (const [w, h] of [[750, 382], [width, 778]]) {
        await page.setViewportSize({ width: w, height: h });
        await page.waitForFunction(() => {
          const img = document.querySelector('.viewer-canvas img');
          return img?.naturalWidth === 1200 && img.width >= innerWidth * .8 &&
            img.height <= img.parentElement.clientHeight + 1;
        });
      }
      await page.locator('.viewer-switch button:not(.active)').click();
      await page.waitForFunction(() => document.querySelector('.viewer-canvas img')?.naturalWidth === 480);
      await page.locator('.viewer-bar > button:last-child').click();
      for (const seq of [1, 2]) await page.locator('#msg-' + seq + ' .quote-btn').evaluate(el => el.click());
      await page.locator('button.quote-bar-title[aria-expanded=false]').click();
      assert.match(await page.locator('button.quote-bar-title').innerText(), /2/);
      const row = page.locator('.quote-chips');
      assert.ok(await row.evaluate(el => el.getBoundingClientRect().right - el.lastElementChild.getBoundingClientRect().left >= 60));
      await row.evaluate(el => { el.scrollLeft = el.scrollWidth; });
      await page.locator('button.primary-source').tap();
      assert.equal(await row.locator('.quote-chip').first().getAttribute('data-quote-id'), 'note_2');
      await page.locator('.composer textarea').fill('@');
      await page.locator('.mention-item').first().click();
      await page.locator('.assign-mode-toggle').waitFor();
      for (let i = 0; i < 2; i++) {
        const [bar, close, toggle, name, hint] = await Promise.all([
          '.assign-bar', '.assign-close', '.assign-mode-toggle', '.assign-label', '.assign-hint',
        ].map(s => page.locator(s).boundingBox()));
        assert.ok(close.y < bar.y + 10 && close.width >= 44 && close.height >= 44);
        assert.ok(name.x + name.width <= close.x && toggle.y >= Math.max(close.y + close.height, name.y + name.height));
        assert.ok(hint.x + hint.width <= toggle.x && toggle.x + toggle.width <= bar.x + bar.width);
        if (locale === 'zh-CN') assert.ok(toggle.height <= 48, 'mode switch should fit on one line');
        await page.locator('.assign-mode-toggle').tap();
      }
      await page.locator('.assign-close').tap();
      await page.goto(base + '/#/library');
      await page.getByRole('button', { name: /画廊|Gallery/ }).click();
      await checkThumbs('.library-card-media img');
      await page.goto(base + '/#/settings/account');
      const cached = page.locator('.local-cache-row').first();
      await cached.waitFor();
      const info = await cached.locator('.local-cache-row-info').boundingBox();
      const actions = await cached.locator('.local-cache-row-btns').boundingBox();
      assert.ok(info.width > width / 2 && actions.y >= info.y + info.height);
      assert.ok(actions.x + actions.width <= width);
      await page.close();
      console.log('PASS', engine.name(), width, locale);
    }
  } finally {
    await browser.close();
  }
}

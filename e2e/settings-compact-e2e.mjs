// Run against a frontend build with BASE_URL. No live accounts or changes to user settings.
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { list, mockApi } from './conversation-fixture.mjs';

const base = process.env.BASE_URL ?? 'http://127.0.0.1:5173';
const space = {
  id: 7, name: '产品协作组', kind: 'project', role: 'owner', can_manage: true,
  member_count: 1, max_members: 8, members: [], invites: [], archived: false,
};
const fixtures = {
  '/api/config': { mcp_url: 'https://example.org/api/mcp', max_message_chars: 50000, max_attachments_per_message: 32 },
  '/api/spaces': list([space]), '/api/spaces/7': space, '/api/spaces/7/participants': list([]),
  '/api/agents': list([]), '/api/tokens': list([]),
  '/api/admin/registration-policy': { require_invite: true },
  '/api/admin/users': list([]), '/api/admin/signup-invites': list([]),
  '/api/im/adapters': { items: [{ provider: 'mock', label: 'Mock / 本地事件注入',
    implementation_status: 'working', status_note: 'For local testing with simulated messages.' }] },
  '/api/im/connections': list([]), '/api/im/events': list([]),
};

async function fits(page, selector) {
  const nodes = page.locator(selector);
  await nodes.first().waitFor();
  const overflow = await nodes.evaluateAll(els => els.filter(el => el.clientWidth && el.scrollWidth > el.clientWidth + 1)
    .map(el => [el.className, el.clientWidth, el.scrollWidth]));
  assert.deepEqual(overflow, [], selector + ' should fit in its column');
}

for (const engine of [chromium, webkit]) {
  const browser = await engine.launch();
  try {
    for (const [width, height, locale] of [[320, 568, 'zh-CN'], [320, 568, 'en-US'], [390, 844, 'zh-CN'],
      [844, 390, 'en-US'], [768, 1024, 'zh-CN'], [1560, 900, 'en-US']]) {
      const phone = Math.min(width, height) <= 440;
      const page = await browser.newPage({ viewport: { width, height }, locale, hasTouch: phone, isMobile: phone,
        reducedMotion: 'reduce', serviceWorkers: 'block' });
      page.setDefaultTimeout(5000);
      await mockApi(page, fixtures);
      for (const [tab, selector] of [['tokens', '.mcp-endpoint'], ['appearance', '.appearance .seg-choice'],
        ['users', '.self-host-card .users-form-row'], ['im', '.im-adapters tr'], ['space', '.space-form select']]) {
        await page.goto(base + (tab === 'space' ? '/#/w/7' : '/#') + '/settings/' + tab);
        await fits(page, selector);
        await fits(page, '.settings-content');
        if (tab === 'space') continue;
        const head = page.locator('.settings-page-head');
        const left = await head.evaluate(el => el.firstElementChild.getBoundingClientRect().left - el.getBoundingClientRect().left);
        assert.ok(Math.abs(left) < 1, tab + ' heading is off by ' + left);
        if (tab === 'appearance' || tab === 'tokens') {
          const shortLabels = page.locator(tab === 'appearance' ? '.appearance .settings-row-title' : '.mcp-endpoint .settings-row-title');
          assert.ok(await shortLabels.evaluateAll(nodes => nodes.length > 0 && nodes.every(el =>
            el.getBoundingClientRect().height <= parseFloat(getComputedStyle(el).lineHeight) + 1)), 'avoid vertical labels');
        }
        if (tab === 'tokens') {
          const url = await page.locator('.mcp-endpoint .mono').boundingBox();
          assert.ok(url.width >= 220, 'leave room to read the endpoint');
        }
        if (tab === 'im') await fits(page, '.table-wrap');
      }
      await page.goto(base + '/#/share?text=layout');
      await page.locator('.share-target-body option[value="conv_mobile"]').waitFor({ state: 'attached' });
      await fits(page, '.share-target-body .field:has(select)');
      await page.close();
      console.log('PASS', engine.name(), width, height, locale);
    }
  } finally {
    await browser.close();
  }
}

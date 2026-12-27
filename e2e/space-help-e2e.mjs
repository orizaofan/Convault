import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { mockApi } from './conversation-fixture.mjs';
import { openHelpTopics } from './ui-helpers.mjs';

const base = process.env.BASE_URL ?? 'http://127.0.0.1:5173';
const browser = await chromium.launch();
try {
  for (const width of [1280, 390]) {
    const page = await browser.newPage({viewport: {width, height: 850}, locale: 'zh-CN', serviceWorkers: 'block'});
    await mockApi(page, {'/api/spaces': {items: [{id: 7, name: 'Shared project', role: 'owner', status: 'active', member_count: 1, max_members: 8}]}});
    const unscoped = [];
    page.on('request', r => {
      const p = new URL(r.url()).pathname;
      if (['/api/tokens', '/api/config', '/api/conversations'].includes(p) && r.headers()['x-convault-space'] !== '7') unscoped.push(p);
    });
    await page.goto(base + '/#/w/7/settings/tokens');
    await page.getByRole('button', {name: '创建令牌', exact: true}).click();
    const form = page.locator('.token-form');
    await form.getByRole('textbox', {name: '名称', exact: true}).fill('Project draft');
    await form.locator('.help-btn').click();
    await page.getByRole('link', {name: '完整阅读'}).click();
    await page.locator('.help-view').waitFor();
    assert.match(new URL(page.url()).hash, /^#\/w\/7\/help/);
    await openHelpTopics(page);
    await page.locator('.help-nav-list a').filter({hasText: 'MCP'}).first().click();
    assert.match(new URL(page.url()).hash, /^#\/w\/7\/help/);
    await page.locator('.help-view').getByRole('link', {name: '返回', exact: true}).click();
    await form.waitFor();
    assert.equal(await form.getByRole('textbox', {name: '名称', exact: true}).inputValue(), 'Project draft');
    assert.deepEqual(unscoped, [], 'help must not issue personal workspace requests');
    console.log('PASS shared-space help keeps draft and API scope', width);
    await page.close();
  }
} finally { await browser.close(); }

// In-app navigation must preserve edits and one-time values while reading full-page help.
import assert from 'node:assert/strict';
import { chromium, devices, webkit } from 'playwright';
import { conversation, list, mockApi } from './conversation-fixture.mjs';
import { openHelpTopics } from './ui-helpers.mjs';

const base = process.env.BASE_URL ?? 'http://127.0.0.1:5173';
const agent = {
  id: 'token_reader', name: 'Review reader', active: true, permissions: ['read'], conversations: [],
  created_at: conversation.created_at, all_but_private: false, all_conversations: false,
};
const secret = 'synthetic-once-only-value';

async function palette(page, option, query) {
  await page.keyboard.press('Control+k');
  if (query) await page.getByRole('combobox').fill(query);
  await page.getByRole('option', { name: option, exact: true }).click();
}

async function fullReading(page, opener) {
  const source = new URL(page.url()).hash;
  await opener.click();
  await page.getByRole('link', { name: '完整阅读' }).click();
  await page.locator('.help-view').waitFor();
  assert.match(new URL(page.url()).hash, /^#\/help(?:\/|$)/);
  assert.equal(new URL(page.url()).searchParams.has('help'), false);
  assert.equal(await page.locator('.help-view').getByRole('link', { name: '返回', exact: true }).getAttribute('href'), source);
}

async function returnFromHelp(page) {
  await page.locator('.help-view').getByRole('link', { name: '返回', exact: true }).click();
  await page.locator('.help-view').waitFor({ state: 'hidden' });
}

async function privateConversation(page, desktop) {
  await page.goto(base + '/#/');
  await page.locator('.sidebar').waitFor();
  await palette(page, '新建会话「Private」', 'Private');
  const title = 'Private review';
  const form = page.locator('.new-page-body');
  await form.locator('.new-conv-title').fill(title);
  await form.getByRole('checkbox', { name: /设为私密会话/ }).check();
  await form.getByRole('checkbox', { name: /新文件自动提取内容索引/ }).check();
  await form.locator('.new-conv-agents summary').click();
  await form.getByRole('checkbox', { name: /Review reader/ }).check();
  await palette(page, '帮助文档');
  await openHelpTopics(page);
  await page.locator('.help-nav-list a[href="#/help/tokens"]').click();
  await returnFromHelp(page);

  if (desktop) {
    await fullReading(page, page.locator('.sidebar-tools .help-btn'));
    await returnFromHelp(page);
  }
  await form.waitFor();
  assert.equal(await form.locator('.new-conv-title').inputValue(), title);
  assert.ok(await form.getByRole('checkbox', { name: /设为私密会话/ }).isChecked());
  assert.ok(await form.getByRole('checkbox', { name: /新文件自动提取内容索引/ }).isChecked());
  assert.ok(await form.getByRole('checkbox', { name: /Review reader/ }).isChecked());
  await page.route('**/api/conversations', r => r.request().method() === 'POST'
    ? r.fulfill({ json: conversation }) : r.fallback());
  const saved = page.waitForRequest(r => r.method() === 'POST' && new URL(r.url()).pathname === '/api/conversations');
  await form.getByRole('button', { name: '创建', exact: true }).click();
  const { client_request_id, ...fields } = (await saved).postDataJSON();
  assert.ok(client_request_id);
  assert.deepEqual(fields, {
    title, private: true, auto_index: true, grant_token_ids: [agent.id],
  });
  await page.locator('.composer textarea').waitFor();
}

async function tokenForm(page) {
  await page.goto(base + '/#/settings/tokens');
  await page.getByRole('button', { name: '创建令牌', exact: true }).click();
  const form = page.locator('.token-form');
  const name = form.getByRole('textbox', { name: '名称', exact: true });
  await name.fill('Runner fixture');
  await form.locator('.form-grid select').selectOption('90');
  await form.getByRole('button', { name: '执行端', exact: true }).click();
  await page.getByRole('link', { name: '帮助文档', exact: true }).click();
  await page.locator('.help-view').waitFor();
  // The hidden settings editor also handles Escape. Its handler must stay suspended.
  await page.keyboard.press('Escape');
  if (await page.locator('.help-view').isVisible()) await page.goBack();
  await name.waitFor();
  await fullReading(page, form.locator('.help-btn'));
  await returnFromHelp(page);
  assert.equal(await name.inputValue(), 'Runner fixture');
  assert.equal(await form.locator('.form-grid select').inputValue(), '90');

  await page.route('**/api/tokens', r => r.request().method() === 'POST'
    ? r.fulfill({ json: { id: 'tok_new_personal', token: secret, name: 'Runner fixture' } }) : r.fallback());
  const issued = page.waitForRequest(r => r.method() === 'POST' && new URL(r.url()).pathname === '/api/tokens');
  await form.getByRole('button', { name: '创建令牌', exact: true }).click();
  assert.ok((await issued).postDataJSON().permissions.includes('execute_work'));
  const oneTimeValue = page.getByText(secret, { exact: true });
  assert.equal(await oneTimeValue.isVisible(), false);
  await page.getByText('手动查看密钥', { exact: true }).click();
  await oneTimeValue.waitFor();
  for (const opener of [page.getByRole('button', { name: /客户端配置指南/ }), page.locator('.settings-page-head .help-btn')]) {
    await fullReading(page, opener);
    assert.equal(await page.evaluate(v => [localStorage, sessionStorage].some(store =>
      Object.values(store).some(s => s.includes(v))) || JSON.stringify(history.state).includes(v), secret), false);
    await returnFromHelp(page);
    await oneTimeValue.waitFor();
  }
  await page.goto(base + '/#/library');
  await page.locator('.library-view').waitFor();
  await page.goBack();
  await page.getByRole('button', { name: '创建令牌', exact: true }).waitFor();
  assert.equal(await oneTimeValue.count(), 0);
}

async function filesPanel(page) {
  await page.goto(base + '/#/c/' + conversation.id);
  await page.getByRole('button', { name: '文件', exact: true }).click();
  const drawer = page.locator('.file-drawer');
  const filter = drawer.getByRole('searchbox');
  await filter.fill('Review receipt');
  await fullReading(page, drawer.getByRole('button', { name: '内容索引说明' }));
  const reader = page.locator('.help-view');
  await reader.getByRole('searchbox').focus();
  await page.keyboard.press('Tab');
  assert.ok(await reader.evaluate(el => el.contains(document.activeElement)));
  await returnFromHelp(page);
  await drawer.waitFor();
  assert.equal(await filter.inputValue(), 'Review receipt');
}

for (const engine of [webkit, chromium]) {
  const browser = await engine.launch();
  try {
    for (const [profile, options] of [
      ['desktop', { viewport: { width: 1280, height: 820 } }], ['phone', devices['iPhone 17 Pro']],
    ]) {
      const page = await browser.newPage({ ...options, locale: 'zh-CN', serviceWorkers: 'block' });
      page.setDefaultTimeout(7000);
      try {
        await mockApi(page, { '/api/work-items': list([]), '/api/tokens': list([agent]), '/api/config': { mcp_url: 'https://vault.example.test/mcp' } });
        await privateConversation(page, profile === 'desktop');
        await tokenForm(page);
        await filesPanel(page);
        console.log('PASS', engine.name(), profile, 'private grants, token form, one-time value, file panel');
      } finally {
        await page.close();
      }
    }
  } finally {
    await browser.close();
  }
}

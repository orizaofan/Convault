// Uses only local fixture data. Run against a built frontend with BASE_URL.
import assert from 'node:assert/strict';
import { chromium, devices, webkit } from 'playwright';
import { conversation, mockApi } from './conversation-fixture.mjs';
import { openHelpTopics } from './ui-helpers.mjs';

const base = process.env.BASE_URL ?? 'http://127.0.0.1:5173';
const mcp = 'https://vault.example.test/tenant/mcp';
const skills = ['convault-work', 'convault-review'].map((name, index) => ({
  name, sha256: String(index + 1).repeat(64), uri: 'convault://skills/' + name,
}));
const settings = '#/settings/tokens';

async function checkMenu(page, touch) {
  await page.goto(base + '/#/c/' + conversation.id);
  await page.getByRole('button', { name: '会话操作', exact: true }).click();
  const menu = page.getByRole('menu');
  const rename = menu.getByRole('menuitem', { name: '重命名', exact: true });
  await rename.waitFor();
  for (const item of await menu.getByRole('menuitem').all()) {
    await item.scrollIntoViewIfNeeded();
    assert.ok(await item.evaluate(el => {
      const r = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
    }), await item.textContent());
  }
  if (touch) await rename.tap();
  else await rename.click();
  const editor = page.getByRole('textbox', { name: '会话名称', exact: true });
  await editor.waitFor();
  assert.equal(await editor.inputValue(), conversation.title);
  await editor.press('Escape');
}

async function checkAgentConnections(page) {
  const secret = 'synthetic-private-value';
  const names = new Set(), variables = new Set();
  let id;
  await page.route('**/api/tokens', route => route.request().method() === 'POST'
    ? route.fulfill({ status: 201, json: { id, name: 'Agent', token: secret } }) : route.fallback());
  await page.goto(base + '/' + settings);
  for (const digit of ['a', 'b']) {
    id = 'tok_' + digit.repeat(32);
    await page.getByRole('button', { name: '创建令牌', exact: true }).click();
    await page.locator('.token-form input[placeholder]').first().fill('Agent');
    await page.locator('.token-form').getByRole('button', { name: '创建令牌' }).click();
    const connect = page.locator('.bot-connect');
    for (const client of ['prompt', 'openclaw', 'codex', 'claude', 'json']) {
      await connect.locator('select').selectOption(client);
      const code = await connect.locator('pre').innerText();
      assert.ok(code.includes(mcp) && code.includes(id) && code.includes('X-Convault-Identity'));
      assert.ok(!code.includes(secret) && !/\bCONVAULT_TOKEN\b/.test(code));
      if (client === 'codex') {
        names.add(code.match(/mcp_servers\.(\w+)/)[1]);
        variables.add(code.match(/bearer_token_env_var = "(\w+)"/)[1]);
      } else if (client === 'json' || client === 'claude') {
        const servers = JSON.parse(code).mcpServers;
        const [name] = Object.keys(servers);
        assert.ok(names.has(name));
        assert.equal(servers[name].headers['X-Convault-Identity'], id);
      } else {
        assert.ok(code.includes('whoami') && code.includes('connection_id'));
        for (const skill of skills) {
          const address = 'https://vault.example.test/tenant/agent/skills/' + skill.name + '/SKILL.md';
          assert.ok(code.indexOf('whoami') < code.indexOf(address));
          assert.ok(code.includes(skill.sha256) && code.includes(skill.uri) && code.includes("v" + skill.sha256.slice(0, 12)));
        }
        assert.ok(code.includes('不同版提示更新') && code.includes('按需读取'));
      }
    }
    await page.getByRole('button', { name: '已保存，隐藏密钥' }).click();
  }
  assert.equal(names.size, 2);
  assert.equal(variables.size, 2);
}

async function checkHelp(page) {
  await page.goto(base + '/' + settings);
  const guide = page.getByRole('button', { name: /客户端配置指南/ });
  await guide.click();
  const drawer = page.getByRole('dialog');
  await drawer.waitFor();
  const commands = await drawer.locator('pre code').allTextContents();
  assert.ok(commands.includes(mcp));
  assert.ok(commands.some(code => code.startsWith('{') && JSON.parse(code).mcpServers?.convault_review?.url === mcp));
  assert.ok(commands.some(code => code.includes('[mcp_servers.convault_review]') && code.includes(mcp) && code.includes('CONVAULT_TOKEN_REVIEW')));

  assert.ok(commands.filter(code => code.includes('convault_review')).every(code => code.includes('X-Convault-Identity')));

  for (const key of ['Tab', 'Tab', 'Shift+Tab', 'Shift+Tab', 'Shift+Tab']) {
    await page.keyboard.press(key);
    assert.ok(await drawer.evaluate(el => el.contains(document.activeElement)), key);
  }
  await page.keyboard.press('Escape');
  await drawer.waitFor({ state: 'hidden' });
  assert.ok(await guide.evaluate(el => el === document.activeElement));
  assert.equal(new URL(page.url()).hash, settings);

  await guide.click();
  await drawer.getByRole('link', { name: '完整阅读' }).click();
  await page.waitForURL('**/#/help/mcp?section=endpoint');
  const full = page.locator('.help-view');
  await openHelpTopics(page);
  await full.locator('.help-nav-list a[href="#/help/executor-runner"]').click();
  const runner = full.locator('[data-help-section="setup"]');
  await runner.locator('pre code').first().waitFor();
  const runnerCommands = await runner.locator('pre code').allTextContents();
  assert.ok(runnerCommands.some(code => code.includes('--url ' + mcp)));
  const download = runnerCommands.find(code => code.includes('https://vault.example.test/tenant/agent/convault_workspace.py'));
  assert.ok(download);
  for (const file of ['convault-executor-setup.sh', 'convault-executor-run', 'executor-prompt.txt',
    'convault-executor@.service', 'convault-executor@.timer', 'convault-executors.slice']) {
    assert.ok(download.includes(file), file);
  }
  await full.getByRole('link', { name: '返回', exact: true }).click();
  await page.waitForURL('**/' + settings);
  await guide.waitFor();

  await page.keyboard.press('Control+k');
  await page.getByRole('option', { name: '新建会话', exact: true }).click();
  await page.waitForURL('**/#/new');
  await page.getByRole('link', { name: '取消', exact: true }).click();
  await page.waitForURL('**/' + settings);
}

// A full reload loses an in-memory form. Going back must not leave its suggested title
// ready to submit with a newly public audience, even using the browser's own Back button.
async function expiredNewForm(page) {
  for (const useBrowserBack of [false, true]) {
    const suggested = '#/new?title=Quarterly';
    await page.goto(base + '/' + suggested);
    const title = page.locator('.new-conv-title');
    // The second round starts on the emptied form, which stays until the new address is rendered.
    await page.waitForFunction(() => document.querySelector('.new-conv-title')?.value === 'Quarterly');
    const privacy = page.getByRole('checkbox', { name: /设为私密会话/ });
    await privacy.check();
    await page.keyboard.press('Control+k');
    await page.getByRole('option', { name: '帮助文档', exact: true }).click();
    const back = page.locator('.help-back');
    await back.waitFor();
    await page.reload();
    await back.waitFor();
    if (useBrowserBack) await page.goBack();
    else await back.click();
    await page.getByRole('status').filter({ hasText: '上次的新建表单已关闭' }).waitFor();
    assert.equal(await title.inputValue(), '');
    assert.ok(await privacy.isChecked());
    assert.ok(await page.locator('.new-page-body button.primary').isDisabled());
  }
}

for (const engine of [webkit, chromium]) {
  const browser = await engine.launch();
  try {
    for (const [label, options] of [
      ['phone', { ...devices['iPhone 17 Pro'] }],
      ['desktop', { viewport: { width: 1280, height: 820 } }],
    ]) {
      const context = await browser.newContext({ ...options, locale: 'zh-CN', serviceWorkers: 'block' });
      try {
        const page = await context.newPage();
        page.setDefaultTimeout(6500);
        await mockApi(page, { '/api/config': { mcp_url: mcp, agent_skills: skills, max_message_chars: 50000, max_attachments_per_message: 32 } });
        await checkMenu(page, !!options.hasTouch);
        await checkHelp(page);
        if (label === 'desktop') await expiredNewForm(page);
        await checkAgentConnections(page);
        console.log('PASS', engine.name(), label);
      } finally {
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }
}

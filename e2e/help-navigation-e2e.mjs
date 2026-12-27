// Uses only local fixture data. Run against a built frontend with BASE_URL.
import assert from 'node:assert/strict';
import { chromium, devices, webkit } from 'playwright';
import { conversation, mockApi } from './conversation-fixture.mjs';
import { openHelpTopics } from './ui-helpers.mjs';

const base = process.env.BASE_URL ?? 'http://127.0.0.1:5173';
const mcp = 'https://vault.example.test/tenant/mcp';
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

async function checkHelp(page) {
  await page.goto(base + '/' + settings);
  const guide = page.getByRole('button', { name: /客户端配置指南/ });
  await guide.click();
  const drawer = page.getByRole('dialog');
  await drawer.waitFor();
  const commands = await drawer.locator('pre code').allTextContents();
  assert.ok(commands.includes(mcp));
  assert.ok(commands.some(code => code.startsWith('claude mcp add') && code.includes(mcp)));
  assert.ok(commands.some(code => code.includes('[mcp_servers.convault]') && code.includes(mcp)));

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
        await mockApi(page, { '/api/config': { mcp_url: mcp, max_message_chars: 50000, max_attachments_per_message: 32 } });
        await checkMenu(page, !!options.hasTouch);
        await checkHelp(page);
        if (label === 'desktop') await expiredNewForm(page);
        console.log('PASS', engine.name(), label);
      } finally {
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }
}

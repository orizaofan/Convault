// Local frontend only. All API responses and form values are synthetic.
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { conversation, list, mockApi } from './conversation-fixture.mjs';

const base = process.env.BASE_URL ?? 'http://127.0.0.1:5173';
const chat = '#/c/' + conversation.id;
const languages = {
  zh: {
    help: '使用帮助', index: '帮助目录', close: '关闭', actions: '会话操作', files: '文件',
    tracesHelp: '调用追踪说明',
    topics: [
      '快速上手与快捷键',
      '任务派单与多轮协作',
      '分享链接、外部邀请与导出',
      '访问令牌、权限与会话范围',
      '连接智能体（MCP 与 Webhook）',
      '执行端定时运行与资源限制',
      '管家与自动整理',
      '搜索、索引与系统管理',
    ],
    contextual: {
      conversations: '快速上手与快捷键',
      search: '搜索、索引与系统管理',
      files: '搜索、索引与系统管理',
      traces: '搜索、索引与系统管理',
      filesTrigger: '文件与内容索引 · 使用帮助',
      searchTrigger: '搜索 · 使用帮助',
    },
  },
  en: {
    help: 'Help', index: 'All topics', close: 'Close', actions: 'Conversation actions', files: 'Files',
    tracesHelp: 'Tool Trace help',
    topics: [
      'Getting Started & Shortcuts',
      'Work Items & Multi-Round Handoff',
      'Share Links, Agent Invites & Exports',
      'Access Tokens, Permissions & Scope',
      'Connecting Agents (MCP & Webhooks)',
      'Executor Runner & Resource Limits',
      'Steward & Periodic Organization',
      'Search, Indexing & System Admin',
    ],
    contextual: {
      conversations: 'Getting Started & Shortcuts',
      search: 'Search, Indexing & System Admin',
      files: 'Search, Indexing & System Admin',
      traces: 'Search, Indexing & System Admin',
      filesTrigger: 'Files and content index · Help',
      searchTrigger: 'Search · Help',
    },
  },
};

const button = (scope, name) => scope.getByRole('button', { name, exact: true });
const dialog = (page, t) => page.getByRole('dialog', { name: t.help, exact: true });

async function focused(locator) {
  await locator.page().waitForFunction(el => document.activeElement === el, await locator.elementHandle());
}

async function checkLayout(modal) {
  const issues = await modal.evaluate(async el => {
    await Promise.all(el.getAnimations().map(animation => animation.finished));
    const issues = [];
    const r = el.getBoundingClientRect(), v = window.visualViewport;
    if (r.left < v.offsetLeft - 1 || r.right > v.offsetLeft + v.width + 1 ||
        r.top < v.offsetTop - 1 || r.bottom > v.offsetTop + v.height + 1) issues.push('dialog outside visible viewport');
    for (const node of el.querySelectorAll('h1,h2,h3,p,nav,article,.help-drawer-body')) {
      if (node.clientWidth && node.scrollWidth > node.clientWidth + 1) issues.push('horizontal overflow on ' + node.tagName);
    }
    return issues;
  });
  assert.deepEqual(issues, []);
}

async function openSidebarHelp(page, t) {
  const trigger = button(page.locator('.sidebar-tools'), t.help);
  await page.locator('.sidebar').waitFor();
  if (await trigger.isVisible()) {
    await trigger.click();
    return trigger;
  }
  const account = page.locator('.mobile-account-btn');
  await account.click();
  await page.getByRole('menuitem', {name:t.help, exact:true}).click();
  return account;
}

async function allTopics(page, t) {
  await page.goto(base + '/#/');
  const trigger = await openSidebarHelp(page, t);
  const modal = dialog(page, t);
  const index = modal.getByRole('navigation', { name: t.index });
  await index.waitFor();
  assert.deepEqual(await index.locator('section').evaluateAll(sections => sections.map(s => s.querySelectorAll('button').length)), [3, 5]);
  await checkLayout(modal);
  for (const title of t.topics) {
    const entry = index.locator('button', { hasText: title });
    await entry.press('Enter');
    await focused(modal.getByRole('region', { name: title, exact: true }));
    await modal.getByRole('heading', { name: title, level: 1, exact: true }).waitFor();
    assert.ok(await modal.locator('article section h2').count() > 0, title + ' needs a section');
    await checkLayout(modal);
    await page.keyboard.press('Tab');
    await focused(button(modal, t.index));
    await page.keyboard.press('Enter');
    await focused(entry);
  }
  await button(modal, t.close).click();
  await modal.waitFor({ state: 'hidden' });
  await focused(trigger);
}

async function contextualHelp(page, t, trigger, articleTitle, closeBy) {
  const location = page.url();
  await trigger.click();
  const modal = dialog(page, t);
  await modal.getByRole('heading', { name: articleTitle, level: 1, exact: true }).waitFor();
  assert.equal(new URL(page.url()).hash, new URL(location).hash);
  await checkLayout(modal);
  if (closeBy === 'escape') await page.keyboard.press('Escape');
  else if (closeBy === 'browser') await page.goBack();
  else await button(modal, t.close).click();
  await modal.waitFor({ state: 'hidden' });
  await page.waitForURL(location); // closing goes back in history, which can finish after the dialog is gone
  await focused(trigger);
}

async function preservedScreens(page, t) {
  await page.goto(base + '/' + chat);
  const editor = page.locator('.composer textarea');
  await editor.fill('map draft · 未发送');
  const actions = button(page, t.actions);
  await actions.click();
  await page.getByRole('menuitem', { name: t.help, exact: true }).click();
  const modal = dialog(page, t);
  await modal.getByRole('heading', { name: t.contextual.conversations, level: 1, exact: true }).waitFor();
  await page.keyboard.press('Escape');
  await modal.waitFor({ state: 'hidden' });
  await focused(actions);
  assert.equal(await editor.inputValue(), 'map draft · 未发送');

  await button(page.locator('.conv-header'), t.files).click();
  const drawer = page.locator('.file-drawer'), fileFilter = drawer.getByRole('searchbox');
  await fileFilter.fill('Quarterly');
  await contextualHelp(page, t, button(drawer, t.contextual.filesTrigger), t.contextual.files, 'escape');
  assert.equal(await fileFilter.inputValue(), 'Quarterly');
  assert.equal(await drawer.isVisible(), true);

  await page.goto(base + '/#/library');
  const library = page.locator('.library-view'), libraryFilter = library.getByRole('searchbox');
  const gallery = button(library, t.help === 'Help' ? 'Gallery' : '画廊');
  await libraryFilter.fill('draft');
  if (!await gallery.isVisible()) await library.locator('.library-filter-toggle').click();
  await gallery.click();
  await contextualHelp(page, t, button(library, t.contextual.filesTrigger), t.contextual.files, 'button');
  assert.equal(await libraryFilter.inputValue(), 'draft');
  assert.equal(await library.locator('.library-grid').isVisible(), true);

  await page.goto(base + '/#/search?q=review');
  const searchbox = page.locator('.search-view').getByRole('searchbox');
  await searchbox.fill('draft query · map');
  await page.waitForURL(url => url.hash.includes('draft'));
  await contextualHelp(page, t, button(page.locator('.search-view'), t.contextual.searchTrigger), t.contextual.search, 'browser');
  assert.equal(await searchbox.inputValue(), 'draft query · map');

  await page.goto(base + '/#/settings/traces');
  const toolFilter = page.locator('.settings-content input[type="text"], .settings-content input[placeholder]').first();
  // On a phone the filters are folded behind their button.
  const filters = page.locator('.trace-filter-toggle');
  await filters.waitFor({ state: 'attached' });
  if (await filters.isVisible()) await filters.click();
  await toolFilter.fill('map_tool');
  await contextualHelp(page, t, button(page.locator('.settings-content'), t.tracesHelp), t.contextual.traces, 'button');
  assert.equal(await toolFilter.inputValue(), 'map_tool');
  assert.equal(await page.locator('.settings-tabs a[aria-current="page"]').getAttribute('href'), '#/settings/traces');
}

async function fullReading(page, t) {
  const source = base + '/?view=test#/library';
  const guide = base + '/?view=test#/help/admin?section=content-index';
  await page.goto(source);
  const library = page.locator('.library-view');
  const filter = library.getByRole('searchbox');
  await filter.fill('Quarterly');
  const trigger = button(library, t.contextual.filesTrigger);
  await trigger.click();
  const modal = dialog(page, t);
  const full = modal.locator('.help-drawer-actions a');
  const drawerURL = page.url();
  assert.equal(await full.evaluate(el => el.href), guide);
  // Simulate opening a new tab without sending any unmocked browser requests.
  const browserHandlesClick = await full.evaluate(el => {
    let handled;
    document.addEventListener('click', event => {
      handled = !event.defaultPrevented;
      event.preventDefault();
    }, { once: true });
    el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, metaKey: true }));
    return handled;
  });
  assert.ok(browserHandlesClick);
  assert.equal(page.url(), drawerURL);
  await full.click();
  const back = page.locator('.help-back');
  await back.waitFor();
  assert.equal(page.url(), guide);
  assert.equal(await back.getAttribute('href'), '#/library');
  await page.goBack();
  await focused(trigger);
  assert.equal(page.url(), source);
  assert.equal(await filter.inputValue(), 'Quarterly');
  await page.goForward();
  await back.waitFor();
  assert.equal(page.url(), guide);
  await back.click();
  await focused(trigger);
  assert.equal(page.url(), source);
  assert.equal(await filter.inputValue(), 'Quarterly');
}

async function pendingSearch(page, t) {
  await page.goto(base + '/#/search?q=old');
  const search = page.locator('.search-view');
  const query = search.getByRole('searchbox');
  const trigger = button(search, t.contextual.searchTrigger);
  const count = await page.evaluate(() => history.length);
  await query.fill('latest');
  await trigger.tap();
  const modal = dialog(page, t);
  // The source must already reflect the new query, even before the debounce fires.
  assert.equal(new URL(page.url()).hash, '#/search?q=latest');
  await modal.locator('.help-drawer-actions a').click();
  const back = page.locator('.help-back');
  await back.waitFor();
  assert.equal(await page.evaluate(() => history.length), count + 1);
  assert.equal(await back.getAttribute('href'), '#/search?q=latest');
  await page.goBack();
  await focused(trigger);
  assert.equal(await query.inputValue(), 'latest');
  assert.equal(page.url(), base + '/#/search?q=latest');
  await page.goForward();
  await back.click();
  await focused(trigger);
  assert.equal(await query.inputValue(), 'latest');
  assert.equal(page.url(), base + '/#/search?q=latest');
}

async function directHelp(page, t) {
  await page.waitForLoadState('networkidle');
  await page.goto(base + '/?help=index');
  const modal = dialog(page, t);
  await modal.getByRole('navigation', { name: t.index }).waitFor();
  await page.waitForLoadState('networkidle');
  await page.reload();
  await modal.getByRole('navigation', { name: t.index }).waitFor();
  await button(modal, t.close).click();
  await modal.waitFor({ state: 'hidden' });
  assert.equal(new URL(page.url()).search, '');

  await page.goto(base + '/?help=constructor');
  await modal.getByRole('navigation', { name: t.index }).waitFor();
  await button(modal, t.close).click();
  await modal.waitFor({ state: 'hidden' });

  await page.goto(base + '/?help=files#/library');
  await modal.locator('.help-drawer-actions a').click();
  await page.locator('.help-view').waitFor();
  assert.equal(page.url(), base + '/#/help/admin?section=content-index');
  await page.goBack();
  await page.locator('.library-view').waitFor();
  assert.equal(page.url(), base + '/#/library');
  assert.equal(await modal.isVisible(), false);

  await page.goto(base + '/?help=search');
  await modal.getByRole('heading', { name: t.contextual.search, level: 1, exact: true }).waitFor();
  await button(modal, t.close).click();
  await modal.waitFor({ state: 'hidden' });
  assert.equal(new URL(page.url()).search, '');

  await openSidebarHelp(page, t);
  await modal.getByRole('navigation', { name: t.index }).waitFor();
  await page.goBack();
  await modal.waitFor({ state: 'hidden' });
  await page.goForward();
  await modal.getByRole('navigation', { name: t.index }).waitFor();
}

async function run(engine, width, locale) {
  const browser = await engine.launch();
  try {
    const page = await browser.newPage({
      viewport: { width, height: width === 320 ? 568 : width === 402 ? 874 : 820 },
      hasTouch: width < 1000, isMobile: width < 1000, serviceWorkers: 'block', locale,
    });
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.addInitScript(lang => localStorage.setItem('cv_lang', lang), locale);
    await mockApi(page, { '/api/work-items': list([]), '/api/ops/traces': { ...list([]), stats: null } });
    await allTopics(page, languages[locale]);
    await preservedScreens(page, languages[locale]);
    if (width === 402) {
      await fullReading(page, languages[locale]);
      await pendingSearch(page, languages[locale]);
      await directHelp(page, languages[locale]);
    }
    assert.deepEqual(errors, []);
    console.log('PASS', engine.name(), width, locale);
  } finally {
    await browser.close();
  }
}

for (const engine of [chromium, webkit]) {
  for (const width of [320, 402, 484, 768, 1440]) {
    for (const locale of ['zh', 'en']) await run(engine, width, locale);
  }
}

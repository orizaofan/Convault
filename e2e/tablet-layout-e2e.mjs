// BASE_URL=http://127.0.0.1:5173 node e2e/tablet-layout-e2e.mjs
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { conversation, list, mockApi } from './conversation-fixture.mjs';

const base = process.env.BASE_URL ?? 'http://127.0.0.1:5173';

async function assertReachable(control) {
  assert.ok(await control.evaluate(el => {
    const r = el.getBoundingClientRect();
    const vv = visualViewport;
    return r.width > 0 && r.height > 0 && r.left >= vv.offsetLeft - 1 && r.right <= vv.offsetLeft + vv.width + 1 &&
      r.top >= vv.offsetTop - 1 && r.bottom <= vv.offsetTop + vv.height + 1 &&
      el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
  }), String(control));
}

// Playwright simulates the keyboard's visible rectangle and Safari's pan; the layout viewport keeps its size.
async function setKeyboardGeometry(page, height, offsetTop, scale = 1) {
  await page.evaluate(({ height, offsetTop, scale }) => {
    for (const [name, value] of Object.entries({ height, offsetTop, scale })) {
      Object.defineProperty(visualViewport, name, { configurable: true, value });
    }
    visualViewport.dispatchEvent(new Event('resize'));
    visualViewport.dispatchEvent(new Event('scroll'));
  }, { height, offsetTop, scale });
}

async function tablet(page, openHeight) {
  await page.goto(base + '/#/c/' + conversation.id);
  const filter = page.locator('.sidebar input[type=search]');
  const editor = page.locator('.composer textarea');
  await editor.waitFor();
  assert.match(await page.locator('meta[name=viewport]').getAttribute('content'), /interactive-widget=resizes-visual/);
  for (const query of ['a39f'.repeat(32), '中文'.repeat(450)]) {
    await filter.fill(query);
    const link = page.locator('.search-all');
    const result = await link.evaluate(el => ({
      query: new URLSearchParams(el.hash.split('?')[1]).get('q'),
      lines: el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight),
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    }));
    assert.equal(result.query, query);
    assert.ok(result.lines <= 2.01 && result.overflow <= 1, JSON.stringify(result));
    await assertReachable(page.getByRole('button',{name:/^账户：/}));
  }

  await setKeyboardGeometry(page, openHeight, 32);
  await assertReachable(filter);
  assert.ok(await filter.evaluate(el => el === document.activeElement));
  await editor.fill('多行草稿\n'.repeat(15));
  await assertReachable(editor);
  await assertReachable(page.locator('.composer .send'));
  assert.ok(await editor.evaluate(el => el === document.activeElement));

  await setKeyboardGeometry(page, openHeight / 2, 64, 2);
  assert.ok(await page.locator('#root').evaluate(el =>
    !el.style.getPropertyValue('--viewport-height') && !el.style.getPropertyValue('--viewport-top')));
  await page.evaluate(() => {
    for (const name of ['height', 'offsetTop', 'scale']) delete visualViewport[name];
    visualViewport.dispatchEvent(new Event('resize'));
  });
  await assertReachable(page.locator('.composer .send'));
  assert.equal(await editor.inputValue(), '多行草稿\n'.repeat(15));
}

async function switchPointer(page) {
  await page.goto(base + '/#/c/' + conversation.id);
  const editor = page.locator('.composer textarea');
  await editor.waitFor();
  await editor.fill('same draft');
  const placeholder = await editor.getAttribute('placeholder');
  assert.notEqual(placeholder, '发消息');
  const session = await page.context().newCDPSession(page);
  await session.send('Emulation.setTouchEmulationEnabled', { enabled: true });
  await page.locator('.sidebar').waitFor({ state: 'hidden' });
  await page.waitForFunction(() => document.querySelector('.composer textarea')?.placeholder === '发消息');
  assert.ok(await editor.evaluate(el => el === document.activeElement));
  await session.send('Emulation.setTouchEmulationEnabled', { enabled: false });
  await page.locator('.sidebar').waitFor();
  await page.waitForFunction(text => document.querySelector('.composer textarea')?.placeholder === text, placeholder);
  assert.equal(await editor.inputValue(), 'same draft');
}

async function resizeWhileFiltering(page) {
  const filter = page.locator('.sidebar input[type=search]');
  const editor = page.locator('.composer textarea');
  const full = page.viewportSize();
  const compact = full.width === 1024 ? { width: 1024, height: 480 } : { width: 700, height: 900 };
  const route = page.url();
  const historyLength = await page.evaluate(() => history.length);
  await filter.fill('Quarterly');
  await page.setViewportSize(compact);
  await page.locator('.main').waitFor({ state: 'hidden' });
  await assertReachable(filter);
  assert.ok(await filter.evaluate(el => el === document.activeElement));
  await page.keyboard.type('P');
  assert.equal(await filter.inputValue(), 'QuarterlyP');
  await page.setViewportSize(full);
  await editor.waitFor();
  assert.ok(await filter.evaluate(el => el === document.activeElement));
  await page.setViewportSize(compact);
  await page.locator('.sidebar .conv-item').click(); // choose the same conversation
  await editor.waitFor();
  await page.locator('.sidebar').waitFor({ state: 'hidden' });
  assert.equal(await editor.inputValue(), '多行草稿\n'.repeat(15));
  assert.equal(page.url(), route);
  assert.equal(await page.evaluate(() => history.length), historyLength);

  // Re-selecting the current conversation from the command palette also has no hashchange.
  await page.setViewportSize(full);
  await filter.click();
  await page.setViewportSize(compact);
  await page.keyboard.press('Control+k');
  await page.getByRole('combobox').waitFor();
  await page.keyboard.press('Escape');
  assert.ok(await filter.evaluate(el => el === document.activeElement));
  // A dialog can also take focus before the one-column transition, and span several resizes.
  await page.setViewportSize(full);
  await page.keyboard.press('Control+k');
  await page.waitForFunction(() => document.activeElement?.classList.contains('cmd-input'));
  for (const size of [compact, full, compact]) await page.setViewportSize(size);
  await page.keyboard.press('Escape');
  await page.locator('.cmd-palette').waitFor({ state: 'hidden' });
  await assertReachable(filter);
  assert.ok(await filter.evaluate(el => el === document.activeElement));
  await page.keyboard.press('Control+k');
  await page.getByRole('option', { name: /QuarterlyPlanning/ }).click();
  await editor.waitFor();
  assert.equal(await editor.inputValue(), '多行草稿\n'.repeat(15));
  assert.equal(await page.evaluate(() => history.length), historyLength);

  await page.setViewportSize(full);
  await filter.click();
  assert.ok(await filter.evaluate(el => el === document.activeElement));
  await page.setViewportSize(compact);
  await page.getByRole('button',{name:/^账户：/}).click();
  await page.getByRole('menuitem', { name: '全部文件' }).click();
  await page.locator('.library-head').waitFor();
  await page.locator('.sidebar').waitFor({ state: 'hidden' });

  // The search-result link and the new-conversation button use different navigation paths.
  await page.setViewportSize(full);
  await filter.fill('Quarterly');
  await page.setViewportSize(compact);
  await page.locator('.search-all').click();
  await page.locator('.search-input').waitFor();
  assert.equal(await page.locator('.search-input').inputValue(), 'Quarterly');
  await page.setViewportSize(full);
  await filter.click();
  await page.setViewportSize(compact);
  await page.locator('.new-conv-head').click();
  await page.locator('.new-conv-title').waitFor();

  // Browser Back keeps the focused sidebar input when both panes are visible.
  await page.setViewportSize(full);
  await page.getByRole('button',{name:/^账户：/}).click();
  await page.getByRole('menuitem', { name: '全部文件' }).click();
  await page.locator('.library-head').waitFor();
  await page.locator('.sidebar .conv-item').click();
  await editor.waitFor();
  await filter.fill('Quarter');
  await page.goBack();
  await page.locator('.library-head').waitFor();
  await page.keyboard.type('ly');
  await page.setViewportSize(compact);
  await assertReachable(filter);
  assert.ok(await filter.evaluate(el => el === document.activeElement));
  assert.equal(await filter.inputValue(), 'Quarterly');
}

async function shortKeyboard(page) {
  await page.setViewportSize({ width: 844, height: 390 });
  await page.goto(base + '/#/');
  // The row is replaced once the app has followed the resize to the phone layout.
  await page.locator('.phone-row').first().waitFor();
  const filter = page.locator('.sidebar input[type=search]');
  await filter.fill('Quarterly');
  await setKeyboardGeometry(page, 168, 30);
  await assertReachable(filter);
  const conversationLink = page.locator('.sidebar .conv-item');
  await conversationLink.scrollIntoViewIfNeeded();
  await assertReachable(conversationLink);
  const account = page.getByRole('button',{name:/^账户：/});
  await account.scrollIntoViewIfNeeded();
  await assertReachable(account);
  await account.click();
  await page.getByRole('menuitem', { name: '全部文件' }).click();
  await page.locator('.library-head').waitFor();
}

async function tabletSafeArea(page) {
  await page.goto(base + '/#/c/' + conversation.id);
  const session = await page.context().newCDPSession(page);
  const insets = { top: 24, bottom: 20, left: 16, right: 16 };
  await session.send('Emulation.setSafeAreaInsetsOverride', { insets });
  for (const selector of ['.sidebar-tools a', '.account-row', '.composer .send']) {
    const control = page.locator(selector);
    await control.waitFor();
    await assertReachable(control);
    const r = await control.boundingBox();
    const { width, height } = page.viewportSize();
    assert.ok(r.y >= insets.top && r.y + r.height <= height - insets.bottom &&
      r.x >= insets.left && r.x + r.width <= width - insets.right, selector);
  }
  const sidebar = await page.locator('.sidebar').boundingBox();
  const handle = await page.locator('.layout > .resizer').boundingBox();
  assert.ok(Math.abs(handle.x + handle.width / 2 - (sidebar.x + sidebar.width)) < 1);
}

async function readableLabels(browser) {
  const page = await browser.newPage({ viewport: { width: 768, height: 1024 }, locale: 'en-US', serviceWorkers: 'block' });
  try {
    const conv = { ...conversation, title: '设计走查记录' };
    const work = { work_item_id: 'visual-task', title: 'Review the handover', status: 'in_progress',
      conversation_id: conv.id, conversation_title: conv.title, executor: null, updated_at: conv.updated_at,
      outstanding_inputs: 0, phase: { code: 'needs_answer' }, action: 'answer' };
    const tokens = ['2026', 'Archive'].map(id => ({
      id, name: 'IntegrationReadinessReviewAndApprovalAgent_' + id,
      active: true, permissions: ['read'], conversations: [], all_but_private: false,
    }));
    await mockApi(page, { '/api/conversations': list([conv]), '/api/tokens': list(tokens),
      '/api/work-items/continue': { sections: [{ key: 'needs_you', items: [work] }], attention: 1 } });
    await page.goto(base + '/#/');
    const title = page.locator('.sidebar .conv-title').first();
    assert.ok(await title.evaluate(el => el.scrollWidth <= el.clientWidth), 'a short title fits beside the other sidebar content');
    await page.getByRole('button', { name: 'Tasks', exact: false }).click();
    const chip = page.locator('.sidebar .work-status').first();
    assert.ok(await chip.evaluate(el => el.getBoundingClientRect().right <= el.closest('.work-item-row').getBoundingClientRect().right + 1),
      'the full task status is inside the sidebar');
    await page.setViewportSize({ width: 320, height: 780 });
    await page.goto(base + '/#/new');
    await page.locator('.new-conv-agents > summary').click();
    for (const token of tokens) {
      assert.ok(await page.getByRole('checkbox', { name: token.name, exact: false }).isVisible());
      const name = page.locator('.new-conv-agent-name').filter({ hasText: token.name });
      await name.waitFor();
      assert.ok(await name.evaluate(el => {
        const range = document.createRange();
        range.selectNodeContents(el);
        const box = el.getBoundingClientRect();
        return [...range.getClientRects()].every(rect => rect.left >= box.left - 1 && rect.right <= box.right + 1);
      }), 'the identifying suffix must be visible in a narrow grant selector');
    }
  } finally {
    await page.close();
  }
}

for (const engine of [webkit, chromium]) {
  const browser = await engine.launch();
  try {
    await readableLabels(browser);
    console.log('PASS', engine.name(), 'sidebar labels and full agent names');
    for (const [width, height, openHeight] of [[768, 1024, 664], [1024, 768, 428]]) {
      const page = await browser.newPage({ viewport: { width, height }, isMobile: true, hasTouch: true, locale: 'zh-CN', serviceWorkers: 'block' });
      await mockApi(page);
      await tablet(page, openHeight);
      await resizeWhileFiltering(page);
      if (engine === chromium && width === 1024) {
        await page.setViewportSize({ width, height });
        await tabletSafeArea(page);
      }
      await shortKeyboard(page);
      console.log('PASS', engine.name(), width, height, 'filter navigation, viewport geometry and keyboard scrolling');
      await page.close();
    }
    if (engine === chromium) {
      const page = await browser.newPage({ viewport: { width: 844, height: 390 }, locale: 'zh-CN', serviceWorkers: 'block' });
      await mockApi(page);
      await switchPointer(page);
      console.log('PASS', engine.name(), 'primary pointer switch at fixed size');
    }
  } finally {
    await browser.close();
  }
}

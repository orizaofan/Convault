// Start the local frontend, then run: BASE_URL=http://127.0.0.1:5173 node phone-layout-e2e.mjs
// All API responses are synthetic. The device profiles simulate browser geometry and touch.
import assert from 'node:assert/strict';
import { chromium, devices, webkit } from 'playwright';
import { conversation, conversationResponses, file, list, message, mockApi, prefix } from './conversation-fixture.mjs';

const base = process.env.BASE_URL ?? 'http://127.0.0.1:5173';
const safeAreas = new WeakMap();
// The document can have no overflow while an ancestor clips a control, or a fixed sibling covers it.
async function onScreen(locator, { scroll = false, hitTest = true } = {}) {
  await locator.waitFor({ state: 'visible' });
  if (scroll) await locator.scrollIntoViewIfNeeded();
  const problem = await locator.evaluate((el, { hitTest, insets }) => {
    const r = el.getBoundingClientRect();
    const viewport = window.visualViewport;
    const x = viewport.offsetLeft, y = viewport.offsetTop;
    if (r.left < x + insets.left - 1 || r.right > x + viewport.width - insets.right + 1 ||
        r.top < y + insets.top - 1 || r.bottom > y + viewport.height - insets.bottom + 1) {
      return 'outside viewport: ' + JSON.stringify(r);
    }
    if (hitTest) {
      for (const fraction of [0.1, 0.5, 0.9]) {
        const hit = document.elementFromPoint(r.left + r.width * fraction, r.top + r.height / 2);
        if (!el.contains(hit)) return 'clipped or covered by ' + hit?.outerHTML.slice(0, 120);
      }
    }
    return null;
  }, { hitTest, insets: safeAreas.get(locator.page()) ?? { top: 0, right: 0, bottom: 0, left: 0 } });
  if (problem) throw new Error(locator + ': ' + problem);
}

async function conversationFlow(page, phone) {
  await page.goto(base + '/#/');
  await page.locator('.conv-item').click();
  await page.locator('.msg').waitFor();
  assert.equal(await page.locator('.sidebar').isVisible(), !phone);
  const editor = page.locator('.composer textarea');
  await editor.fill('draft for a small screen');
  await onScreen(editor);
  await onScreen(page.locator('.composer .send'));
  await page.keyboard.press('Control+k');
  const paletteInput = page.locator('.cmd-input');
  await paletteInput.waitFor();
  await page.keyboard.type('quarterly');
  assert.equal(await paletteInput.inputValue(), 'quarterly');
  await page.keyboard.press('Escape');
  await paletteInput.waitFor({ state: 'hidden' });
  assert.ok(await editor.evaluate(el => document.activeElement === el));
  assert.equal(await editor.inputValue(), 'draft for a small screen');
  const download = page.locator('.msg .download-btn');
  await onScreen(download, { scroll: true });

  await page.getByRole('button', { name: '会话操作' }).click();
  const menu = page.getByRole('menu', { name: '会话操作' });
  await onScreen(menu, { hitTest: false });
  const lastItem = menu.getByRole('menuitem', { name: '删除会话' });
  await onScreen(lastItem, { scroll: true });
  await lastItem.click();
  const dialog = page.getByRole('alertdialog');
  await onScreen(dialog, { hitTest: false });
  await onScreen(dialog.locator('.dialog-cancel'), { scroll: true });
  await dialog.locator('.dialog-cancel').click();
  assert.equal(await editor.inputValue(), 'draft for a small screen');

  const more = page.getByRole('button', { name: '消息 #1 的更多操作' });
  if (!phone) await page.locator('.msg').hover();
  else await page.locator('.msg-text').first().tap();
  await onScreen(more, { scroll: true });
  await more.click();
  const messageMenu = page.getByRole('menu', { name: '消息 #1 的更多操作' });
  await onScreen(messageMenu, { hitTest: false });
  const actions = messageMenu.getByRole('menuitem');
  const cancel = page.locator('.menu-sheet .menu-cancel');
  if (phone) {
    await onScreen(cancel);
    assert.ok(await actions.count() >= 10);
    const [first, second] = await Promise.all([actions.first().boundingBox(), actions.nth(1).boundingBox()]);
    assert.ok(first.height >= 44 && first.y === second.y && second.x > first.x);
    assert.ok(await messageMenu.evaluate(el => el.scrollWidth <= el.clientWidth));
    const remove = messageMenu.getByRole('menuitem', { name: '删除整条消息' });
    await onScreen(remove, { scroll: true });
    assert.ok((await remove.boundingBox()).width > first.width);
    await onScreen(cancel);
    await cancel.tap();
    await messageMenu.waitFor({ state: 'hidden' });
    await more.tap();
    await onScreen(cancel);
    await page.goBack();
    await messageMenu.waitFor({ state: 'hidden' });
    assert.equal(await editor.inputValue(), 'draft for a small screen');
    await more.tap();
  } else {
    assert.equal(await cancel.count(), 0);
  }
  await onScreen(actions.last(), { scroll: true });
  await page.keyboard.press('Escape');

  await page.getByRole('button', { name: '文件', exact: true }).click();
  await page.locator('.file-row').waitFor();
  const close = page.getByRole('button', { name: '关闭文件列表' });
  await onScreen(close);
  await close.click();
  await onScreen(editor);
}

async function phonePages(page) {
  await page.goto(base + '/#/');
  await page.locator('.mobile-account-btn').click();
  const account = page.getByRole('menu');
  await onScreen(account, { hitTest: false });
  await account.getByRole('menuitem', { name: '全部文件' }).click();
  await page.locator('.library-row').first().waitFor();
  await onScreen(page.locator('.library-actions a[download]').first(), { scroll: true });
  // A wide landscape phone has room for every control.
  if (await page.locator('.library-filter-toggle').isVisible()) await page.locator('.library-filter-toggle').click();
  await page.getByRole('button', { name: '画廊' }).click();
  await page.locator('.library-card-name').first().click();
  await page.locator('.text-preview').waitFor();
  const canvas = await page.locator('.viewer-canvas.text').boundingBox();
  const steps = page.locator('.viewer-step');
  assert.equal(await steps.count(), 2);
  for (const step of await steps.all()) {
    await onScreen(step);
    const r = await step.boundingBox();
    assert.ok(r.y + r.height <= canvas.y + 1 || r.x + r.width <= canvas.x || r.x >= canvas.x + canvas.width || r.y >= canvas.y + canvas.height,
      'file navigation overlaps the document');
  }
  const close = page.getByRole('button', { name: '关闭预览' });
  await onScreen(close);
  await close.click();
  await page.locator('.library-head .mobile-back').click();
  await page.locator('.sidebar .new-conv-head').click();
  await page.locator('.new-conv-title').fill('new title');
  await onScreen(page.locator('.new-page-body .btn.primary'), { scroll: true });
  await page.locator('.new-page-body a.btn').click();
  await page.locator('.conv-item').click();
  await page.getByRole('button', {name:'会话操作'}).click();
  await page.getByRole('menuitem', {name:'在此会话中搜索'}).click();
  await page.locator('.search-input').fill('Quarterly');
  await page.locator('.search-input').press('Enter');
  await page.locator('.result-list .result').first().waitFor();
  await page.locator('.filters-toggle').click();
  await onScreen(page.getByLabel('搜索范围'), { scroll: true });
  await onScreen(page.getByLabel('结束日期'), { scroll: true });
  await page.goto(base + '/#/settings/account');
  const title = page.locator('.cv-settings-title');
  await onScreen(title);
  await title.click();
  const tabs = page.locator('.settings-tabs');
  await tabs.waitFor();
  assert.equal(await tabs.evaluate(el => getComputedStyle(el).flexDirection), 'column');
  const lineHeight = await tabs.locator('a').first().evaluate(el => el.getBoundingClientRect().height);
  assert.ok(lineHeight < 60, 'settings navigation should fit labels on one line');
  await onScreen(tabs.locator('.active'), { scroll: true });
  await page.goBack();
  await tabs.waitFor({ state: 'hidden' });
  await onScreen(title);
}

// Playwright does not open the native iOS keyboard. Send its visual-viewport geometry changes
// while leaving the layout viewport alone, including the pan that follows focusing a field.
async function keyboardGeometry(page) {
  const editor = page.locator('.composer textarea');
  const quotes = Array.from({ length: 4 }, (_, i) => ({ ...message, seq: i + 1, id: 'quote-' + i, attachments: [] }));
  await page.route('**' + prefix + '/messages?limit=*', route => route.fulfill({ json: list(quotes) }));
  await page.goto(base + '/#/c/' + conversation.id);
  await page.locator('#msg-1 .msg-text').tap();
  await page.getByRole('button', { name: '消息 #1 的更多操作' }).click();
  await page.getByRole('menuitem', { name: '多选消息…' }).click();
  for (const quote of quotes.slice(1)) await page.locator('#msg-' + quote.seq).click();
  await page.getByRole('button', { name: '批量引用' }).click();
  await page.getByRole('region', { name: '已引用的消息' }).waitFor();
  await editor.fill('a multi-line draft\n'.repeat(12));
  const settled = () => page.waitForFunction(() => {
    const r = document.getElementById('root').getBoundingClientRect();
    return Math.abs(r.height - visualViewport.height) < 1 && Math.abs(r.top - visualViewport.offsetTop) < 1;
  });
  await page.evaluate(() => {
    const height = Math.min(362, visualViewport.height - 100);
    Object.defineProperty(visualViewport, 'height', { configurable: true, value: height });
    visualViewport.dispatchEvent(new Event('resize'));
    Object.defineProperty(visualViewport, 'offsetTop', { configurable: true, value: 75 });
    visualViewport.dispatchEvent(new Event('scroll'));
  });
  await settled();
  await onScreen(editor);
  await onScreen(page.locator('.composer .send'));
  await onScreen(page.locator('.conversation .mobile-back'));
  assert.ok(await page.locator('.stream').evaluate(el => el.clientHeight >= 44), 'quoted messages should leave room to read');
  await page.evaluate(() => {
    Object.defineProperty(visualViewport, 'scale', { configurable: true, value: 1.5 });
    visualViewport.dispatchEvent(new Event('resize'));
    visualViewport.dispatchEvent(new Event('scroll'));
  });
  assert.ok(await page.locator('#root').evaluate(el => !el.style.getPropertyValue('--viewport-height') && !el.style.getPropertyValue('--viewport-top')),
    'pinch zoom should release the previous keyboard height and offset');
  await page.evaluate(() => {
    delete visualViewport.scale;
    delete visualViewport.height;
    delete visualViewport.offsetTop;
    visualViewport.dispatchEvent(new Event('resize'));
  });
  await settled();
  await onScreen(editor);
}

async function overlayControls(page) {
  const rows = Array.from({ length: 25 }, (_, i) => ({
    ...message, id: 'row-' + i, seq: i + 1, text: 'short row', attachments: [],
  }));
  await page.goto(base + '/#/');
  await page.locator('.sidebar .conv-item').waitFor();
  await page.route('**' + prefix + '/messages?limit=*', r => r.fulfill({ json: list(rows) }));
  await page.goto(base + '/#/c/' + conversation.id);
  const more = page.getByRole('button', { name: '消息 #12 的更多操作' });
  await page.locator('#msg-12 .msg-text').tap();
  await more.click();
  const menu = page.getByRole('menu');
  await menu.waitFor();
  await more.evaluate(button => {
    const stream = button.closest('.stream');
    stream.scrollTop += button.getBoundingClientRect().bottom - stream.getBoundingClientRect().top + 3;
  });
  await menu.waitFor({ state: 'hidden' });
  const position = await more.boundingBox();
  assert.ok(position && position.y + position.height >= 0, 'trigger is clipped by its scroller, inside the window');

  await page.locator('#msg-12 .msg-text').scrollIntoViewIfNeeded();
  if (!await page.locator('#msg-12.actions-open').count()) await page.locator('#msg-12 .msg-text').tap();
  await more.click();
  await page.getByRole('menuitem', { name: '多选消息…' }).click();
  const opener = page.locator('.select-bar').getByRole('button', { name: '更多操作' });
  await opener.click();
  await page.getByRole('menuitem', { name: '分享所选…' }).click();
  const dialog = page.getByRole('dialog', { name: '分享所选消息' });
  await dialog.waitFor();
  assert.ok(await dialog.evaluate(el => el.contains(document.activeElement)));
  for (let i = 0; i < 8; i++) {
    await page.keyboard.press(i === 0 ? 'Shift+Tab' : 'Tab');
    assert.ok(await dialog.evaluate(el => el.contains(document.activeElement)), 'Tab must remain in share dialog');
  }
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  assert.ok(await opener.evaluate(el => el === document.activeElement));
}

async function locateViewedFile(page) {
  const other = { ...conversation, id: 'conv_other', title: 'Other notes', last_seq: 12 };
  const next = { ...file, id: 'att_next', conversation_id: other.id, conversation_title: other.title,
    original_name: 'other-notes.txt', message_id: 'msg_other', message_seq: 12 };
  const source = { ...message, id: next.message_id, seq: next.message_seq, conversation_id: other.id, attachments: [next] };
  await mockApi(page, {
    ...conversationResponses(other, [source], [next]),
    '/api/conversations': list([conversation, other]),
    '/api/files': list([file, next]),
  });
  await page.route('**/api/attachments/att_next/revisions', r => r.fulfill({ json: {
    linked: false, latest_attachment_id: next.id,
    versions: [{ ...next, attachment_id: next.id, version: 1, available: true, role: 'original', seq: 12 }],
  } }));
  await page.route('**/api/attachments/att_next/text*', r => r.fulfill({ body: 'Second file', contentType: 'text/plain' }));
  await page.goto(base + '/#/library');
  // A wide landscape phone has room for every control.
  if (await page.locator('.library-filter-toggle').isVisible()) await page.locator('.library-filter-toggle').click();
  await page.getByRole('button', { name: '画廊' }).click();
  await page.locator('.library-card-name').first().click();
  await page.locator('.text-preview').waitFor();
  await page.getByRole('button', { name: '下一个' }).click();
  await page.getByRole('button', { name: '在会话中定位' }).click();
  await page.waitForURL('**/#/c/conv_other/m/12/a/att_next');
  await page.locator('#msg-12 #att-att_next.att-highlight').waitFor();
}

const iphone = devices['iPhone 17 Pro'];
const profiles = [
  ['Safari portrait', iphone],
  ['Safari landscape', devices['iPhone 17 Pro landscape']],
  ['full screen', { ...iphone, viewport: { width: 402, height: 874 } }, { top: 60, right: 0, bottom: 34, left: 0 }],
  ['full screen landscape', { ...iphone, viewport: { width: 874, height: 402 } }, { top: 0, right: 59, bottom: 21, left: 59 }],
  ['compact phone', { ...iphone, viewport: { width: 320, height: 568 } }],
  ['small phone', { ...iphone, viewport: { width: 360, height: 740 } }],
  ['desktop', { viewport: { width: 1280, height: 800 } }],
];
const errors = [];
for (const engine of [webkit, chromium]) {
  const browser = await engine.launch();
  try {
    for (const [label, options, insets] of profiles) {
      const context = await browser.newContext({ ...options, locale: 'zh-CN', serviceWorkers: 'block', reducedMotion: 'reduce' });
      try {
        const page = await context.newPage();
        page.setDefaultTimeout(5000);
        page.on('pageerror', e => errors.push(engine.name() + ' ' + label + ': ' + e.message));
        await mockApi(page);
        if (engine === chromium && insets) {
          const session = await context.newCDPSession(page);
          await session.send('Emulation.setSafeAreaInsetsOverride', { insets });
          safeAreas.set(page, insets);
        }
        await conversationFlow(page, !!options.isMobile);
        if (options.isMobile) await phonePages(page);
        if (label.startsWith('Safari')) await keyboardGeometry(page);
        if (label === 'Safari portrait') {
          await overlayControls(page);
          await locateViewedFile(page);
        }
        console.log('PASS', engine.name(), label);
      } catch (err) {
        errors.push(engine.name() + ' ' + label + ': ' + err.message);
      } finally {
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }
}
if (errors.length) throw new Error(errors.join('\n'));

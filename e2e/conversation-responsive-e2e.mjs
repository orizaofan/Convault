// BASE_URL=http://127.0.0.1:5173 node e2e/conversation-responsive-e2e.mjs
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { conversation, file, list, mockApi, prefix } from './conversation-fixture.mjs';

const base = process.env.BASE_URL ?? 'http://127.0.0.1:5173';
const phone = { width: 390, height: 844 };

async function focused(locator, { within = false } = {}) {
  await locator.evaluate((el, within) => new Promise((resolve, reject) => {
    const end = performance.now() + 2500;
    function check() {
      if (within ? el.contains(document.activeElement) : el === document.activeElement) resolve();
      else if (performance.now() > end) reject(new Error('Unexpected focus: ' + document.activeElement?.outerHTML.slice(0, 150)));
      else requestAnimationFrame(check);
    }
    check();
  }), within);
}

async function invalidConversation(page) {
  await page.route('**/api/conversations/missing**', route => route.fulfill({ status: 404, json: { detail: '会话不存在' } }));
  await page.goto(base + '/#/c/missing');
  await page.getByRole('alert').filter({ hasText: '无法加载会话' }).waitFor();
  await page.getByRole('link', { name: '返回会话列表' }).click();
  // A different device can remove a conversation while it is still listed in the sidebar.
  await page.route('**' + prefix, r => r.fulfill({ status: 404, json: { detail: '会话不存在' } }));
  await page.locator('.sidebar .conv-item').click();
  await page.getByRole('alert').filter({ hasText: '无法加载会话' }).waitFor();
  await page.getByRole('link', { name: '返回会话列表' }).press('Enter');
  await page.unroute('**' + prefix);
  await page.locator('.sidebar .conv-item').click();
  await page.locator('.msg').waitFor();
}

async function phoneDrawer(page) {
  const files = page.getByRole('button', { name: '文件', exact: true });
  const actions = page.getByRole('button', { name: '会话操作' });
  await files.click();
  const drawer = page.getByRole('dialog', { name: '会话文件' });
  const close = drawer.getByRole('button', { name: '关闭文件列表' });
  // A cold lazy import must take focus after it mounts.
  await focused(drawer, { within: true });
  const more = drawer.getByRole('button', { name: '更多文件操作' });
  await more.waitFor();
  await close.focus();
  await page.keyboard.press('Shift+Tab');
  await focused(more);
  await page.keyboard.press('Tab');
  await focused(close);

  const preview = drawer.getByRole('button', { name: '预览', exact: true });
  await preview.click();
  const viewer = page.locator('.viewer');
  await focused(viewer, { within: true });
  await page.keyboard.press('Tab');
  await focused(viewer, { within: true });
  await page.keyboard.press('Escape');
  await focused(preview);

  await more.click();
  await page.getByRole('menuitem', { name: '删除文件', exact: true }).click();
  const dialog = page.getByRole('alertdialog');
  await focused(dialog, { within: true });
  await page.keyboard.press('Shift+Tab');
  await focused(dialog, { within: true });
  await page.keyboard.press('Escape');
  await focused(more);
  await close.click();
  await focused(files);

  await actions.click();
  await page.getByRole('menuitem', { name: /^任务/ }).click();
  const work = page.getByRole('dialog', { name: '任务', exact: true });
  await focused(work, { within: true });
  const create = work.getByRole('button', { name: '新建任务', exact: true });
  const back = work.getByRole('button', { name: '返回任务列表' });
  await back.press('Enter'); // task shortcut opens the existing task before the list
  await create.press('Enter');
  await focused(work.getByRole('textbox', { name: '要做什么' }));
  await back.press('Enter');
  await focused(create);
  const row = work.getByRole('button', { name: /键盘复核任务/ });
  await row.press('Enter');
  await focused(back);
  const taskActions = work.getByRole('button', { name: '任务操作' });
  await taskActions.press('Enter');
  await page.getByRole('menuitem', { name: '取消任务' }).press('Enter');
  const cancelDialog = page.getByRole('alertdialog');
  await focused(cancelDialog.getByRole('button', { name: '保留任务', exact: true }));
  await cancelDialog.getByRole('button', { name: '确认取消任务', exact: true }).waitFor();
  await page.keyboard.press('Escape');
  await focused(taskActions);
  await back.press('Enter');
  await focused(row);
  await page.keyboard.press('Escape');
  await focused(actions);
}

async function missingFileMessage(page) {
  const pattern = '**' + prefix + '/files?**';
  const rows = Array.from({ length: 16 }, (_, i) => ({ ...file, id: 'stale-' + i, message_seq: i + 60 }));
  await page.route(pattern, r => r.fulfill({ json: list(rows) }));
  try {
    await page.getByRole('button', { name: '文件', exact: true }).click();
    const drawer = page.getByRole('dialog', { name: '会话文件' });
    const locate = drawer.locator('[data-attachment-id="stale-15"]').getByRole('button', { name: '更多文件操作' });
    await locate.scrollIntoViewIfNeeded();
    await locate.press('Enter');
    await page.getByRole('menuitem', { name: '定位消息', exact: true }).press('Enter');
    const alert = drawer.getByRole('alert').filter({ hasText: '没有找到消息 #75' });
    await alert.waitFor();
    assert.ok(await alert.evaluate(el => {
      const r = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
    }), 'The stale link notice must be visible in the scrolled drawer');
    await alert.getByRole('button', { name: '关闭提示' }).press('Enter');
    await focused(locate);
    await page.keyboard.press('Escape');
    await drawer.waitFor({ state: 'hidden' });
  } finally {
    await page.unroute(pattern);
  }
}

async function rotateOpenDrawer(page) {
  const files = page.getByRole('button', { name: '文件', exact: true });
  await files.click();
  const drawer = page.locator('.file-drawer');
  await focused(drawer, { within: true });
  await page.setViewportSize({ width: 820, height: 1180 });
  await page.waitForFunction(() => !document.querySelector('.file-drawer').hasAttribute('aria-modal'));
  // In two columns the editor remains available. Narrowing the window moves focus back inside.
  const editor = page.locator('.composer textarea');
  await editor.fill('跨尺寸草稿');
  await focused(editor);
  await page.setViewportSize({ width: 844, height: 390 });
  await focused(page.getByRole('dialog', { name: '会话文件' }), { within: true });
  await page.keyboard.press('Escape');
  await focused(files);
  assert.equal(await editor.inputValue(), '跨尺寸草稿');
}

async function tabletLayout(page) {
  for (const [width, height] of [[761, 800], [768, 1024], [820, 1180], [1024, 768], [1180, 820], [1181, 820], [1280, 800]]) {
    await page.setViewportSize({ width, height });
    await page.waitForFunction(expected => innerWidth === expected && document.querySelector('.sidebar').offsetWidth > 0, width);
    const fits = await page.evaluate(() => {
      const box = selector => document.querySelector(selector).getBoundingClientRect();
      const pill = box('.conv-title-pill');
      return pill.left >= box('.conv-header').left && pill.right <= box('.header-actions').left;
    });
    assert.ok(fits, 'Title overlaps the toolbar or sidebar at ' + width);
    const editor = page.locator('.composer textarea');
    await editor.fill('');
    assert.ok(await editor.evaluate(el => el.scrollHeight <= el.clientHeight && el.scrollWidth <= el.clientWidth),
      'The empty composer should fit its long title hint on one line at ' + width);
    const draft = '第一行\n第二行';
    await editor.fill(draft);
    await page.waitForFunction(expected => {
      const el = document.querySelector('.composer textarea');
      return el?.value === expected && el.rows === 2 && getComputedStyle(el).whiteSpace === 'pre-wrap';
    }, draft);
    await page.getByRole('button', { name: '文件', exact: true }).click();
    await page.getByRole('button', { name: '更多文件操作' }).click();
    await page.getByRole('menuitem', { name: '定位消息', exact: true }).click();
    await page.locator('.msg.highlight').waitFor();
    const large = width > 1180;
    assert.equal(await page.locator('.file-drawer').count(), Number(large), 'Only a separate inspector may stay open at ' + width);
    if (!large) await focused(page.locator('.msg.highlight'));
    const hit = await page.locator('.msg .download-btn').evaluate(el => {
      const r = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
    });
    assert.ok(hit, 'Located attachment is covered at ' + width);
    if (large) await page.getByRole('button', { name: '关闭文件列表' }).click();
  }
}

async function editAfterPanelClose(page) {
  const files = page.getByRole('button', { name: '文件', exact: true });
  await files.click();
  const drawer = page.locator('.file-drawer');
  // Move to the editor at the first opportunity after dismissal, within the same animation frame.
  await drawer.evaluate(el => {
    const observer = new MutationObserver(() => {
      if (el.isConnected) return;
      observer.disconnect();
      document.querySelector('.composer textarea').focus();
    });
    observer.observe(document.body, { childList: true, subtree: true });
  });
  await drawer.getByRole('button', { name: '关闭文件列表' }).press('Enter');
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await page.keyboard.insertText('提交前复核');
  const editor = page.locator('.composer textarea');
  assert.equal(await editor.evaluate(el => el === document.activeElement), true, 'Closing the drawer must not reclaim editor focus');
  assert.ok((await editor.inputValue()).includes('提交前复核'), 'Keystrokes after closing the drawer should reach the draft');
}

async function exportPanelDivider(page) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.getByRole('button', { name: '导出 / 智能体' }).click();
  const pane = page.getByRole('complementary', { name: '导出与智能体' });
  const divider = page.getByRole('separator', { name: '调整右侧面板宽度' });
  const before = await pane.boundingBox();
  const handle = await divider.boundingBox();
  const x = handle.x + handle.width / 2;
  assert.ok(Math.abs(x - before.x) <= 1, 'Export divider is on the left edge of the inspector');
  await page.mouse.move(x, handle.y + 30);
  await page.mouse.down();
  await page.mouse.move(x - 24, handle.y + 30);
  await page.mouse.up();
  await page.waitForFunction(w => document.querySelector('.side-panel').getBoundingClientRect().width > w + 20, before.width);
  await pane.getByRole('button', { name: '关闭', exact: true }).click();
}

// Chromium gives this 951-pixel iframe the same fractional CSS viewport as a window at 125% zoom.
async function fractionalBreakpoint(page) {
  await page.evaluate(src => {
    const iframe = document.createElement('iframe');
    iframe.id = 'fractional-viewport';
    iframe.style.cssText = 'position:fixed;inset:0 auto auto 0;z-index:1000;width:760.8px;height:600px;zoom:1.25;border:0';
    iframe.src = src;
    document.body.append(iframe);
  }, base + '/#/c/' + conversation.id);
  const frame = page.frameLocator('#fractional-viewport');
  await frame.getByRole('button', { name: '文件', exact: true }).press('Enter');
  const result = await frame.locator('.file-drawer').evaluate(el => ({
    inGap: matchMedia('(760px < width < 761px)').matches,
    position: getComputedStyle(el).position,
    titleFits: document.querySelector('.conv-title-pill').getBoundingClientRect().left >= document.querySelector('.conv-header').getBoundingClientRect().left,
  }));
  assert.deepEqual(result, { inGap: true, position: 'absolute', titleFits: true });
  await frame.locator('.account-row').press('Enter');
  await frame.getByRole('menuitem', { name: '外观与角色' }).press('Enter');
  const columns = await frame.locator('.character-grid').evaluate(el => getComputedStyle(el).gridTemplateColumns.split(' ').length);
  assert.equal(columns, 3);
  await page.locator('#fractional-viewport').evaluate(el => el.remove());
}

for (const engine of [chromium, webkit]) {
  const browser = await engine.launch();
  try {
    const context = await browser.newContext({ viewport: phone, isMobile: true, hasTouch: true, locale: 'zh-CN', reducedMotion: 'reduce', serviceWorkers: 'block' });
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    const task = { work_item_id: 'wi_focus', title: '键盘复核任务', status: 'pending', executor: null, conversation_id: conversation.id, updated_at: conversation.updated_at, outstanding_inputs: 0 };
    await mockApi(page, {
      [prefix + '/schedules']: list([]), [prefix + '/work-items']: list([task]),
      '/api/work-items/wi_focus': { work_item: task, not_yet_incorporated_seqs: [], instructions: [], questions: [], results: [], runs: [], materials: [], next_actions: [] },
      '/api/work-items/wi_focus/traces': list([]), [prefix + '/agent-access']: { tokens: [], claims: [] },
      [prefix + '/ingest-streams']: list([]), [prefix + '/exports']: list([]), [prefix + '/invitations']: list([]), [prefix + '/share-links']: list([]),
    });
    await invalidConversation(page);
    assert.equal(new URL(page.url()).hash, '#/c/' + conversation.id);
    await phoneDrawer(page);
    await missingFileMessage(page);
    await rotateOpenDrawer(page);
    await tabletLayout(page);
    await editAfterPanelClose(page);
    await exportPanelDivider(page);
    if (engine === chromium) await fractionalBreakpoint(page);
    assert.deepEqual(errors, []);
    console.log('PASS', engine.name(), '404 recovery, drawer and task focus, stale file feedback, rotation, headers, location and export divider');
  } finally {
    await browser.close();
  }
}

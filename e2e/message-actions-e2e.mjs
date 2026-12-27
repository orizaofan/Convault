// Run with BASE_URL pointing at a local frontend build. Never scroll a clipped control
// into view before checking it: that would mask the long-article and short-menu bugs.
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { conversation, conversationResponses, list, message, mockApi } from './conversation-fixture.mjs';

const base = process.env.BASE_URL ?? 'http://127.0.0.1:5173';
const afterLayout = page => page.evaluate(() => new Promise(resolve =>
  requestAnimationFrame(() => requestAnimationFrame(resolve))));
const conv = { ...conversation, title: '动效设计参考', last_seq: 17, message_count: 17, attachment_count: 0 };
const rows = Array.from({length: 17}, (_, i) => ({
  ...message, id: 'row-' + i, seq: i + 1, attachments: [],
  source: {kind: 'web', author_user_id: 1}, text: '收集参考素材 ' + (i + 1),
}));
rows[8].source = {kind: 'web_clip', author_user_id: 1, provider: 'X'};
rows[8].text = '# 动效设计参考\n\n> 来源：网页剪藏\n\n' +
  'Motion design notes · Animated illustrations and smooth interactions.\n\n'.repeat(36);

async function center(locator) {
  return locator.evaluate(el => {
    const r = el.getBoundingClientRect();
    const x = r.x + r.width / 2, y = r.y + r.height / 2;
    if (!el.contains(document.elementFromPoint(x, y))) throw Error('Unreachable: ' + el.outerHTML.slice(0, 110));
    return [x, y];
  });
}

async function checkSheet(page, minItems) {
  const sheet = page.locator('.menu-sheet');
  await sheet.waitFor();
  await center(sheet.locator('.menu-cancel'));
  const items = sheet.getByRole('menuitem');
  assert.ok(await items.count() >= minItems);
  assert.deepEqual(await items.evaluateAll(buttons => {
    const menu = buttons[0].closest('[role=menu]').getBoundingClientRect();
    return buttons.filter(b => {
      const r = b.getBoundingClientRect();
      return r.height < 44 || r.top < menu.top - 1 || r.bottom > menu.bottom + 1 ||
        r.left < 0 || r.right > innerWidth || !b.contains(document.elementFromPoint(r.x + r.width/2, r.y + r.height/2));
    }).map(b => b.textContent);
  }), [], 'every action should be visible on first open');
}

async function run(browser, width, height) {
  const phone = width < 1000;
  const page = await browser.newPage({viewport: {width,height}, hasTouch: phone, isMobile: phone,
    colorScheme: width === 402 ? 'dark' : 'light',
    locale: width === 568 ? 'en-US' : 'zh-CN', serviceWorkers: 'block', reducedMotion: 'reduce'});
  page.setDefaultTimeout(5000);
  const errors = [], writes = [];
  page.on('pageerror', e => errors.push(e.message));
  const shot = async name => {
    if (process.env.SHOTS_DIR) await page.screenshot({animations: 'disabled', path:
      process.env.SHOTS_DIR + '/' + name + '-' + browser.browserType().name() + '-' + width + '.png'});
  };
  try {
    // Capture the requested copy without changing the real system clipboard.
    await page.addInitScript(() => Object.defineProperty(navigator, 'clipboard', {
      value: {writeText: async text => { window.copiedText = text; }},
    }));
    await mockApi(page, {'/api/conversations': list([conv]), ...conversationResponses(conv, rows, [])});
    await page.route('**/api/**', r => {
      if (r.request().method() === 'GET') return r.fallback();
      writes.push(r.request().url());
      return r.abort();
    });
    await page.goto(base + '/#/');
    if (phone) {
      await page.getByRole('button', {name: /账户：|Account:/}).tap();
      await checkSheet(page, 8);
      // A reduced visual viewport must scroll the menu instead of clipping individual groups.
      const menu = page.locator('.menu-sheet .menu-grouped');
      assert.ok(await menu.evaluate(el => {
        el.style.setProperty('height', '120px', 'important');
        const groups = [...el.querySelectorAll('.menu-group')];
        const ok = el.scrollHeight > el.clientHeight && groups.length > 0 &&
          groups.every(g => g.scrollHeight <= g.clientHeight + 1);
        el.style.removeProperty('height');
        return ok;
      }), 'short menus scroll as a whole');
      await page.locator('.menu-cancel').tap();
      await page.waitForFunction(() => !history.state?.cvLayer);
    }
    await page.locator('.conv-item').first().click();
    const row = page.locator('#msg-9');
    await row.waitFor();
    const editor = page.locator('.composer textarea');
    await editor.fill('草稿勿发');
    if (phone) {
      await page.getByRole('button', {name: /会话操作|Conversation actions/}).tap();
      await checkSheet(page, 16);
      await shot('conversation');
      if (width === 390) {
        await page.setViewportSize({width: 844, height: 390});
        await afterLayout(page);
        await checkSheet(page, 16);
        await page.setViewportSize({width, height});
        await afterLayout(page);
      }
      await page.goBack();
      await page.locator('.menu-sheet').waitFor({state:'detached'});
      assert.ok(await row.isVisible());
    }
    await row.locator('.msg-fold-toggle').first().click();
    await row.locator('.msg-fold-toggle[aria-expanded=true]').waitFor();
    // Let the stream's resize observer settle before simulating a manual scroll.
    await afterLayout(page);
    const stream = page.locator('.stream');
    const scroll = () => stream.evaluate(el => el.scrollTop);
    await row.evaluate(el => {
      const parent = el.closest('.stream');
      parent.scrollTop += el.getBoundingClientRect().top - parent.getBoundingClientRect().top + 260;
    });
    await afterLayout(page);
    assert.ok((await row.boundingBox()).y < -100);
    const start = await scroll();
    const rect = await row.locator('.msg-text').boundingBox();
    const box = await stream.boundingBox();
    const point = [rect.x + 36, box.y + box.height / 2];
    if (phone) await page.touchscreen.tap(...point);
    else await page.mouse.move(...point);
    await page.locator('#msg-9.' + (phone ? 'actions-open' : 'hover-hold')).waitFor();
    const more = row.locator('[aria-haspopup=menu]');
    for (const button of await row.locator('.msg-actions button:visible').all()) await center(button);
    assert.ok(Math.abs(await scroll() - start) < 2);
    await shot('article');
    await stream.evaluate(el => {el.scrollTop += 130;});
    await afterLayout(page);
    const reading = await scroll();
    assert.ok(reading > start + 100);
    const open = async () => {
      if (phone) await page.touchscreen.tap(...await center(more));
      else await page.mouse.click(...await center(more));
      await page.getByRole('menu').waitFor();
      if (phone) await checkSheet(page, 13);
    };
    await open();
    await shot('message');
    if (phone) {
      const send = await page.locator('.composer .send').boundingBox();
      await page.touchscreen.tap(send.x + send.width / 2, send.y + send.height / 2);
      await page.locator('.menu-sheet').waitFor({state:'detached'});
      await page.waitForFunction(() => !history.state?.cvLayer);
      await open();
      await page.goBack();
      await page.locator('.menu-sheet').waitFor({state:'detached'});
      assert.ok(page.url().endsWith('/c/' + conv.id));
      await open();
      await page.touchscreen.tap(4, 4);
    } else {
      await page.keyboard.press('Escape');
    }
    await page.getByRole('menu').waitFor({state:'detached'});
    assert.equal(await editor.inputValue(), '草稿勿发');
    assert.ok(Math.abs(await scroll() - reading) < 2);
    if (phone) {
      await page.waitForFunction(() => !history.state?.cvLayer);
      await page.touchscreen.tap(...await center(row.locator('.copy-btn')));
      await page.waitForFunction(() => window.copiedText);
      assert.equal(await page.evaluate(() => window.copiedText), rows[8].text);
      await page.touchscreen.tap(...point);
      await page.touchscreen.tap(...await center(row.locator('.quote-btn')));
      await page.locator('.quote-chip').waitFor();
      assert.equal(await editor.inputValue(), '草稿勿发');
    }
    if (phone && width === 390) {
      await page.getByRole('button', {name: '会话操作'}).tap();
      await page.getByRole('menuitem', {name: '在此会话中搜索'}).tap();
      await page.locator('.search-input').waitFor();
      await page.goBack();
      await row.waitFor();
      await page.goBack();
      await page.locator('.sidebar .conv-item').first().waitFor();
      assert.ok(page.url().endsWith('#/'), 'Back should not revisit an obsolete menu entry');
    }
    assert.deepEqual(writes, []);
    assert.deepEqual(errors, []);
    console.log('PASS', browser.browserType().name(), width, height);
  } finally {
    await page.close();
  }
}

for (const engine of [webkit, chromium]) {
  const browser = await engine.launch();
  try {
    for (const [width,height] of [[320,568],[390,730],[402,874],[568,320],[844,390],[1280,800]]) {
      await run(browser, width, height);
    }
  } finally {
    await browser.close();
  }
}

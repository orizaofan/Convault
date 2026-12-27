// The iPhone app's page transitions, on synthetic conversations with the bundled bridge script.
// BASE_URL points at a local frontend.
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { conversation, conversationResponses, list, message, mockApi } from './conversation-fixture.mjs';
import { navigationAssets } from './iphone-navigation.mjs';

const base = process.env.BASE_URL ?? 'http://127.0.0.1:5173';
const convs = Array.from({ length: 24 }, (_, i) => ({
  ...conversation, id: i ? 'conv_row' + i : conversation.id, title: '会话 ' + (i + 1), attachment_count: 0, attachment_bytes: 0,
}));
const rows = Array.from({ length: 12 }, (_, i) => ({ ...message, id: 'm' + i, seq: i + 1, text: '第 ' + (i + 1) + ' 条', attachments: [] }));
const routes = { '/api/conversations': list(convs) };
for (const conv of convs) Object.assign(routes, conversationResponses(conv, rows, []));

async function open(browser, { reducedMotion = 'no-preference', motion = 'full' } = {}) {
  const page = await browser.newPage({ viewport: { width: 402, height: 874 }, hasTouch: true, isMobile: true,
    locale: 'zh-CN', serviceWorkers: 'block', reducedMotion });
  page.setDefaultTimeout(6000);
  page.failures = [];
  page.on('pageerror', e => page.failures.push(String(e)));
  await page.addInitScript(m => localStorage.setItem('convault.appearance.u1', JSON.stringify({ motion: m })), motion);
  await mockApi(page, routes);
  await page.goto(base + '/#/');
  await page.locator('.conv-item').first().waitFor();
  await page.evaluate(([source, styles]) => {
    Object.defineProperty(window, 'webkit', { configurable: true, value: { messageHandlers: { cvNavigation: {
      postMessage: s => { if (!s.event) window.phoneState = s; },
    } } } });
    new Function('documentID', 'styles', 'nativeSettings', source)('fixture', styles, true);
  }, navigationAssets);
  await page.waitForFunction(() => window.phoneState?.mode === 'chats');
  return page;
}
const boxes = page => page.evaluate(() => {
  const read = s => { const r = document.querySelector(s).getBoundingClientRect(); return { x: r.left, width: r.width }; };
  return { main: read('.layout > .main'), sidebar: read('.layout > .sidebar'),
    nav: document.documentElement.dataset.cvNav, scroll: document.querySelector('.conv-list').scrollTop, hash: location.hash };
});
const drag = (page, phase, x = 0, speed = 0) => page.evaluate(([phase, x, speed]) =>
  window.cvPhone.dragBack(phase, window.phoneState.chatBack, x, speed, 'fixture'), [phase, x, speed]);
const settled = page => page.waitForFunction(() => !document.documentElement.dataset.cvNav);
const chatReady = page => page.waitForFunction(() => window.phoneState?.chatBack > 0 && !document.documentElement.dataset.cvNav);
const listReady = page => page.waitForFunction(() => window.phoneState?.mode === 'chats' && !document.documentElement.dataset.cvNav);

async function transitions(page) {
  await page.locator('.conv-list').evaluate(el => { el.scrollTop = 220; });
  // Sample the arriving page from inside the browser, so slow machines don't miss it.
  const seen = await page.evaluate(() => new Promise(resolve => {
    const samples = [];
    document.querySelectorAll('.conv-list a.conv-item')[8].click();
    const start = performance.now();
    const look = () => {
      const main = document.querySelector('.layout.has-main > .main');
      if (main) samples.push([main.getBoundingClientRect().left, document.querySelector('.sidebar').getBoundingClientRect().width]);
      // A busy frame can delay the start of the animation. Sample through
      // the bridge's cleanup, then measure the final layout on a fresh frame.
      const ready = window.phoneState?.chatBack > 0 && !document.documentElement.dataset.cvNav;
      if (ready || performance.now() - start > 6000) resolve(samples);
      else requestAnimationFrame(look);
    };
    requestAnimationFrame(look);
  }));
  assert.ok(seen.some(([x, width]) => x > 1 && width > 0), 'the chat did not slide over the list');
  await chatReady(page);
  const resting = await boxes(page);
  assert.ok(Math.abs(resting.main.x) < 1 && resting.sidebar.width === 0, 'the chat did not come to rest: ' + JSON.stringify(resting));

  // The page follows the finger over the list, at the position it was left.
  const chat = (await boxes(page)).hash;
  assert.equal(await drag(page, 'begin'), true);
  assert.equal(await drag(page, 'move', 150), true);
  let now = await boxes(page);
  assert.ok(Math.abs(now.main.x - 150) < 1, 'page not under the finger: ' + now.main.x);
  assert.ok(now.sidebar.width === 402 && now.sidebar.x < 0 && now.sidebar.x > -90, 'list not revealed ' + JSON.stringify(now.sidebar));
  assert.ok(Math.abs(now.scroll - 220) < 2, 'list lost its position: ' + now.scroll);
  // Letting go early returns to the same conversation.
  await drag(page, 'cancel');
  await settled(page);
  now = await boxes(page);
  assert.ok(now.hash === chat && Math.abs(now.main.x) < 1 && now.sidebar.width === 0, 'cancelled drag left the chat');

  await chatReady(page);
  await drag(page, 'begin');
  await drag(page, 'move', 210);
  await drag(page, 'commit', 210, 700);
  await listReady(page);
  now = await boxes(page);
  assert.ok(now.hash === '#/' && now.main.width === 0 && now.sidebar.x === 0 && now.sidebar.width === 402, 'return ' + JSON.stringify(now));
  assert.ok(Math.abs(now.scroll - 220) < 2, 'position after returning: ' + now.scroll);

  // The visible button takes the same way back. A rotation during it must not leave a displaced page.
  await page.locator('.conv-list a.conv-item').nth(8).click();
  await chatReady(page);
  await page.locator('.mobile-back').click();
  await listReady(page);
  assert.equal((await boxes(page)).hash, '#/');
  await page.locator('.conv-list a.conv-item').nth(8).click();
  await chatReady(page);
  await drag(page, 'begin');
  await drag(page, 'move', 120);
  await page.setViewportSize({ width: 390, height: 844 });
  await settled(page);
  now = await boxes(page);
  assert.ok(now.hash === chat && Math.abs(now.main.x) < 1, 'rotation left a displaced page');
}

async function still(page) {
  await page.locator('.conv-list a.conv-item').first().click();
  assert.equal(await page.evaluate(() => document.documentElement.dataset.cvNav ?? ''), '', 'transition ignores the motion setting');
  await chatReady(page);
  await drag(page, 'begin');
  await drag(page, 'move', 90);
  const x = (await boxes(page)).main.x;
  assert.ok(Math.abs(x - 90) < 1, 'direct manipulation should remain: ' + x);
  await drag(page, 'commit', 120, 0);
  await listReady(page);
  assert.equal((await boxes(page)).hash, '#/');
  assert.equal(await page.evaluate(() => window.cvPhone.dragBack('begin', 1, 0, 0, 'old')), false, 'stale document accepted');
}

for (const engine of process.env.ENGINE === 'chromium' ? [chromium] : [webkit, chromium]) {
  const browser = await engine.launch();
  try {
    for (const [name, check, options] of [
      ['motion', transitions, {}], ['reduced', still, { reducedMotion: 'reduce' }], ['off', still, { motion: 'off' }],
    ]) {
      const page = await open(browser, options);
      await check(page);
      assert.deepEqual(page.failures, []);
      await page.close();
      console.log('PASS', engine.name(), name);
    }
  } finally { await browser.close(); }
}

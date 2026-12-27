// Local UI with synthetic attachments, search results and token editors.
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { conversation, file, list, mockApi } from './conversation-fixture.mjs';

const base = process.env.BASE_URL ?? 'http://127.0.0.1:5173';
const stem = 'QuarterlyMetrologyReview'.repeat(8) + '检测报告'.repeat(8);
const attachment = { ...file, original_name: stem + '.txt' };
const binary = { ...file, id: 'binary', original_name: stem + '.bin', detected_mime: 'application/octet-stream', text_preview: false };
const token = { id: 't_focus', name: stem, active: true, permissions: ['read'], conversations: [], created_at: file.created_at };
const hit = { conversation_id: conversation.id, conversation_title: stem, message_seq: file.message_seq, message_id: file.message_id,
  attachment_id: file.id, filename: attachment.original_name, timestamp: file.created_at, size_bytes: 128, text_preview: true,
  excerpt_parts: [[stem, true]] };
const results = ['attachment', 'content'].map(type => ({ ...hit, type }));

async function focused(locator) {
  await locator.page().waitForFunction(el => document.activeElement === el, await locator.elementHandle());
}

async function alignedWithList(list, control) {
  await control.waitFor();
  const [a, b] = await Promise.all([list.boundingBox(), control.boundingBox()]);
  assert.ok(Math.abs(a.x - b.x) <= 1 && Math.abs(a.x + a.width - b.x - b.width) <= 1,
    `${control} should align with ${list}: ${JSON.stringify({ a, b })}`);
}

async function mount(page) {
  await mockApi(page, { '/api/tokens': list([token]) });
  await page.route('**/api/files?**', route => {
    const more = new URL(route.request().url()).searchParams.has('cursor');
    return route.fulfill({ json: { items: more ? [{ ...file, id: 'page_two', original_name: 'second-page.txt' }] : [attachment, binary],
      total: 3, next_cursor: more ? null : 'next' } });
  });
  await page.route('**/api/search?**', route => {
    const more = new URL(route.request().url()).searchParams.has('cursor');
    return route.fulfill({ json: { items: more ? [{ ...hit, type: 'message' }] : results, next_cursor: more ? null : 'next',
      incomplete: more ? undefined : { message: 'Some results are unavailable' } } });
  });
}

async function gallery(page, width) {
  await page.goto(base + '/#/library');
  await page.locator('.library-list li').nth(1).waitFor();
  const more = page.locator('.library-view .block');
  await alignedWithList(page.locator('.library-list'), more);
  const filters = page.locator('.library-filter-toggle');
  if (await filters.isVisible()) await filters.click();
  await page.locator('.library-tools .seg').nth(1).getByRole('button').nth(1).click();
  const titles = page.locator('.library-card-name');
  assert.deepEqual(await titles.allTextContents(), [attachment.original_name, binary.original_name]);
  for (const title of await titles.all()) {
    const measured = await title.evaluate(el => ({
      height: el.getBoundingClientRect().height, lineHeight: parseFloat(getComputedStyle(el).lineHeight),
      clipped: el.firstElementChild.scrollHeight > el.firstElementChild.clientHeight + 1,
    }));
    assert.ok(measured.clipped && measured.height <= measured.lineHeight * (width < 600 ? 3 : 2) + 1, JSON.stringify(measured));
  }
  await alignedWithList(page.locator('.library-grid'), more);
  await more.focus();
  await page.keyboard.press('Enter');
  await focused(page.locator('.library-card').nth(2).locator('.library-card-media'));
  await page.locator('.library-tools a[href*="/search?"]').click();
  await page.getByRole('button', {name: /返回文件库|Back to files/}).waitFor();
  assert.equal(new URLSearchParams(new URL(page.url()).hash.split('?')[1]).get('types'), 'content');
  await page.getByRole('button', {name: /返回文件库|Back to files/}).click();
  await page.locator('.library-card').nth(2).waitFor();
  assert.equal(await titles.nth(2).textContent(), 'second-page.txt');
}

async function search(page) {
  await page.goto(base + '/#/search?q=review');
  const links = page.locator('a.result');
  await links.nth(1).waitFor();
  assert.equal(await links.nth(0).getAttribute('href'), await links.nth(1).getAttribute('href'));
  const more = page.locator('.search-results .block');
  const list = page.locator('.result-list');
  await alignedWithList(list, more);
  await alignedWithList(list, page.locator('.search-results .inline-alert'));
  await more.focus();
  await page.keyboard.press('Enter');
  await focused(links.nth(2));
  await alignedWithList(list, page.locator('.search-results > .center'));
  await links.nth(1).focus();
  await page.keyboard.press('Enter');
  await page.locator('.composer textarea').waitFor();
  await page.goBack();
  await focused(links.nth(1));
  assert.equal(await links.count(), 3);
}

async function editors(page, locale) {
  await page.goto(base + '/#/settings/tokens');
  await page.locator('.token-row').click();
  const labels = locale === 'zh-CN' ? ['编辑权限', '唤醒 Webhook', '修改有效期', '编辑范围']
    : ['Edit permissions', 'Wake-up webhook', 'Change expiry', 'Edit scope'];
  for (const label of labels) {
    const action = page.locator('.token-actions').getByRole('button', { name: label, exact: true });
    await action.focus();
    await page.keyboard.press('Enter');
    await focused(page.locator('.token-editor'));
    await page.keyboard.press('Escape');
    await focused(action);
  }
}

async function readWhileAppending(page, searchMode) {
  let release, requested;
  const pending = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { requested = resolve; });
  const route = '**/api/' + (searchMode ? 'search' : 'files') + '?**';
  const rows = Array.from({ length: 30 }, (_, i) => searchMode
    ? { ...hit, type: 'message', message_id: 'reading_' + i, attachment_id: undefined }
    : { ...file, id: 'reading_' + i });
  const handler = async request => {
    const more = new URL(request.request().url()).searchParams.has('cursor');
    if (more) { requested(); await pending; }
    await request.fulfill({ json: { items: more ? [searchMode ? results[0] : binary] : rows, next_cursor: more ? null : 'next', total: 31 } });
  };
  await page.route(route, handler);
  try {
    await page.goto(base + (searchMode ? '/#/search?q=reading' : '/#/library'));
    const scroller = page.locator(searchMode ? '.search-results' : '.library-view');
    const more = scroller.locator('button.block');
    await more.scrollIntoViewIfNeeded();
    await more.press('Enter');
    await started;
    await alignedWithList(scroller.locator('ul'), more);
    const box = await scroller.boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(0, -15000);
    await page.waitForFunction(el => el.scrollTop < 2, await scroller.elementHandle());
    release();
    await more.waitFor({ state: 'detached' });
    assert.ok(await scroller.evaluate(el => el.scrollTop < 2), 'Appending a page scrolled away from earlier results');
  } finally {
    release();
    await page.unroute(route, handler);
  }
}

async function closePaletteAfterResize(page) {
  await page.setViewportSize({ width: 1150, height: 680 });
  await page.goto(base + '/#/c/' + conversation.id);
  await page.locator('.composer textarea').focus();
  const opener = page.locator('.sidebar .cmd-btn');
  await opener.click();
  const palette = page.locator('.cmd-palette');
  await focused(palette.getByRole('combobox'));
  await page.setViewportSize({ width: 390, height: 844 });
  await opener.waitFor({ state: 'hidden' });
  await page.keyboard.press('Escape');
  await focused(page.locator('.conv-header .conv-title-pill'));
}

for (const engine of [chromium, webkit]) {
  const browser = await engine.launch();
  try {
    for (const [width, locale] of [[320, 'en-US'], [768, 'zh-CN'], [1440, 'en-US']]) {
      const context = await browser.newContext({ viewport: { width, height: 800 }, locale, serviceWorkers: 'block' });
      try {
        const page = await context.newPage();
        page.setDefaultTimeout(4500);
        await mount(page);
        await gallery(page, width);
        await search(page);
        await editors(page, locale);
        if (width === 1440) {
          await readWhileAppending(page, false);
          await readWhileAppending(page, true);
          await closePaletteAfterResize(page);
        }
        console.log('PASS', engine.name(), width, locale);
      } finally {
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }
}

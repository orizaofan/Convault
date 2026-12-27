// BASE_URL=http://127.0.0.1:5173 node e2e/phone-clarity-e2e.mjs
// Dense phone screens stay readable: task state in words, editors beside their fact, folded filters, grouped results,
// one row of selection actions and stacked quotes. Synthetic API. SHOTS=/some/dir saves screenshots.
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { conversation, conversationResponses, file, list, message, mockApi, prefix } from './conversation-fixture.mjs';

const base = process.env.BASE_URL ?? 'http://127.0.0.1:5173';
const at = '2026-12-27T10:00:00Z';
const conv = { ...conversation, title: '九月周报与渠道复盘', last_seq: 6, message_count: 6 };
const other = { ...conversation, id: 'c2', title: '客户访谈整理' };
const picture = (id, name, w, h) => ({ ...file, id, original_name: name, detected_mime: 'image/png', preview: 'image',
  previewable_image: true, text_preview: false, kind: 'image', image_width: w, image_height: h, sha256: id.padEnd(64, '0'), message_seq: 1 });
const v1 = picture('v1', '展示图.png', 1200, 420), v2 = picture('v2', '展示图.png', 480, 1120);
const texts = ['帮我把九月的渠道数据整理成周报，重点看投放效果', '第三页的图换成柱状图，另外把线下部分单独列一页',
  '客户访谈的结论也放进附录', '标题统一成深灰色', '封面用新版', '明早发给团队'];
const messages = texts.map((text, i) => ({ ...message, id: 'm' + i, seq: i + 1, text, conversation_id: conv.id, created_at: at,
  attachments: i ? [] : [v2] }));
const hit = (type, c, seq, text, extra = {}) => ({ type, conversation_id: c.id, conversation_title: c.title, timestamp: at,
  message_seq: seq, message_id: c.id + '-' + seq, excerpt: text,
  excerpt_parts: text.split(/(周报)/).filter(Boolean).map(t => [t, t === '周报']), web_url: '', ...extra });
const pages = [
  [hit('message', conv, 1, '整理成周报'), hit('message', other, 4, '访谈结论放进周报附录'), hit('message', conv, 5, '周报明早发')],
  [hit('message', conv, 9, '周报的封面'), hit('message', other, 8, '周报附录已更新')],
];
const token = { id: 'bot', name: '调研员', prefix: 'cv_', recorder: false, all_conversations: false, legacy: false, all_but_private: true,
  permissions: ['read', 'append_messages', 'execute_work'], scope_updated_at: null, conversations: [conv], created_at: at,
  last_used_at: at, last_mcp_success_at: at, last_check_in_at: at, revoked_at: null, active: true, expires_at: '2027-12-01T12:00:00Z' };
const work = { work_item_id: 'wi', conversation_id: conv.id, conversation_title: conv.title, title: '检查周报交付文件的四角与边框',
  created_at: at, updated_at: at, status: 'in_progress', executor: { token_id: 'bot', name: '回归助手' }, phase: { code: 'running', claimed_at: at }, action: 'follow' };
const overview = () => ({ work_item: { ...work, objective: '', web_url: '' }, instructions: [], results: [], not_yet_incorporated_seqs: [],
  questions: [], open_question: null, latest_result: null, materials: [], runs: [], current_run: null, next_actions: [] });

for (const [engine, width, height, locale] of [[webkit, 402, 776, 'zh-CN'], [chromium, 402, 776, 'zh-CN'], [webkit, 320, 640, 'zh-CN'],
  [chromium, 320, 640, 'en-US'], [chromium, 1280, 860, 'zh-CN']]) {
  const browser = await engine.launch();
  try {
    const phone = width < 761, zh = locale === 'zh-CN';
    const page = await browser.newPage({ viewport: { width, height }, locale, isMobile: phone, hasTouch: phone,
      deviceScaleFactor: 2, serviceWorkers: 'block', reducedMotion: 'no-preference' });
    page.setDefaultTimeout(6000);
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    const L = (cn, en) => zh ? cn : en;
    const button = (scope, name) => scope.getByRole('button', { name, exact: true });
    const shot = async name => {
      if (!process.env.SHOTS) return;
      await page.waitForTimeout(500);
      await page.screenshot({ path: `${process.env.SHOTS}/${name}-${width}.png` });
    };
    const fits = selector => page.locator(selector).first().evaluate(el => el.scrollWidth <= el.clientWidth + 1);
    const box = locator => locator.boundingBox();
    const versions = [v1, v2].map((f, i) => ({ ...f, attachment_id: f.id, version: i + 1, available: true, role: i ? 'revision' : 'original', seq: 1, created_at: at }));
    await mockApi(page, { ...conversationResponses(conv, messages, [v2]), '/api/conversations': list([conv, other]),
      [prefix + '/schedules']: list([]), '/api/tokens': list([token]), '/api/attachments/v2': v2, '/api/attachments/v1': v1,
      ...Object.fromEntries(['v1', 'v2'].map(id => [`/api/attachments/${id}/revisions`, { linked: true, latest_attachment_id: 'v2',
        conversation_id: conv.id, versions }])), '/api/work-items/wi/traces': list([]) });
    await page.route(/\/api\/attachments\/v\d\/(thumbnail|content|preview|view)/, r => {
      const tall = r.request().url().includes('/v2/');
      const [w, h] = tall ? [480, 1120] : [1200, 420];
      return r.fulfill({ contentType: 'image/svg+xml', body: `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><rect width="${w}" height="${h}" fill="${tall ? '#5b21b6' : '#155e75'}"/></svg>` });
    });
    await page.route('**' + prefix + '/work-items', r => r.fulfill({ json: list([work]) }));
    await page.route('**/api/work-items/wi', r => r.fulfill({ json: overview() }));
    await page.route('**/api/search?*', r => {
      const second = new URL(r.request().url()).searchParams.has('cursor');
      return r.fulfill({ json: { items: pages[second ? 1 : 0], next_cursor: second ? null : 'more', total: 5 } });
    });

    // The task's state is written beside its mark, and a change of state is noticed.
    Object.assign(work, { status: 'in_progress', phase: { code: 'running', claimed_at: at } });
    await page.goto(base + '/#/c/' + conv.id);
    await page.locator('.msg').first().waitFor();
    await page.locator('.work-card').first().click();
    const state = page.locator('.work-title-row .detail-phase');
    assert.match(await state.innerText(), zh ? /进行中/ : /in progress/i);
    const words = state.locator('.sr-only');
    assert.ok((await box(words)).width > 20, 'the state is readable, not only announced');
    assert.equal(await state.getAttribute('data-changed'), null, 'opening a task is not a change');
    await shot('task-state');
    await button(page.locator('.work-title-row'), L('任务操作', 'Task actions')).click();
    await page.getByRole('menuitem', { name: L('取消任务', 'Cancel task'), exact: true }).click();
    const dialog = page.locator('.dialog');
    await dialog.waitFor();
    assert.equal(await dialog.getByRole('button', { name: L('取消', 'Cancel'), exact: true }).count(), 0, 'no button says only Cancel');
    await shot('task-cancel');
    await button(dialog, L('保留任务', 'Keep task')).click();
    await dialog.waitFor({ state: 'detached' });
    Object.assign(work, { status: 'cancelled', phase: { code: 'cancelled' } });
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await page.locator('.detail-phase[data-changed]').waitFor();
    assert.match(await state.innerText(), zh ? /已取消/ : /cancelled/i);
    assert.ok(await fits('.work-title-row'));
    await shot('task-cancelled');

    // Comparing two versions starts with the whole version switch in view.
    if (phone) {
      await page.goto(base + '/#/');
      await page.goto(base + '/#/c/' + conv.id);
      await page.locator('#msg-1 img').first().click();
      const compare = page.locator('.viewer-row[aria-pressed]');
      await compare.scrollIntoViewIfNeeded();
      await compare.click();
      const versionSwitch = await box(page.locator('.viewer-switch'));
      const body = await box(page.locator('.viewer-body'));
      assert.ok(versionSwitch.y >= body.y, 'version switch is cut off by the bar');
      await shot('compare');
      await page.locator('.viewer-bar > button:last-child').click();
    }

    // One row of actions for selected messages; quotes stack and never leave the edge.
    await page.goto(base + '/#/');
    await page.goto(base + '/#/c/' + conv.id);
    const second = page.locator('#msg-2');
    if (phone) await second.locator('.msg-text').tap(); else await second.hover();
    await button(page, L('消息 #2 的更多操作', 'More actions for message #2')).click();
    await page.getByRole('menuitem', { name: L('多选消息…', 'Select messages…') }).click();
    await page.locator('#msg-3').click();
    const bar = page.locator('.select-bar');
    await shot('select');
    if (phone) {
      const tops = await bar.locator('> *').evaluateAll(els => els.map(el => el.getBoundingClientRect()).map(r => r.top + r.height / 2));
      assert.ok(Math.max(...tops) - Math.min(...tops) < 4, 'selection actions wrap: ' + tops);
      await button(bar, L('更多操作', 'More actions')).click();
      assert.equal(await page.getByRole('menuitem').count(), 3);
      await shot('select-more');
      await page.keyboard.press('Escape');
    } else assert.equal(await bar.getByRole('button').count(), 6);
    await button(bar, L('批量引用', 'Quote')).click();
    const chips = page.locator('.quote-chip');
    assert.equal(await chips.count(), 2);
    await shot('quotes');
    const inside = () => chips.evaluateAll(els => els.every(el => {
      const row = el.parentElement.getBoundingClientRect(), r = el.getBoundingClientRect();
      return r.left >= row.left - 1 && r.right <= row.right + 1 && el.scrollWidth <= el.clientWidth + 1;
    }));
    assert.ok(await inside(), 'a quote runs past the edge');
    if (phone) {
      const [a, b] = [await box(chips.nth(0)), await box(chips.nth(1))];
      assert.ok(b.y >= a.y + a.height, 'quotes stack');
      if (width === 402) {
        await page.setViewportSize({width, height:415});
        await page.waitForFunction(() => {
          const list = document.querySelector('.quote-chips');
          const stream = document.querySelector('.stream');
          return document.querySelector('[data-short-viewport]') && list.scrollHeight <= list.clientHeight + 1
            && stream.clientHeight >= 20;
        });
        await page.setViewportSize({width, height});
        await page.waitForFunction(() => !document.querySelector('[data-short-viewport]'));
      }
      for (const seq of [4, 5]) await page.locator(`#msg-${seq} .quote-btn`).evaluate(el => el.click());
      assert.equal(await chips.count(), 1, 'more than two fold to the primary reply');
      await page.locator('button.quote-bar-title').click();
      assert.equal(await chips.count(), 4);
      const strip = await box(page.locator('.quote-chips'));
      assert.ok(strip.height <= 119, 'a long list scrolls inside its own box');
      assert.ok(await inside());
      await shot('quotes-many');
    }

    // The library opens on files, not on controls.
    await page.goto(base + '/#/library');
    const row = page.locator('.library-row').first();
    await row.waitFor();
    await shot('library');
    const gallery = button(page, L('画廊', 'Gallery'));
    if (phone) {
      assert.ok((await box(row)).y < height * (width < 360 ? .45 : .32), 'files start too low: ' + (await box(row)).y);
      assert.equal(await gallery.isVisible(), false);
      const toggle = page.locator('.library-filter-toggle');
      await toggle.click();
      await shot('library-open');
      await button(page, L('视频', 'Video')).click();
      await toggle.click();
      assert.ok(await button(page, L('视频', 'Video')).isVisible(), 'the type in use stays visible');
      assert.equal(await button(page, L('音频', 'Audio')).isVisible(), false);
    } else assert.ok(await gallery.isVisible());
    assert.ok(await fits('.library-view'));

    // Results of one conversation sit under one name. Loading more never moves what is on screen.
    await page.goto(base + '/#/search?q=' + encodeURIComponent('周报'));
    const groups = page.locator('.result-group');
    await groups.first().waitFor();
    assert.deepEqual(await groups.allInnerTexts(), [conv.title, other.title]);
    const hrefs = () => page.locator('a.result').evaluateAll(els => els.map(el => el.getAttribute('href')));
    const before = await hrefs();
    await page.locator('.search-results > .btn.block').click();
    await page.locator('.result-item').nth(4).waitFor();
    assert.deepEqual((await hrefs()).slice(0, 3), before);
    assert.deepEqual(await groups.allInnerTexts(), [conv.title, other.title, conv.title]);
    await shot('search');
    if (phone) {
      await page.locator('.filters-toggle').click();
      assert.equal(await page.locator('.date-empty:visible').count(), 2);
      assert.ok(await fits('.search-filters'));
      await shot('search-filters');
      await page.locator('.date-field input').first().fill('2026-12-01');
      assert.equal(await page.locator('.date-empty:visible').count(), 1, 'a chosen date replaces Any date');
    } else assert.equal(await page.locator('.date-empty:visible').count(), 0);
    assert.ok(await page.locator('.search-filters .apple-switch').count());

    // An editor opens under its fact, and the fact stays where it was tapped.
    await page.goto(base + '/#/settings/tokens');
    await page.locator('.token-row').click();
    const change = button(page, L('修改有效期', 'Change expiry'));
    await change.scrollIntoViewIfNeeded();
    const fact = page.locator('.token-options > dt').nth(2);
    // Focus may scroll the page to the editor, so measure inside the token's card.
    const place = async () => (await box(fact)).y - (await box(page.locator('.token-row'))).y;
    // The token detail slides 4px on open. Compare the settled card, independent of reveal timing.
    await page.locator('.token-detail').evaluate(el => Promise.all(el.getAnimations().map(a => a.finished)));
    const y = await place();
    await change.click();
    const editor = page.locator('.token-editor');
    await editor.waitFor();
    const factBox = await box(fact), editorBox = await box(editor);
    assert.ok(Math.abs(await place() - y) <= 1, 'the edited fact moved ' + (await place() - y));
    assert.ok(editorBox.y - factBox.y < 80, 'the editor is far from its fact');
    assert.ok(await button(page, L('编辑权限', 'Edit permissions')).isDisabled(), 'one editor at a time');
    await shot('expiry');
    await button(editor, L('取消', 'Cancel')).click();
    await page.waitForFunction(name => document.activeElement?.textContent === name, L('修改有效期', 'Change expiry'));
    assert.deepEqual(errors, []);
    console.log('PASS', engine.name(), width, locale);
  } finally {
    await browser.close();
  }
}

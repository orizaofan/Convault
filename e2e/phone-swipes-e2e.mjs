// BASE_URL points at a local frontend. All conversation data is synthetic.
import assert from 'node:assert/strict';
import { checkNavigation, navigationAssets } from './iphone-navigation.mjs';
import { checkDraftQuotes, draftRoutes } from './draft-quotes.mjs';
import { checkCompare, revisionRoutes } from './revision-compare.mjs';
import { chromium, webkit } from 'playwright';
import { conversation, conversationResponses, file, list, message, mockApi, prefix } from './conversation-fixture.mjs';

const conv = { ...conversation, title: '短片发布准备', message_count: 2, last_seq: 2, attachment_count: 2 };
const rows = ['开场选哪一段？', '用街景开场。'].map((text, i) => ({
  ...message, text, id: 'note-' + i, seq: i + 1, attachments: [],
  source: { kind: 'web', author_user_id: i ? 1 : 2, author_name: i ? '我' : '小林' },
}));
const images = ['street', 'office'].map(name => ({
  ...file, id: name, original_name: name + '.png', detected_mime: 'image/png', mime: 'image/png',
  preview: 'image', previewable_image: true, text_preview: false, kind: 'image', image_width: 32, image_height: 32,
}));
const swipeWork = {
  work_item_id: 'wi_swipe_1', conversation_id: conv.id, conversation_title: conv.title,
  title: '核对片尾字幕', created_at: message.created_at, updated_at: message.created_at,
  status: 'completed', phase: { code: 'delivered', new_result: false },
  executor: { name: '剪辑助手', token_id: 'tok_edit' },
};
const swipeWorkResult = {
  kind: 'result', seq: 2, message_id: 'note-1', round: 1, text: '字幕已核对完成。',
  created_at: message.created_at, by: { kind: 'token', token_name: '剪辑助手' },
};
const swipeWorkOverview = {
  work_item: swipeWork, materials: [], questions: [], open_question: null,
  results: [swipeWorkResult], latest_result: swipeWorkResult,
  instructions: [], runs: [], not_yet_incorporated_seqs: [], next_actions: [], relationships: [],
};
const routes = {
  ...conversationResponses(conv, rows, images),
  '/api/conversations': list([conv, { ...conv, id: 'second', title: '拍摄安排' }]),
  [prefix + '/schedules']: list([]),
  // The native directory visits My agents and Maintenance → Traces.
  '/api/agents': list([]),
  '/api/organizations/available-agents': list([]),
  '/api/ops/traces': { items: [], stats: null },
};
for (const image of images) {
  routes['/api/attachments/' + image.id] = image;
  routes['/api/attachments/' + image.id + '/revisions'] = {
    linked: false, latest_attachment_id: image.id,
    versions: [{ ...image, attachment_id: image.id, version: 1, available: true, role: 'original', seq: 1 }],
  };
}

// Exercise the actual React handlers. Use plain events with touch lists so this
// runs in both engines without a browser-specific gesture protocol.
async function checkSwipes() {
  const one = s => document.querySelector(s);
  const check = (ok, msg) => { if (!ok) throw Error(msg); };
  const frame = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  async function until(test, name) {
    for (let i = 0; i < 80 && !test(); ++i) await frame();
    check(test(), name);
  }
  async function swipe(selector, dx, dy = 0, mode = '', startX) {
    const el = one(selector);
    check(el, selector);
    const x = startX ?? (mode === 'edge' ? 12 : mode === 'far-edge' ? innerWidth - 14 : innerWidth / 2);
    function emit(type, px, py, count, elapsed) {
      const t = { identifier: 1, clientX: x + px, clientY: 80 + py };
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperties(event, {
        touches: { value: count === 2 ? [t, { ...t, identifier: 2 }] : count ? [t] : [] },
        changedTouches: { value: [t] }, timeStamp: { value: 1000 + elapsed },
      });
      el.dispatchEvent(event);
      return event.defaultPrevented;
    }
    emit('touchstart', 0, 0, 1, 0);
    const blocked = emit('touchmove', dx, dy, 1, mode === 'hold' ? 510 : 50);
    const dragged = [...document.querySelectorAll('[data-drag]')];
    if (mode === 'scroll') check(!blocked && !dragged.length, 'scroll / native action was intercepted');
    if (mode === 'commit') check(el.closest('[data-drag="ready"]') && dragged.length === 1, 'missing or competing release cue');
    if (mode === 'commit' && el.closest('.side-panel') && !el.closest('.viewer')) {
      check(dragged[0].dataset.dragAxis === (dx ? 'x' : 'y'), 'panel moved on the wrong axis');
    }
    if (mode === 'multi') emit('touchstart', dx, dy, 2, 65);
    if (mode === 'resize') window.dispatchEvent(new Event('resize'));
    if (mode === 'cancel') emit('touchcancel', dx, dy, 0, 75);
    emit('touchend', mode === 'return' ? 3 : dx, dy, 0, 90);
    check(!one('[data-drag]'), 'drag state leaked');
    await frame();
  }
  const opened = () => one('.phone-row[data-open]');
  const first = '.phone-row .conv-item';
  await until(() => one(first), 'conversation list');
  const original = location.hash;
  for (const mode of ['cancel', 'return', 'multi', 'resize', 'hold', 'edge', 'far-edge']) {
    await swipe(first, -80, 0, mode);
    check(!opened(), 'row opened on ' + mode);
  }
  await swipe(first, -80, 64, 'scroll');
  await swipe(first, -47);
  check(!opened(), 'diagonal or short gesture');
  await swipe(first, -80, 1, 'commit');
  check(opened() && location.hash === original, 'swipe should only reveal actions');
  check(one('.phone-row-tools a').hash.endsWith('/search?c=conv_mobile'), 'search scope');
  await swipe(first, 70);
  check(!opened(), 'reverse swipe');
  one('.phone-row-toggle').click();
  await frame();
  one('.phone-row-toggle').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await frame();
  check(!opened(), 'keyboard dismissal');
  await swipe(first, -78);
  await swipe('.phone-row:nth-child(2) .conv-item', -78);
  check(opened()?.textContent.includes('拍摄安排') && document.querySelectorAll('.phone-row[data-open]').length === 1, 'one open row');
  one('.conv-list').dispatchEvent(new Event('scroll'));
  await frame();
  check(!opened(), 'scroll dismissal');
  await swipe(first, -78);
  one('.phone-row-tools a:last-child').click();
  await until(() => one('.file-drawer .file-thumb'), 'file shortcut');
  await swipe('.file-drawer .panel-head button', 0, 99, 'scroll');
  await swipe('.file-drawer .panel-head', 0, 51);
  check(one('.file-drawer'), 'file drawer closed too early');
  one('.file-thumb').click();
  const picture = '.viewer-pane img';
  const at = name => one(picture)?.alt.includes(name);
  await until(() => at('street'), 'first preview');
  await swipe(picture, -87, 1, 'commit');
  await until(() => at('office'), 'next preview');
  one('.viewer-zoom button:last-child').click();
  await frame();
  await swipe(picture, 90, 0, 'scroll');
  check(at('office'), 'zoomed preview changed');
  one('.viewer-zoom button:nth-child(2)').click();
  await frame();
  await swipe(picture, 90);
  await until(() => at('street'), 'previous preview');
  one('.viewer-bar > button:last-child').click();
  await until(() => !one('.viewer') && !history.state?.cvLayer, 'preview dismissal');
  // Reopen from the file drawer: >38 px switches image exclusively; <=38 px (including 28–38 px) closes only the viewer.
  one('.file-thumb').click();
  await until(() => at('street'), 'reopen preview from drawer');
  await swipe(picture, -87, 1, 'commit');
  await until(() => at('office'), 'second preview for edge boundary');
  await swipe(picture, 104, 0, 'commit', 39);
  await until(() => one('.viewer') && at('street'), '39px swipe must switch image without closing viewer');
  await swipe(picture, -87, 1, 'commit');
  await until(() => at('office'), 'return to second preview');
  one('.viewer-zoom button:last-child').click();
  await frame();
  await swipe(picture, 110, 0, 'scroll', 12);
  await swipe(picture, 110, 0, 'scroll', 32);
  check(one('.viewer') && at('office'), 'zoomed left-edge swipe closed preview');
  one('.viewer-zoom button:nth-child(2)').click();
  await frame();
  await swipe(picture, 104, 0, 'cancel', 38);
  check(one('.viewer') && at('office'), 'cancelling at 38px changed image');
  await swipe(picture, 104, 0, 'commit', 32);
  await until(() => !one('.viewer') && !history.state?.cvLayer, '32px edge swipe did not close preview exclusively');
  check(one('.file-drawer .file-thumb'), '32px preview close also closed file drawer');
  one('.file-thumb').click();
  await until(() => at('street'), 'reopen preview for last edge pixel');
  await swipe(picture, 110, 0, 'commit', 38);
  await until(() => !one('.viewer') && !history.state?.cvLayer, '12px left-edge swipe over drawer did not close preview');
  check(one('.file-drawer .file-thumb'), 'left-edge preview close also closed file drawer');
  await swipe('.file-drawer .panel-head', 0, 105, 'commit');
  check(!one('.file-drawer') && location.hash.endsWith('/c/conv_mobile'), 'close and clear file route');

  const left = '.incoming .bubble', right = '.outgoing .bubble';
  const editor = one('.composer textarea');
  // Intercept the picker instead of opening a native dialog during automation.
  const picker = one('.composer input[type=file]');
  const filters = [];
  const observePicker = event => { event.preventDefault(); filters.push(picker.accept); };
  picker.addEventListener('click', observePicker);
  one('.composer-box .attach-video').click();
  one('.composer-box .attach').click();
  picker.removeEventListener('click', observePicker);
  check(filters.length === 2 && filters[0] === 'video/*' && filters[1] === '', 'video picker must not constrain generic uploads');
  Object.defineProperty(picker, 'files', { configurable: true, value: [new File([], 'empty.mp4', { type: 'video/mp4' })] });
  picker.dispatchEvent(new Event('change', { bubbles: true }));
  delete picker.files;
  await until(() => one('.pending.error'), 'empty video rejected before upload');
  check(!one('.pending-video') && document.querySelectorAll('.pending-actions button').length === 1, 'empty video is removable only');
  one('.pending-actions button').click();
  await until(() => !one('.pending'), 'empty video removal');

  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(editor, '草稿勿发');
  editor.dispatchEvent(new Event('input', { bubbles: true }));
  await frame();
  await swipe(left, -82, 0, 'scroll');
  await swipe(right, 82, 0, 'scroll');
  await swipe(left, 12, 89, 'scroll');
  await swipe(left, 51);
  await swipe(right, -83, 0, 'cancel');
  const block = document.createElement('pre');
  one(left).appendChild(block);
  await swipe(left + ' pre', 76, 0, 'scroll');
  block.remove();
  const selection = getSelection();
  selection.selectAllChildren(one(left));
  await swipe(left, 78, 0, 'scroll');
  selection.removeAllRanges();
  await frame();
  check(!one('.quote-bar'), 'unexpected quote');
  await swipe(left, 77, 1, 'commit');
  await swipe(left, 71);
  check(one('.quote-chip-text')?.textContent.includes('开场选') && !one('button.quote-bar-title'), 'quote deduplication');
  const review = one('.quote-review input');
  check(review && !review.checked, 'unexpected automatic review');
  review.click();
  await frame();
  check(review.checked, 'could not select impact review');
  // Real touches arrive outside requestAnimationFrame. Measure after the flex layout settles.
  const swipeSecond = async () => {
    await new Promise(resolve => setTimeout(resolve, 0));
    await swipe(right, -79, 0, 'commit');
    await frame();
  };
  await swipeSecond();
  check(!one('.quote-review'), 'review must be single-source only');
  const quote = () => one('.quote-bar')?.textContent;
  const before = quote();
  const chips = () => [...document.querySelectorAll('.quote-chip')].map(el => el.dataset.quoteId);
  check(chips().join() === 'note-0,note-1', 'second swipe hidden or changed primary reply');
  check(one('.quote-chip[data-quote-feedback=added]')?.dataset.quoteId === 'note-1', 'missing swipe feedback');
  const checkVisible = () => {
    const row = one('.quote-chips');
    const strip = row.getBoundingClientRect();
    const latest = one('[data-quote-id=note-1]').getBoundingClientRect();
    check(latest.left >= strip.left - 1 && latest.right <= strip.right + 1 && latest.top >= strip.top - 1 && latest.bottom <= strip.bottom + 1,
      'new quote outside the list ' + JSON.stringify({strip, latest, top: row.scrollTop, height: row.scrollHeight}));
  };
  checkVisible();
  check(!one('button.quote-bar-title'), 'two quotes both stay in view');
  await swipeSecond();
  check(chips().join() === 'note-0,note-1' && one('.quote-chip[data-quote-feedback=repeat]')?.dataset.quoteId === 'note-1',
    'repeating a quote did not point to the original');
  checkVisible();
  one('.header-actions .work-toggle').click();
  await until(() => one('.work-panel .panel-head'), 'task list');
  const addSchedule = one('.schedule-head .btn');
  if (addSchedule) {
    addSchedule.click();
    await until(() => one('.schedule-form'), 'schedule editor');
    const titleInput = one('.schedule-form input');
    const instrInput = one('.schedule-form textarea');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(titleInput, '每日巡检');
    titleInput.dispatchEvent(new Event('input', { bubbles: true }));
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(instrInput, '汇总今日进度');
    instrInput.dispatchEvent(new Event('input', { bubbles: true }));
    await frame();
    await swipe('.work-panel .panel-head', 0, 105, 'scroll');
    await swipe('.work-panel .panel-head', 112, 0, 'scroll', 12);
    await swipe('.work-panel .panel-body', 112, 0, 'scroll', 12);
    await swipe('.schedule-form label span', 112, 0, 'scroll', 12);
    check(one('.schedule-form') && titleInput.value === '每日巡检' && instrInput.value === '汇总今日进度', 'discarded schedule editor');
    [...one('.schedule-form').querySelectorAll('button')].find(b => b.textContent.includes('取消')).click();
    await until(() => !one('.schedule-form'), 'close schedule editor');
  }
  one('.work-panel .work-row').click();
  await until(() => one('.work-panel .work-detail'), 'task detail');
  check(!one('.work-panel[data-pull-close]'), 'task detail must not enable pull-down');
  await swipe('.work-panel .panel-head', 0, 105, 'scroll');
  check(one('.work-panel .work-detail'), 'pull-down closed task detail');
  one('.work-detail .work-cta button').click();
  await until(() => one('.work-actions textarea'), 'detail compose');
  const detailInput = one('.work-actions textarea');
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(detailInput, '补充要求草稿');
  detailInput.dispatchEvent(new Event('input', { bubbles: true }));
  await frame();
  await swipe('.work-panel .panel-head', 112, 0, 'scroll', 12);
  await swipe('.work-panel .work-detail', 112, 0, 'scroll', 12);
  check(one('.work-actions textarea')?.value === '补充要求草稿', 'left-edge swipe discarded detail draft');
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(detailInput, '');
  detailInput.dispatchEvent(new Event('input', { bubbles: true }));
  await frame();
  [...one('.work-actions').querySelectorAll('button')].find(b => b.textContent.includes('收起')).click();
  await until(() => !one('.work-actions'), 'collapse detail compose');
  await swipe('.work-panel .work-detail', 112, 0, 'commit', 12);
  await until(() => !one('.work-panel .work-detail') && one('.work-panel .work-row'), 'detail left-edge swipe did not return to task list');
  await swipe('.work-panel .panel-head', 112, 0, 'commit', 32);
  await until(() => !one('.work-panel'), 'second left-edge swipe did not close task list');
  one('.header-actions .work-toggle').click();
  await until(() => one('.work-panel .panel-head'), 'reopen task list');
  await swipe('.work-panel .panel-head', 0, 108, 'commit', 32);
  check(!one('.work-panel'), 'task panel dismissal');
  one('.header-actions [aria-haspopup="menu"]').click();
  await until(() => one('.menu-grip'), 'action sheet');
  await swipe('.menu-grip', 1, 90);
  await until(() => !one('.menu-sheet') && !history.state?.cvLayer, 'sheet dismissal');
  check(before === quote() && editor.value === '草稿勿发', 'changed draft or quote');
  one('.quote-chip-rm').click();
  await until(() => one('.quote-review input'), 'single-source review unavailable');
  check(!one('.quote-review input').checked, 'other source inherited previous consent');
}

const failures = [];
for (const engine of [webkit, chromium]) {
  const browser = await engine.launch();
  try {
    for (const [width, height] of [[320,568], [402,874], [844,390], [1280,800]]) {
      // The web test deliberately leaves an unsent draft and a quote. Keep it out of the native scenario.
      const modes = ['web', 'native', 'draft', 'revisions'];
      if (width === 402) modes.push('native-en', 'web-settings');
      for (const mode of modes) {
        const draft = mode === 'draft';
        const revisions = mode === 'revisions';
        const injected = mode.startsWith('native') || mode === 'web-settings';
        const locale = mode === 'native-en' || (revisions && width === 402) ? 'en-US' : 'zh-CN';
        const page = await browser.newPage({ viewport: { width, height }, hasTouch: width !== 1280,
          isMobile: width !== 1280, locale, serviceWorkers: 'block', reducedMotion: 'reduce' });
        const errors = [], writes = [];
        page.on('pageerror', e => errors.push(e.message));
        try {
          const fixture = draft ? draftRoutes() : revisions ? revisionRoutes() : routes;
          await mockApi(page, mode === 'web' ? {
            ...fixture,
            [prefix]: { ...conv, can_check_correction: true },
            [prefix + '/work-items']: list([swipeWork]),
            ['/api/work-items/' + swipeWork.work_item_id]: swipeWorkOverview,
            ['/api/work-items/' + swipeWork.work_item_id + '/traces']: list([]),
          } : fixture);
          await page.route('**/api/**', r => {
            const request = r.request();
            const { pathname } = new URL(request.url());
            if (revisions && request.method() === 'DELETE') {
              writes.push(pathname);
              return r.fulfill({ json: {} });
            }
            if (draft && request.method() === 'POST' && pathname === prefix + '/work-items') {
              writes.push(request.postDataJSON());
              return r.fulfill({ status: 503, json: { detail: 'test retry' } });
            }
            if (request.method() !== 'GET') { writes.push(request.url()); return r.abort(); }
            if (/\/(office|street|rev[0-9]+)\/(view|thumbnail|content)/.test(pathname)) return r.fulfill({
              contentType: 'image/png', body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'),
            });
            return r.fallback();
          });
          await page.goto((process.env.BASE_URL ?? 'http://127.0.0.1:5173') + '/#/');
          await page.locator('.conv-item').first().waitFor();
          if (draft) {
            assert.ok(await page.evaluate(checkDraftQuotes) > 200, 'test did not scroll away from the reading position');
            assert.equal(writes.length, 1);
            assert.equal(writes[0].instructions, '只处理选好的文件');
            assert.deepEqual(writes[0].material_ids, ['att_selected']);
          } else if (revisions) await page.evaluate(checkCompare);
          else if (injected) await page.evaluate(checkNavigation, [...navigationAssets, mode !== 'web-settings']);
          else if (width === 1280) assert.equal(await page.locator('.phone-row').count(), 0);
          else await page.evaluate(checkSwipes);
          assert.deepEqual(errors, []);
          if (revisions) assert.deepEqual(writes, ['/api/attachments/rev1']);
          else if (!draft) assert.deepEqual(writes, []);
          console.log('PASS', engine.name(), width, height, mode);
        } catch (error) {
          console.error('FAIL', engine.name(), width, height, mode, error, {errors, writes});
          failures.push([engine.name(), width, mode]);
        } finally {
          await page.close();
        }
      }
    }
  } finally { await browser.close(); }
}
assert.deepEqual(failures, [], 'Phone regression failures');

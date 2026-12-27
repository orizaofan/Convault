// Synthetic API, real browser. Keep the same entry paths and viewports as the V1 baseline.
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { conversation, conversationResponses, file, list, message, mockApi, prefix } from './conversation-fixture.mjs';

const base = process.env.BASE_URL ?? 'http://127.0.0.1:5173';
const conv = { ...conversation, title: '上线评审', last_seq: 2, message_count: 2, attachment_count: 0 };
const task = {
  work_item_id: 'wi_review', title: '复核报告', status: 'waiting_for_user',
  conversation_id: conv.id, conversation_title: conv.title, created_at: message.created_at, updated_at: message.created_at,
  executor: { token_id: 'bot0', name: '数据分析员', has_access: true },
  phase: { code: 'needs_answer', outstanding_inputs: 0 }, action: 'answer',
  excerpt: { kind: 'question', text: '是否按地区统计？', message_id: 'ask' },
};
const question = { ...message, seq: 2, id: 'ask', text: task.excerpt.text, attachments: [],
  source: { kind: 'agent', token_id: 'bot0' }, work: { kind: 'question', work_item_id: task.work_item_id } };
const open = { message_id: 'ask', seq: 2, text: question.text, by: { kind: 'token', token_id: 'bot0', token_name: '数据分析员' },
  created_at: message.created_at, files: [] };
const path = '/api/work-items/' + task.work_item_id;
const button = (scope, name) => scope.getByRole('button', { name, exact: true });
for (const [engine, width] of [[webkit, 320], [webkit, 402], [chromium, 402], [chromium, 1280]]) {
  const browser = await engine.launch();
  try {
    const phone = width < 500;
    const page = await browser.newPage({ viewport: { width, height: 874 }, isMobile: phone,
      hasTouch: phone, locale: 'zh-CN', serviceWorkers: 'block' });
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    const viewerSpace = { id: 7, name: '只读项目', role: 'viewer', status: 'active' };
    const note = { ...file, original_name: '参考.txt' };
    const original = { ...file, original_name: '原稿.txt', id: 'att_original', message_id: null };
    const answerFile = { ...file, original_name: '答复.txt', id: 'att_answer', message_id: null };
    await page.addInitScript(({original, answerFile, message}) => {
      if (sessionStorage.getItem('cv-upload-test')) return;
      sessionStorage.setItem('cv-upload-test', 'seeded');
      function seed(key, v) {
        localStorage.setItem('convault.draft.u1.' + key + ':' + original.conversation_id, JSON.stringify({ at: Date.now(), v }));
      }
      seed('materials', [message]);
      seed('uploads', [original, answerFile].map((attachment, i) => ({
        key: attachment.id, name: attachment.original_name, type: 'text/plain', size: attachment.size_bytes, attachment,
        ...(i ? {answer:'answer:wi_review:ask'} : {}),
      })));
    }, { original, answerFile, message });
    await mockApi(page, {
      '/api/attachments/att_original': original, '/api/attachments/att_answer': answerFile,
      ['/api/attachments/' + note.id]: note,
      '/api/spaces': list([viewerSpace]), '/api/spaces/7': viewerSpace,
      ...conversationResponses(conv, [{ ...message, text: '周报', attachments: [note] }, question], [note]),
      '/api/conversations': list([conv]), [prefix + '/schedules']: list([]), [prefix + '/work-items']: list([task]),
    });
    let reads = 0;
    let latest = open;
    const posts = [];
    const replaceQuestion = phone && width === 402;
    await page.route('**/api/work-items/continue*', route => {
      reads++;
      if (route.request().headers()['x-convault-space'] === '7') {
        return route.fulfill({ json: { attention: 0,
          sections: [{ key: 'in_motion', items: [{ ...task, action: 'follow' }] }] } });
      }
      const second = new URL(route.request().url()).searchParams.get('needs_you') === '2';
      const other = { ...task, work_item_id: 'wi_second', title: '第二页的任务' };
      return route.fulfill({ json: { attention: 2, membership: [task.work_item_id, other.work_item_id],
        sections: [{ key: 'needs_you', items: [second ? other : task], total: 2, page: second ? 2 : 1, page_size: 1 }] } });
    });
    await page.route('**' + path, route => route.fulfill({ json: { work_item: task, open_question: latest } }));
    await page.route('**' + path + '/inputs', route => {
      const body = route.request().postDataJSON();
      if (replaceQuestion && body.question_id === 'ask') {
        latest = {...open, message_id:'newer', seq:3, text:'是否按月统计？'};
        return route.fulfill({status:409, json:{code:'question_superseded', current_question:latest}});
      }
      posts.push(body);
      return route.fulfill({ status: 201, json: { saved: true } });
    });
    const tasks = page.locator(phone ? '.sidebar' : '.return-view');
    const input = page.locator('.composer-box textarea');
    const reply = page.locator('.reply-bar');
    const start = async (navigate = true) => {
      if (navigate) await page.goto(base + '/#/');
      if (phone && await button(tasks, '任务').getAttribute('aria-pressed') !== 'true') await page.locator('.attention-row').click();
      await tasks.getByText(task.title, { exact: true }).waitFor({ state: 'attached' });
    };
    await start();
    assert.equal(reads, 1);
    assert.equal(await tasks.locator('.work-item-row').getAttribute('href'), '#/c/' + conv.id + '/w/' + task.work_item_id);
    assert.equal(await page.locator('.sidebar .tab-count').innerText(), '2');
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    if (process.env.SHOTS) {
      await page.waitForTimeout(400);
      await page.screenshot({ path: process.env.SHOTS + '/tasks-' + width + '.png' });
    }
    // A group folds under its heading, keeps its count in view, and stays folded after a reload.
    const fold = tasks.locator('.task-section-head > button').first();
    const heading = await fold.innerText();
    await fold.click();
    await tasks.locator('.work-item-row').waitFor({ state: 'hidden' });
    await page.reload();
    await start(false);
    assert.equal(await fold.getAttribute('aria-expanded'), 'false');
    assert.equal(await fold.innerText(), heading);
    await fold.click();
    await tasks.locator('.work-item-row').waitFor();
    await button(tasks, '回答').click();
    await reply.waitFor();
    assert.match(await reply.innerText(), /#2/);
    const pending = page.locator('.pending-list');
    assert.match(await pending.innerText(), /答复.txt/);
    assert.doesNotMatch(await pending.innerText(), /原稿.txt/);
    await page.waitForFunction(() => document.activeElement?.matches('.composer-box textarea'));
    assert.ok(await input.isEditable());
    if (process.env.SHOTS) await page.screenshot({ path: process.env.SHOTS + '/reply-' + width + '.png' });
    if (phone) {
      await input.fill('第一行');
      await input.press('Enter');
      assert.equal(await input.inputValue(), '第一行\n');
      assert.equal(posts.length, 0);
    }
    await input.fill('是，按地区统计。');
    if (phone) {
      await input.evaluate(el => el.setSelectionRange(4, 4));
      await button(page, '预览 参考.txt').first().tap();
      await page.locator('.viewer').waitFor();
      await button(page, '关闭预览').tap();
      await button(page, '会话操作').tap();
      await page.getByRole('menuitem', {name:'白板', exact:true}).tap();
      await page.locator('.drawing-bar').waitFor();
      await page.goBack();
      await reply.waitFor();
      await page.context().setOffline(true);
      await page.evaluate(() => {
        window.dispatchEvent(new Event('pagehide'));
        window.dispatchEvent(new Event('pageshow'));
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await page.context().setOffline(false);
      await page.setViewportSize({width, height: 346});
      await page.waitForFunction(() => {
        const extras = document.querySelector('.composer-extras').getBoundingClientRect();
        return ['.reply-q', '.pending.done'].every(selector => {
          const rect = document.querySelector(selector)?.getBoundingClientRect();
          return rect && rect.top >= extras.top - 1 && rect.bottom <= extras.bottom + 1;
        });
      });
      assert.equal(await input.inputValue(), '是，按地区统计。');
      assert.deepEqual(await input.evaluate(el => [el.selectionStart, el.selectionEnd]), [4, 4]);
      assert.match(await reply.innerText(), /#2/);
      const send = button(page, '发送回答');
      const bounds = await send.boundingBox();
      assert.ok(bounds.y >= 0 && bounds.y + bounds.height <= 346, 'send control in reduced viewport');
      assert.equal(posts.length, 0);
      await page.setViewportSize({width, height:874});
    }
    await button(page, '发送回答').click();
    if (replaceQuestion) {
      const change = button(reply, '改为回复问题 #3');
      await change.waitFor();
      // The proposed replacement changed yet again before the user confirmed it.
      latest = {...open, message_id:'newest', seq:4, text:'是否只统计本季度？'};
      await change.tap();
      await button(reply, '改为回复问题 #4').waitFor();
      assert.match(await reply.locator('.reply-who').innerText(), /#2/);
      await button(reply, '改为回复问题 #4').tap();
      await reply.getByText(latest.text, {exact:true}).waitFor();
      assert.equal(await input.inputValue(), '是，按地区统计。');
      assert.equal(posts.length, 0);
      await input.fill('只统计本季度。');
      await button(page, '发送回答').tap();
    }
    await reply.waitFor({ state: 'detached' });
    assert.equal(posts.length, 1);
    assert.equal(posts[0].question_id, replaceQuestion ? 'newest' : 'ask');
    assert.equal(posts[0].kind, 'answer');
    assert.ok(posts[0].client_message_id);
    assert.deepEqual(posts[0].material_ids, []);
    assert.deepEqual(posts[0].attachment_ids, replaceQuestion ? [] : ['att_answer']);
    assert.match(await pending.innerText(), /原稿.txt/);
    assert.doesNotMatch(await pending.innerText(), /答复.txt/);
    await input.fill('保留原来的草稿');
    await start();
    await button(tasks, '下一页').click();
    await tasks.getByText('第二页的任务', { exact: true }).waitFor();
    assert.equal(await page.locator('.sidebar .tab-count').innerText(), '2');
    await button(tasks, '上一页').click();
    await tasks.getByText(task.title, { exact: true }).waitFor();
    latest = { ...open, message_id: 'new-question', seq: 3 };
    await button(tasks, '回答').click();
    await page.getByText(/这个问题已被新问题取代/).first().waitFor();
    assert.equal(await reply.count(), 0);
    assert.equal(await input.inputValue(), '保留原来的草稿');
    assert.equal(posts.length, 1);
    await page.goto(base + '/#/w/7/');
    await page.locator('.space-switcher-name').filter({ hasText: viewerSpace.name }).waitFor();
    if (phone) await button(tasks, '任务').click();
    await tasks.getByText('等待成员回答', { exact: true }).first().waitFor();
    assert.equal(await button(tasks, '回答').count(), 0);
    assert.equal(await page.locator('.sidebar .tab-count').count(), 0);
    assert.deepEqual(errors, []);
    console.log('PASS', engine.name(), width, phone ? '2 clicks' : '1 click', '1 initial read, bound answer, paging, superseded question and read-only space');
  } finally { await browser.close(); }
}

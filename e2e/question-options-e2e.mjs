// An executor's question with ready answers, on synthetic API responses: one tap sends the label bound to the
// question, a lost receipt retries with the same key, a question closed meanwhile says so, a message being
// written stays in the composer, and the answered question keeps showing what was offered and chosen.
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { conversation, conversationResponses, list, message, mockApi, prefix } from './conversation-fixture.mjs';

const base = process.env.BASE_URL ?? 'http://127.0.0.1:5173';
const conv = { ...conversation, title: '上线评审', last_seq: 2, message_count: 2, attachment_count: 0 };
const options = [
  { label: '按地区统计', detail: '能看出华东和华南的差异，多花约半小时。', recommended: true },
  { label: '只看总数', detail: '现在就能交付，之后仍可补充地区数据。' },
  { label: '先列出数据缺口' },
];
const executor = { token_id: 'bot0', name: '数据分析员', has_access: true };
const waiting = {
  work_item_id: 'wi_review', title: '复核报告', status: 'waiting_for_user', conversation_id: conv.id,
  conversation_title: conv.title, created_at: message.created_at, updated_at: message.created_at, executor,
  phase: { code: 'needs_answer', outstanding_inputs: 0 }, action: 'answer',
  excerpt: { kind: 'question', text: '报告要不要按地区统计？', message_id: 'ask' },
};
const question = { ...message, seq: 2, id: 'ask', text: '报告要不要按地区统计？我建议按地区，因为两区走势相反。', attachments: [],
  source: { kind: 'agent', token_id: 'bot0', sender: { token_name: executor.name } },
  work: { kind: 'question', work_item_id: waiting.work_item_id, material_ids: [], run_id: 'run_1', options } };
const overview = { work_item: { ...waiting, objective: '复核报告', web_url: '' }, instructions: [], not_yet_incorporated_seqs: [],
  questions: [], results: [], latest_result: null, materials: [], runs: [], current_run: null, next_actions: [],
  open_question: { message_id: 'ask', seq: 2, kind: 'question', text: question.text, options, created_at: message.created_at,
    by: { kind: 'token', token_id: 'bot0', token_name: executor.name } } };
const path = '/api/work-items/' + waiting.work_item_id;

for (const [engine, width, scheme] of [[chromium, 1280, 'light'], [chromium, 390, 'dark'], [webkit, 320, 'light'], [webkit, 402, 'light']]) {
  const browser = await engine.launch();
  try {
    const phone = width < 500;
    const page = await browser.newPage({ viewport: { width, height: 874 }, isMobile: phone, hasTouch: phone, locale: 'zh-CN',
      colorScheme: scheme, serviceWorkers: 'block', deviceScaleFactor: process.env.SHOTS_DIR ? 2 : 1 });
    page.setDefaultTimeout(6000);
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    const shot = name => process.env.SHOTS_DIR && page.screenshot({ path: `${process.env.SHOTS_DIR}/${name}-${width}.png`, animations: 'disabled' });
    let task = waiting;
    const stream = [{ ...message, text: '请复核这份报告', attachments: [] }, question];
    await mockApi(page, { ...conversationResponses(conv, stream, []), '/api/conversations': list([conv]), [prefix + '/schedules']: list([]), [path + '/traces']: { items: [] } });
    await page.route('**' + prefix + '/work-items', r => r.fulfill({ json: list([task]) }));
    await page.route('**' + path, r => r.fulfill({ json: { ...overview, work_item: { ...overview.work_item, ...task },
      open_question: task === waiting ? overview.open_question : null } }));
    const posts = [];
    const replies = [];
    await page.route('**' + path + '/inputs', async r => {
      posts.push(r.request().postDataJSON());
      const next = replies.shift();
      if (next === 'lost') return r.abort('connectionreset');
      if (next === 'closed') return r.fulfill({ status: 409, json: { code: 'question_superseded', current_question: null } });
      const saved = { ...message, id: 'answer', seq: 3, text: posts.at(-1).text, attachments: [],
        work: { kind: 'answer', work_item_id: task.work_item_id, material_ids: [], run_id: null, answers_question_id: 'ask' } };
      task = { ...waiting, status: 'pending', phase: { code: 'waiting_claim', outstanding_inputs: 0 }, action: 'follow', excerpt: null };
      return r.fulfill({ status: 201, json: { saved: true, message: saved } });
    });
    await page.goto(`${base}/#/c/${conv.id}`);
    const group = page.locator('#msg-2').getByRole('group', { name: '可选的回答' });
    const option = label => group.getByRole('button', { name: label });
    await group.waitFor();
    assert.equal(await group.getByRole('button').count(), 3);
    assert.match(await option('按地区统计').innerText(), /建议/);
    assert.equal(await group.getByText('建议', { exact: true }).count(), 1);
    for (const box of await Promise.all(options.map(o => option(o.label).boundingBox()))) {
      assert.ok(box.height >= 44 && box.x >= 0 && box.x + box.width <= width, JSON.stringify(box));
    }
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    await shot('options');

    const input = page.locator('.composer textarea');
    await input.fill('写到一半的消息');
    replies.push('closed', 'lost');
    await option('只看总数').click();
    await group.getByRole('alert').filter({ hasText: '这个问题已经关闭' }).waitFor();
    await option('按地区统计').click();
    await group.getByRole('alert').filter({ hasText: '再点一次不会重复提交' }).waitFor();
    await option('按地区统计').click();
    await page.locator('#msg-3').getByText('按地区统计').waitFor();
    assert.deepEqual(posts.map(p => [p.kind, p.text, p.question_id]),
      [['answer', '只看总数', 'ask'], ['answer', '按地区统计', 'ask'], ['answer', '按地区统计', 'ask']]);
    assert.equal(posts[1].client_message_id, posts[2].client_message_id);
    assert.notEqual(posts[0].client_message_id, posts[1].client_message_id);
    assert.equal(await input.inputValue(), '写到一半的消息');
    await page.locator('#msg-2').getByText('已回答').waitFor();
    assert.equal(await group.getByRole('button', { disabled: true }).count(), 3);
    assert.equal(await group.locator('[data-picked]').count(), 1);
    assert.match(await group.locator('[data-picked]').innerText(), /按地区统计/);
    await shot('answered');

    // The task panel offers the same answers through the same request.
    task = waiting;
    await input.fill('');
    await page.goto('about:blank');
    await page.goto(`${base}/#/c/${conv.id}/w/${task.work_item_id}`);
    const panel = page.locator('.work-question');
    await panel.getByRole('button', { name: '只看总数' }).waitFor();
    await panel.getByRole('button', { name: '自己写回答' }).waitFor();
    await shot('panel');
    await panel.getByRole('button', { name: '只看总数' }).click();
    await panel.waitFor({ state: 'detached' });
    assert.equal(posts.at(-1).text, '只看总数');
    assert.deepEqual(errors, []);
    console.log('PASS', engine.name(), width, scheme, 'one tap, lost receipt, closed question, draft kept and task panel');
  } finally { await browser.close(); }
}

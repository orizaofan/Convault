// Typing under an open question answers it, and the composer says so. Splitting work never looks finished.
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { conversation, conversationResponses, list, message, mockApi, prefix } from './conversation-fixture.mjs';

const base = process.env.BASE_URL ?? 'http://127.0.0.1:5173';
const conv = { ...conversation, title: '上线评审', last_seq: 2, message_count: 2, attachment_count: 0 };
const executor = { token_id: 'bot0', name: '数据分析员', has_access: true, permissions: ['read', 'execute_work'] };
const at = { created_at: message.created_at, updated_at: message.created_at };
const task = { work_item_id: 'wi_review', title: '复核报告', status: 'waiting_for_user', conversation_id: conv.id,
  conversation_title: conv.title, ...at, executor, phase: { code: 'needs_answer', outstanding_inputs: 0 }, action: 'answer' };
const said = { ...message, attachments: [], text: '周报' };
const question = { ...said, seq: 2, id: 'ask', text: '是否按地区统计？', source: { kind: 'agent', token_id: 'bot0' },
  work: { kind: 'question', work_item_id: task.work_item_id } };
const button = (scope, name) => scope.getByRole('button', { name, exact: true });

async function open(browser, width, messages, work, overrides = {}) {
  const page = await browser.newPage({ viewport: { width, height: 874 }, hasTouch: width < 500, locale: 'zh-CN', serviceWorkers: 'block' });
  page.setDefaultTimeout(5000);
  const errors = [], answers = [], plain = [];
  page.on('pageerror', e => errors.push(e.message));
  await mockApi(page, { ...conversationResponses(conv, messages, []), '/api/conversations': list([conv]),
    [prefix + '/schedules']: list([]), [prefix + '/work-items']: list(work), ...overrides });
  await page.route('**/api/work-items/wi_review/inputs', route => {
    answers.push(route.request().postDataJSON());
    return route.fulfill({ status: 201, json: { saved: true } });
  });
  await page.route('**' + prefix + '/messages', route => {
    if (route.request().method() !== 'POST') return route.fallback();
    const body = route.request().postDataJSON();
    plain.push(body);
    return route.fulfill({ status: 201, json: { ...said, id: 'sent' + plain.length, seq: 2 + plain.length, text: body.text, client_message_id: body.client_message_id } });
  });
  await page.goto(base + '/#/c/' + conv.id);
  return { page, errors, answers, plain, input: page.locator('.composer-box textarea'), reply: page.locator('.reply-bar'), hint: page.locator('.question-hint') };
}

for (const [engine, width] of [[webkit, 320], [chromium, 402], [chromium, 1280]]) {
  const browser = await engine.launch();
  const shot = async (page, name) => process.env.SHOTS && page.screenshot({ path: `${process.env.SHOTS}/${name}-${width}.png` });
  try {
    // Straight under the question: typing binds the answer, without losing a character or the caret.
    let t = await open(browser, width, [said, question], [task]);
    await t.page.locator('#msg-2').waitFor();
    await t.page.locator('.question-reply').waitFor();
    await t.input.click();
    await t.page.keyboard.type('yes, by region');
    await t.reply.waitFor();
    assert.equal(await t.input.inputValue(), 'yes, by region');
    assert.match(await t.reply.innerText(), /数据分析员 · 问题 #2/);
    assert.ok(await t.page.evaluate(() => document.activeElement?.matches('.composer-box textarea') &&
      document.documentElement.scrollWidth <= innerWidth + 1));
    await shot(t.page, 'typed');
    await button(t.page, '发送回答').click();
    await t.reply.waitFor({ state: 'detached' });
    assert.equal(t.answers.length, 1);
    assert.equal(t.answers[0].question_id, 'ask');
    assert.equal(t.answers[0].text, 'yes, by region');
    assert.equal(t.plain.length, 0);
    assert.deepEqual(t.errors, []);
    await t.page.close();

    // Turned down: the text stays, it is sent as a message, and the composer says what that means.
    t = await open(browser, width, [said, question], [task]);
    await t.page.locator('.question-reply').waitFor();
    await t.input.click();
    await t.page.keyboard.type('unrelated');
    await button(t.reply, '改为普通消息').click();
    await t.reply.waitFor({ state: 'detached' });
    assert.equal(await t.input.inputValue(), 'unrelated');
    await t.hint.waitFor();
    await t.input.press('End');
    await t.page.keyboard.type(' note');
    assert.equal(await t.reply.count(), 0, 'a declined reply does not come back');
    await shot(t.page, 'hint');
    await button(t.page, '发送').click();
    await t.page.locator('#msg-3').waitFor();
    assert.deepEqual(t.plain.map(b => b.text), ['unrelated note']);
    assert.equal(t.answers.length, 0);
    // The question is no longer the last message: nothing is assumed, one tap turns the text into the answer.
    await t.input.click();
    await t.page.keyboard.type('by region');
    await t.hint.waitFor();
    assert.equal(await t.reply.count(), 0);
    await button(t.hint, '改为回答').click();
    await t.reply.waitFor();
    assert.equal(await t.input.inputValue(), 'by region');
    await button(t.page, '发送回答').click();
    await t.reply.waitFor({ state: 'detached' });
    assert.equal(t.answers[0].question_id, 'ask');
    assert.deepEqual(t.errors, []);
    await t.page.close();

    // Mentioning an agent, first or after some text, is a new assignment, never an answer.
    t = await open(browser, width, [said, question], [task], { [prefix + '/executors']: { executors: [executor] } });
    await t.page.locator('.question-reply').waitFor();
    await t.input.click();
    await t.page.keyboard.type('check again ');
    await t.reply.waitFor();
    await t.page.keyboard.type('@');
    assert.equal(await t.input.inputValue(), 'check again @');
    await t.page.locator('.mention-menu, [role=listbox]').getByText(executor.name).first().waitFor();
    assert.equal(await t.reply.count(), 0);
    assert.equal(await t.hint.count(), 0);
    assert.deepEqual(t.errors, []);
    await t.page.close();

    // The planning task ends when the work is split up: its panel follows the work instead of a finished task.
    const collab = (summary, planning) => ({ planning, candidates: [], summary_work_item_id: summary.work_item_id,
      summary_title: summary.title, reviewer_user_id: 1, reviewer_name: 'u', can_confirm: false, can_edit: true, evidence: 'e',
      basis_changed: false, state: 'in_progress', confirmations: [], omissions: [], branches: [], summary, missing_branch_count: 0 });
    const overview = (item, collaboration, results = []) => ({ work_item: item, conversation: { id: conv.id, title: conv.title },
      instructions: [], relationships: [], collaboration, not_yet_incorporated_seqs: [], questions: [], open_question: null, results,
      latest_result: results[0] ?? null, materials: [], runs: [], current_run: null, next_actions: [], history: [] });
    const planning = { ...task, work_item_id: 'wi_plan', title: '两项检查', status: 'in_progress', phase: { code: 'running', outstanding_inputs: 0 }, action: 'follow' };
    const planned = { ...planning, status: 'completed', phase: { code: 'delivered', outstanding_inputs: 0 }, latest_result_message_id: 'plan',
      updated_at: '2026-01-02T00:00:00Z' };
    const final = { ...planning, work_item_id: 'wi_final', title: '汇总两项检查', status: 'pending', phase: { code: 'waiting_dependency', outstanding_inputs: 0 },
      dispatch: { branch_ids: ['wi_a', 'wi_b'], planner_id: 'wi_plan' } };
    const receipt = { seq: 2, message_id: 'plan', kind: 'result', round: 1, text: '已分配协作任务', files: [], handled_seqs: [], sources: [],
      by: { kind: 'token', token_id: 'bot0', token_name: executor.name }, created_at: message.created_at };
    t = await open(browser, width, [said, { ...said, id: 'm2', seq: 2 }], [planning]);
    let split = false;
    const json = f => route => route.fulfill({ json: f() });
    await t.page.route('**' + prefix + '/work-items*', json(() => list(split ? [planned, final] : [planning])));
    await t.page.route('**/api/work-items/wi_*/traces*', json(() => ({ items: [] })));
    await t.page.route('**/api/work-items/wi_*/collaboration', json(() => split ? collab(final, false) : collab(planning, true)));
    await t.page.route('**/api/work-items/wi_plan', json(() => split ? overview(planned, collab(final, false), [receipt]) : overview(planning, collab(planning, true))));
    await t.page.route('**/api/work-items/wi_final', json(() => overview(final, collab(final, false))));
    await t.page.goto(base + '/#/c/' + conv.id + '/w/wi_plan');
    const detail = t.page.locator('.work-detail[data-task-id=wi_plan]');
    await detail.getByText('协调智能体正在安排分工').waitFor();
    split = true;
    await t.page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await t.page.locator('.work-detail[data-task-id=wi_final]').waitFor();
    assert.deepEqual(t.errors, []);
    await t.page.close();

    // Opened later, the closed planning task points at the work and shows its state, not a tick.
    t = await open(browser, width, [said, { ...said, id: 'm2', seq: 2 }], [planned, final]);
    await t.page.route('**/api/work-items/wi_*/traces*', json(() => ({ items: [] })));
    await t.page.route('**/api/work-items/wi_*/collaboration', json(() => collab(final, false)));
    await t.page.route('**/api/work-items/wi_plan', json(() => overview(planned, collab(final, false), [receipt])));
    await t.page.route('**/api/work-items/wi_final', json(() => overview(final, collab(final, false))));
    await t.page.goto(base + '/#/c/' + conv.id + '/w/wi_plan');
    await detailOf(t.page, 'wi_plan').getByRole('heading', { name: '分工安排' }).waitFor();
    assert.match(await t.page.locator('.progress-trigger').getAttribute('aria-label'), /等待依赖/);
    assert.equal(await t.page.getByText(/基于第 1 轮继续/).count(), 0);
    await shot(t.page, 'planned');
    await t.page.locator('.work-cta').getByRole('button', { name: '查看汇总任务' }).click();
    await detailOf(t.page, 'wi_final').waitFor();
    assert.deepEqual(t.errors, []);
    await t.page.close();
    console.log('PASS', engine.name(), width, 'typed answers, ordinary messages and split work');
  } finally { await browser.close(); }
}
function detailOf(page, id) { return page.locator(`.work-detail[data-task-id=${id}]`); }

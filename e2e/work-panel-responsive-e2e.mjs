// BASE_URL=http://127.0.0.1:5173 node e2e/work-panel-responsive-e2e.mjs
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { conversation, conversationResponses, list, message, mockApi, prefix } from './conversation-fixture.mjs';

const base = process.env.BASE_URL ?? 'http://127.0.0.1:5173';
const workId = 'wi_long';
const longId = 'session' + 'x'.repeat(144);
const customTool = 'external_step_'.repeat(5);
const trace = {
  work_item_id: workId, conversation_id: conversation.id, token_id: 'tok_1', token_name: 'Tester',
  source: 'mcp', ok: true, created_at: new Date(0).toISOString(),
};
const traces = [
  { ...trace, id: 't1', tool_name: 'submit_work_result', duration_ms: 321, summary: { summary_chars: 42 } },
  { ...trace, id: 't2', tool_name: customTool, source: 'agent', ok: false, error_code: 'agent_step', duration_ms: null },
  { ...trace, id: 't3', tool_name: 'get_work_item', duration_ms: 0 },
  { ...trace, id: 't4', tool_name: 'get_messages', created_at: '', duration_ms: null },
];

async function checkTraces(page) {
  const taskTrace = page.locator('.work-traces');
  assert.equal(await taskTrace.getAttribute('open'), null);
  await taskTrace.locator('summary').press('Enter');
  // A phone shows the task's steps as text; the shared time axis needs a wide page.
  const grouped = page.viewportSize().width <= 760 ? '.traces-page .wf-step-btn' : '.wf-grid';
  for (const view of ['.work-traces .wf-step-btn', grouped, '.trace-main']) {
    if (view === grouped) {
      await page.goto(base + '/#/settings/traces');
      const group = page.locator('.wf-group');
      assert.equal(await group.getAttribute('open'), null);
      await group.locator('summary').press('Enter');
    }
    if (view === '.trace-main') await page.locator('.trace-view-switch button').last().click();
    const timed = page.locator(view).filter({ hasText: 'submit_work_result' });
    await timed.press('Enter');
    const field = page.locator('.trace-detail dt').filter({ hasText: 'summary_chars' });
    assert(await field.evaluate(el => el.scrollWidth <= el.clientWidth + 1), 'Field names must wrap');
    assert.match(await timed.innerText(), /42 字/, 'The numbers read as words');
    await timed.press('Space');
    assert.equal(await page.locator('.trace-detail').count(), 0);
    const custom = page.locator(view).filter({ hasText: customTool });
    assert.equal((await custom.innerText()).split(customTool).length, 2, 'Custom tool name must occur once');
    assert.equal(await page.locator(view + ' .wf-bar, ' + view + ' .trace-mini-bar').count(), view.endsWith('.wf-step-btn') ? 0 : 1,
      'Only a positive duration should render a latency bar');
    assert(await page.locator(view + ' .wf-action').evaluateAll(els => els.every(el => el.textContent.length > 20
      || el.getBoundingClientRect().height <= parseFloat(getComputedStyle(el).lineHeight) + 1)), 'A short step name stays on one line');
    assert.match(await page.locator(view).filter({ hasText: 'get_work_item' }).innerText(), /0 ms/);
    assert.match(await page.locator(view).filter({ hasText: 'get_messages' }).innerText(), /—/);
    if (view === '.wf-grid') {
      assert.equal(await page.locator('.wf-instant').count(), 2);
      const label = timed.locator('.trace-dur');
      assert.equal(await label.innerText(), '321 ms');
      assert(await label.evaluate(el => {
        const text = el.getBoundingClientRect();
        const parent = el.parentElement.getBoundingClientRect();
        return text.left >= parent.left - 1 && text.right <= parent.right + 1;
      }), 'The duration of a full-width bar must remain visible');
    }
  }
}

const task = {
  work_item_id: workId, title: 'Review', status: 'pending', next_step: 'https://example.org/' + longId,
  conversation_id: conversation.id, created_at: message.created_at, updated_at: message.created_at,
};
const tagged = {
  ...message, attachments: [],
  work: { work_item_id: workId, kind: 'instruction', material_ids: [], run_id: null, round: null },
};
const routes = {
  ...conversationResponses(conversation, [tagged], []),
  [prefix + '/work-items']: list([task]),
  [prefix + '/schedules']: list([]),
  ['/api/work-items/' + workId]: {
    work_item: task, instructions: [], questions: [], results: [], materials: [], next_actions: [],
    not_yet_incorporated_seqs: [],
    runs: [{ run_id: 'r1', attempt: 1, status: 'completed', session_hint: longId }],
  },
  ['/api/work-items/' + workId + '/traces']: list(traces),
  '/api/ops/traces': { ...list(traces), stats: null },
};

async function checkInsideFocus(control) {
  await control.press('ArrowRight');
  assert(await control.evaluate(el => {
    const css = getComputedStyle(el);
    return el.matches(':focus-visible') && css.outlineStyle !== 'none' &&
      parseFloat(css.outlineWidth) >= 2 && parseFloat(css.outlineOffset) <= -parseFloat(css.outlineWidth);
  }), 'Keyboard focus must stay visible inside the rounded container');
}

async function checkWork(page) {
  await mockApi(page, routes);
  await page.goto(base + '/#/c/' + conversation.id);
  await page.locator('#msg-1').getByRole('button', { name: task.title }).click();
  const panel = page.locator('.work-panel');
  const runs = panel.locator('.work-runs:not(.work-traces)');
  const summary = runs.locator('summary');
  await summary.press('Enter');
  await runs.getByText(longId).waitFor();
  await panel.locator('.progress-trigger').click();
  for (const card of [panel.locator('.work-status-card'), runs]) {
    assert((await card.innerText()).includes(longId));
    assert(await card.evaluate(el => el.scrollWidth <= el.clientWidth + 1), 'Long task data must wrap');
  }
  await checkInsideFocus(summary);
  await panel.getByRole('button', { name: '返回任务列表' }).press('Enter');
  const row = panel.locator('.work-row');
  await checkInsideFocus(row);
  await row.press('Enter');
  await panel.getByRole('heading', { name: task.title }).waitFor();
  await checkTraces(page);
}

for (const engine of [webkit, chromium]) {
  const browser = await engine.launch();
  try {
    for (const width of [402, 320, 1366]) {
      const page = await browser.newPage({
        viewport: { width, height: 874 }, isMobile: width < 500, hasTouch: width < 500,
        locale: 'zh-CN', serviceWorkers: 'block',
      });
      page.setDefaultTimeout(5000);
      await checkWork(page);
      console.log(engine.name(), width, 'work panel passed');
      await page.close();
    }
  } finally {
    await browser.close();
  }
}

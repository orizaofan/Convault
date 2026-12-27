// Exercise real task and composer components against deterministic API replies.
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { mockApi, conversation, conversationResponses, message, prefix } from './conversation-fixture.mjs';

const base = process.env.BASE_URL || 'http://localhost:56123';
const button = (root, name) => root.getByRole('button', { name, exact: true });
const goal = '核对报名，汇总名额';
const agents = ['核对', '复算'].map((name, i) => ({
  name, token_id: 't' + i, permissions: ['read', 'execute_work'], presence: 'silent',
  has_access: true, assignable_by_you: true, has_webhook: true,
}));

for (const [engine, width] of [[chromium, 1280], [webkit, 402]]) {
  const browser = await engine.launch();
  try {
    const page = await browser.newPage({ viewport: { width, height: 874 }, locale: 'zh-CN', serviceWorkers: 'block' });
    page.setDefaultTimeout(7000);
    const errors = [];
    await page.addInitScript(() => {
      window.EventSource = class extends EventTarget {
        constructor() {
          super();
          window.workEvent = data => this.dispatchEvent(new MessageEvent('change', { data: JSON.stringify(data) }));
          queueMicrotask(() => this.onopen?.());
        }
        close() { delete window.workEvent; }
      };
    });
    let reloading = false;
    const reload = async () => {
      reloading = true;
      try { await page.reload(); } finally { reloading = false; }
    };
    // WebKit can report an aborted poll as an access-control error during navigation.
    page.on('pageerror', e => {
      const cancelled = reloading && engine === webkit && e.message.includes('/api/') &&
        e.message.endsWith('due to access control checks.');
      if (!cancelled) errors.push(e.message);
    });
    page.on('console', e => { if (/same key/.test(e.text())) errors.push(e.text()); });
    const task = { work_item_id: 'wi_plan', title: goal, conversation_id: conversation.id,
      executor: agents[0], status: 'pending', created_at: message.created_at, updated_at: message.created_at,
      phase: { code: 'waiting_claim', executor_wake: 'webhook' } };
    const view = { planning: true, summary_work_item_id: task.work_item_id, summary: task, candidates: agents,
      branches: [], confirmations: [], state: 'in_progress', omissions: [], can_edit: true, reviewer_name: 'admin' };
    const ov = { work_item: task, collaboration: view, instructions: [], questions: [], results: [], materials: [],
      next_actions: [], not_yet_incorporated_seqs: [], runs: [], current_run: null, latest_result: null, relationships: [] };
    const path = '/api/work-items/' + task.work_item_id;
    const traces = { items: [] };
    await mockApi(page, { ...conversationResponses(conversation, [], []), [prefix + '/executors']: { executors: agents },
      [prefix + '/schedules']: { items: [] }, [path]: ov, [path + '/collaboration']: view, [path + '/traces']: traces });
    let attempts = 0;
    const policies = [];
    let release;
    const held = new Promise(resolve => { release = resolve; });
    await page.route('**' + prefix + '/coordinated-work', async route => {
      attempts++;
      policies.push(route.request().postDataJSON().allow_rework);
      if (attempts === 1) return route.fulfill({ status: 503, json: { detail: 'retry once' } });
      if (attempts === 3) await held;
      return route.fulfill({ status: 201, json: ov });
    });
    await page.goto(base + '/#/c/' + conversation.id);
    const composer = page.locator('.composer-box textarea');
    const start = button(page, '开始协作');
    async function openTeam() {
      await composer.fill(goal);
      await page.keyboard.insertText('@');
      await button(page.locator('.mention-menu'), '多人协作').click();
      const policy = page.getByRole('checkbox', { name: /允许协调者将一项/ });
      assert.equal(await policy.isChecked(), false);
      if (!attempts) await policy.check();
      await start.click();
    }
    await openTeam();
    await page.getByRole('alert').filter({ hasText: 'retry once' }).waitFor();
    assert.equal(await composer.inputValue(), goal);
    await button(page, '原样重试').click();
    await page.locator('.progress-trigger').click();
    const line = page.locator('.work-now');
    await line.waitFor();
    assert.deepEqual(policies, [true, true]);
    assert.equal(await composer.inputValue(), '', 'submitted composer draft should be consumed');
    assert.match(await line.innerText(), /等待.*唤醒回执/);
    const trace = { id: 1, source: 'webhook', tool_name: 'webhook:work_assigned', token_id: 't0',
      created_at: new Date(Date.parse(task.updated_at) + 1000).toISOString(), work_item_id: task.work_item_id,
      ok: true, summary: { status: 202 }, duration_ms: 100 };
    async function refresh(items) {
      traces.items = items;
      const loaded = page.waitForResponse(r => new URL(r.url()).pathname === path + '/traces');
      await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
      assert.equal(new URL((await loaded).url()).searchParams.get('latest'), 'true');
      await page.locator('.work-traces').waitFor({ state: 'attached' });
    }
    await refresh([{ ...trace, token_id: 'other' }, { ...trace, id: 2, tool_name: 'webhook:attention' },
      { ...trace, id: 3, created_at: '2000-01-01T00:00:00Z' }]);
    assert.doesNotMatch(await line.innerText(), /已送达/);
    await refresh([trace]);
    await line.filter({ hasText: '唤醒通知已送达' }).waitFor();
    for (let i = 0; i < 6; i++) await refresh([trace]);
    assert.equal(await page.locator('.work-detail .collaboration-status').count(), 1);
    // A failed delivery without a classified error code must still render its trace.
    await refresh([trace, { ...trace, id: 2, ok: false, summary: { status: 503 } }]);
    await line.filter({ hasText: '唤醒失败' }).waitFor();
    assert.equal(await page.locator('.work-traces .trace-name .tag.err').first().textContent(), '失败');
    task.status = 'in_progress';
    task.phase = { code: 'running' };
    ov.current_run = { attempt: 1, heartbeat_at: trace.created_at };
    await refresh([trace]);
    await line.filter({ hasText: '正在执行' }).waitFor();
    assert.doesNotMatch(await line.innerText(), /唤醒/);
    // Keep the planner open. Branch and synthesis events must reach its sidebar
    // even when the planner itself never changes again.
    const panel = page.locator('.work-detail .collaboration-status');
    const branch = i => ({ ...task, work_item_id: 'wi_branch' + i, title: '分工' + i, executor: agents[i] });
    Object.assign(view, { planning: false, summary_work_item_id: 'wi_summary',
      summary: { ...task, work_item_id: 'wi_summary', status: 'pending' }, branches: [branch(0), branch(1)] });
    await refresh([trace]);
    await panel.getByText('分工交付 0/2').waitFor();
    const emit = (work_item_id, action = 'completed', conversation_id = conversation.id) =>
      page.evaluate(data => window.workEvent(data), { kind: 'work', conversation_id, work_item_id, action });
    const synced = text => panel.getByText(text, { exact: true }).waitFor({ timeout: 2500 });
    view.branches[0].status = 'completed';
    await emit('wi_branch0');
    await synced('分工交付 1/2');
    // Ignore trace noise and unrelated work. The conversation list refresh
    // runs on the same debounce as the collaboration, even for trace events.
    let reads = 0;
    await page.route('**' + path + '/collaboration', route => {
      reads++;
      return route.fulfill({ json: view });
    });
    const listRefresh = page.waitForResponse(r => new URL(r.url()).pathname === prefix + '/work-items');
    await emit('wi_branch1', 'trace');
    await emit('wi_other');
    await emit('wi_branch1', 'completed', 'conv_other');
    await listRefresh;
    assert.equal(reads, 0);
    view.branches[1].status = 'completed';
    await page.evaluate(data => {
      for (let i = 0; i < 5; i++) window.workEvent(data);
    }, { kind: 'work', conversation_id: conversation.id, work_item_id: 'wi_branch1', action: 'completed' });
    await synced('分工交付 2/2');
    assert.equal(reads, 1, 'batch branch event bursts into a single collaboration read');
    view.summary.status = 'completed';
    view.state = 'pending_confirmation';
    await emit('wi_summary');
    await synced('最终成果待确认');
    view.state = 'needs_refresh';
    await emit('wi_summary', 'continued');
    await synced('成果依据已变化，需要更新汇总');
    assert.equal(await page.locator('.work-detail .collaboration-status').count(), 1);
    await button(page, '关闭任务面板').click();
    // Let the sidebar refresh finish before reloading. WebKit reports aborted fetches as page errors.
    await page.waitForLoadState('networkidle');
    await reload();
    await composer.waitFor();
    assert.equal(await composer.inputValue(), '');
    const sending = page.waitForRequest(r => r.url().endsWith('/coordinated-work'));
    await openTeam();
    await sending;
    await button(page, '关闭任务面板').click();
    await composer.fill('下一条消息');
    // Even restoring the same text is a new edit with its own revision.
    if (width === 402) await composer.fill(goal);
    const saved = page.waitForResponse(r => r.url().endsWith('/coordinated-work'));
    release();
    await saved;
    await page.waitForFunction(() => !Object.keys(localStorage).some(k => k.endsWith('new-work:' + location.hash.split('/').pop())));
    const expected = width === 402 ? goal : '下一条消息';
    assert.equal(await composer.inputValue(), expected);
    await page.waitForLoadState('networkidle');
    await reload();
    assert.equal(await composer.inputValue(), expected);
    assert.equal(attempts, 3);
    // Storage can fill up while typing. The in-memory copy still belongs to
    // the task, but the last persisted version must not be deleted.
    await page.evaluate(() => {
      const set = Storage.prototype.setItem;
      Storage.prototype.setItem = function(key, value) {
        if (key.includes('message:')) throw new DOMException('full', 'QuotaExceededError');
        return set.call(this, key, value);
      };
    });
    await composer.fill('临时输入');
    await openTeam();
    await page.locator('.progress-trigger').waitFor();
    assert.equal(await composer.inputValue(), '');
    await page.waitForLoadState('networkidle');
    await reload();
    assert.equal(await composer.inputValue(), expected);
    assert.equal(attempts, 4);
    assert.deepEqual(errors, []);
    console.log(engine.name(), width, 'collaboration dispatch, wake receipts, branch events and repeated refresh passed');
  } finally { await browser.close(); }
}

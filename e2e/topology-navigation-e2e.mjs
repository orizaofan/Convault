import { chromium, webkit } from 'playwright';
import assert from 'node:assert/strict';
import { conversation, conversationResponses, message, mockApi, prefix } from './conversation-fixture.mjs';

const base = process.env.BASE_URL || 'http://localhost:56123';
for (const engine of [chromium, webkit]) for (const width of [1280, 402]) {
  const browser = await engine.launch();
  try {
    const page = await browser.newPage({ viewport: { width, height: 874 }, locale: 'zh-CN', serviceWorkers: 'block', hasTouch: width < 500 });
    page.setDefaultTimeout(8000);
    page.setDefaultNavigationTimeout(45000);
    // Exercise production builds with a late stylesheet (WebKit may run the module first).
    if (process.env.DELAY_STYLES_MS) await page.route(/\/assets\/.*\.css$/, async route => {
      await new Promise(resolve => setTimeout(resolve, Number(process.env.DELAY_STYLES_MS)));
      await route.continue();
    });
    const errors = [];
    page.on('pageerror', e => errors.push(String(e)));
    const messages = Array.from({ length: 40 }, (_, i) => ({ ...message, id: 'msg_' + (i + 1), seq: i + 1, attachments: [], text: '回归消息 ' + (i + 1) + ' 内容测试'.repeat(30) }));
    const conv = { ...conversation, title: '拓扑切换验证', last_seq: 40, message_count: 40 };
    const responses = conversationResponses(conv, messages, []);
    const work = { work_item_id: 'wi_reply', title: '需要确认的任务', status: 'waiting_for_user', conversation_id: conv.id, created_at: message.created_at, updated_at: message.created_at };
    const overview = { work_item: work, open_question: { message_id: 'msg_10', seq: 10, text: '确认执行吗？' }, instructions: [], questions: [], results: [], materials: [], next_actions: [], not_yet_incorporated_seqs: [], runs: [], current_run: null, latest_result: null, relationships: [] };
    const topology = responses[prefix + '/topology'];
    topology.task_groups = [{ group_id: work.work_item_id, title: work.title, is_parallel: false, open: true, dominant_status: 'waiting_for_user', executing_machine_count: 0, active_machine_count: 0, total_branch_count: 1, completed_branch_count: 0, updated_at: work.updated_at, links: [], branches: [{ ...work, executor: null, attempt: null, heartbeat_at: null, lease_expired: false }] }];
    responses[prefix + '/work-items'] = {items:[work]};
    topology.counts.open_groups = 1;
    topology.counts.total_groups = 1;
    await mockApi(page, { ...responses, '/api/conversations': { items: [conv], total: 1, next_cursor: null }, [prefix + '/schedules']: { items: [] }, '/api/work-items/wi_reply': overview });
    let replyMode = 'success';
    await page.route('**/api/work-items/wi_reply', route => route.fulfill(replyMode === 'error'
      ? { status: 503, json: { detail: 'simulated reply failure' } }
      : { json: replyMode === 'closed' ? { ...overview, open_question: null, work_item: { ...work, status: 'completed' } } : overview }));
    const stream = page.locator('.stream');
    const input = page.locator('.composer-box textarea');
    const enter = async () => {
      if (width < 500) {
        await page.getByRole('button', {name:'会话操作'}).click();
        await page.getByRole('menuitem', {name:'机器与任务拓扑图'}).click();
      }
      else await page.getByRole('group', { name: '会话视图' }).getByRole('button', { name: /^拓扑/ }).click();
      await page.locator('.topo-shell').waitFor();
    };
    const leave = async () => {
      if (width < 500) await page.locator('.header-actions .topology-toggle').click();
      else await page.locator('.topo-toolbar').getByRole('button', { name: '返回对话', exact: true }).click();
      await stream.waitFor();
    };
    const atPosition = async value => page.waitForFunction(value => Math.abs(document.querySelector('.stream').scrollTop - value) < 2, value);
    const atBottom = async () => page.waitForFunction(() => {
      const el = document.querySelector('.stream');
      return el.clientHeight > 0 && Math.abs(el.scrollHeight - el.clientHeight - el.scrollTop) < 2;
    });
    const answer = () => page.locator('.topo-group-node').filter({ hasText: work.title }).click();

    await page.goto(base + '/#/c/' + conv.id);
    await page.locator('#msg-40').waitFor();
    await atBottom();
    await input.fill('保留这份草稿');
    await stream.evaluate(el => el.scrollTop = 500);
    await atPosition(500);
    await enter();
    if (width > 500) await enter(); // Clicking the selected tab must not overwrite the saved scroll position.
    await leave();
    await atPosition(500);
    assert.equal(await input.inputValue(), '保留这份草稿');
    await enter();
    await page.goBack();
    await stream.waitFor();
    await atPosition(500);
    await page.goForward();
    await page.locator('.topo-shell').waitFor();
    await leave();
    await atPosition(500);

    // A reload on /dag restores the saved reading anchor once the stream is visible.
    await page.evaluate(id => { location.hash = '#/c/' + id + '/dag'; }, conv.id);
    await page.locator('.topo-shell').waitFor();
    await page.waitForLoadState('networkidle');
    await page.reload();
    await page.locator('.topo-shell').waitFor();
    await page.locator('#msg-40').waitFor({ state: 'attached' });
    await leave();
    await atPosition(500);
    assert.equal(await input.inputValue(), '保留这份草稿');

    // Remount via the list while preserving an existing reading anchor.
    // Leave right after scrolling, before the scroll handler's animation frame has run.
    await page.evaluate(() => {
      const el = document.querySelector('.stream');
      el.scrollTop = 700;
      el.dispatchEvent(new Event('scroll'));
      location.hash = '#/';
    });
    await page.waitForFunction(() => location.hash === '#/');
    await page.evaluate(id => { location.hash = '#/c/' + id + '/dag'; }, conv.id);
    await page.locator('.topo-shell').waitFor();
    await leave();
    await atPosition(700);

    await enter();
    replyMode = 'error';
    await answer();
    await page.getByRole('alert').filter({ hasText: 'simulated reply failure' }).waitFor();
    assert(await page.locator('.topo-shell').isVisible(), 'Failure stays visible in the topology');
    assert.equal(await input.inputValue(), '保留这份草稿');
    replyMode = 'closed';
    await answer();
    await page.getByRole('alert').filter({ hasText: '这个任务现在没有在等回答' }).waitFor();
    assert.equal(await page.getByRole('alert').filter({ hasText: 'simulated reply failure' }).count(), 0);
    replyMode = 'success';
    await answer();
    await input.waitFor();
    await page.waitForFunction(() => document.activeElement === document.querySelector('.composer-box textarea'));
    assert.equal(await input.inputValue(), '');
    await page.getByText('确认执行吗？', { exact: true }).waitFor();
    assert.equal(await page.getByRole('alert').count(), 0, 'A successful retry clears the earlier error');
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    assert.deepEqual(errors, []);
    console.log(engine.name(), width, 'topology scroll, history, drafts, failed/stale replies and retry passed');
  } finally {
    await browser.close();
  }
}

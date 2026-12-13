import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { conversation, conversationResponses, message, mockApi, prefix } from './conversation-fixture.mjs';

const base = process.env.BASE_URL || 'http://127.0.0.1:5173';
const names = ['runner', 'dot', 'muse', 'worker', 'worker-long-name', 'runner-gemini'];
const machines = names.map((name, i) => ({
  name, token_id: 't' + i, role_kind: 'executor', has_access: true, assignable_by_you: true,
  state: i === 0 ? 'executing' : i === 2 ? 'ready' : 'standby',
  presence: [0, 2].includes(i) ? 'polling' : 'connected',
  running_here: +!i, running_elsewhere: 0, max_concurrent: 1, capabilities: [],
}));
const branch = (i, code) => ({
  work_item_id: 'work' + i, executor: machines[i], phase: { code }, status: code === 'running' ? 'in_progress' : 'pending',
});
const groups = [
  { group_id: 'g1', title: '用一个可复算的对账样例验证结果', is_parallel: true,
    dominant_status: 'in_progress', open: true, executing_machine_count: 1, total_branch_count: 3,
    branches: [branch(0, 'running'), branch(5, 'waiting_executor'), branch(1, 'waiting_executor')], links: [] },
  { group_id: 'g2', title: '总结我的相关想法和可落地方案'.repeat(3),
    open: true, dominant_status: 'pending', branches: [branch(0, 'waiting_dependency')],
    links: [{id: 'l', source_group_id: 'g1', kind: 'depends_on', blocked: true}] },
];

for (const [engine, width, locale] of [[chromium, 1660, 'zh-CN'], [webkit, 1440, 'zh-CN'], [webkit, 402, 'en-US']]) {
  const browser = await engine.launch();
  try {
    const page = await browser.newPage({ viewport: { width, height: 900 }, locale, hasTouch: width < 500, serviceWorkers: 'block' });
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    const responses = conversationResponses(conversation, [message], []);
    const graph = responses[prefix + '/topology'];
    Object.assign(graph, { machines, task_groups: groups });
    Object.assign(graph.counts, { callable_machines: 6, executing_machines: 1, ready_machines: 1, total_groups: 2, open_groups: 2, parallel_active_groups: 1 });
    await mockApi(page, responses);
    await page.goto(base + '/#/c/' + conversation.id);
    if (width < 500) {
      await page.getByRole('button', { name: /会话操作|Conversation actions/i }).click();
      await page.getByRole('menuitem', {name: /拓扑|topology|task flow/i}).click();
    } else {
      await page.getByRole('button', {name: /^拓扑|^Topology/}).first().click();
    }
    await page.locator('.topo-group-meta').waitFor({ state: 'attached' });
    if (process.env.SHOTS_DIR) {
      await page.locator('.topo-machine-node svg.character').first().waitFor({state: 'attached'});
      await page.locator('.topo-viewport').screenshot({path: process.env.SHOTS_DIR + '/' + width + '.png'});
    }
    for (const zoom of [1, 0.85, 1.15]) {
      const buttons = page.locator('.topo-seg').last().getByRole('button');
      if (zoom !== 1) {
        await buttons.nth(1).click();
        await buttons.nth(zoom > 1 ? 2 : 0).click();
      }
      const problems = await page.evaluate(() => {
        const failures = [];
        for (const el of document.querySelectorAll('.topo-group-node, .topo-group-head, .topo-group-meta, .topo-branch-row, .topo-shell .work-status')) {
          if (el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1) failures.push(el.className + ' overflow');
        }
        const rows = document.querySelectorAll('.topo-branch-row');
        const paths = document.querySelectorAll('.topo-svg g .topo-edge-base');
        if (rows.length !== 3 || paths.length !== 4) failures.push('missing rows or edges');
        rows.forEach((row, i) => {
          const p = paths[i];
          const end = p.getPointAtLength(p.getTotalLength()).matrixTransform(p.getScreenCTM());
          const box = row.getBoundingClientRect();
          const card = row.closest('.topo-group-node').getBoundingClientRect();
          if (Math.abs(end.y - (box.top + box.bottom)/2) > 1 || Math.abs(end.x - card.left) > 1) failures.push('edge ' + i + ' misses branch');
        });
        const obstacle = document.querySelector('.topo-group-node').getBoundingClientRect();
        const downstream = paths[3];
        const length = downstream.getTotalLength();
        const matrix = downstream.getScreenCTM();
        for (let i = 0; i < length; i += 4) {
          const { x, y } = downstream.getPointAtLength(i).matrixTransform(matrix);
          if (x > obstacle.left && x < obstacle.right && y > obstacle.top && y < obstacle.bottom) {
            failures.push('downstream edge crosses parallel group');
            break;
          }
        }
        return failures;
      });
      assert.deepEqual(problems, [], engine.name() + ' ' + width + ' ' + zoom + ' ' + problems.join(', '));
    }
    assert.deepEqual(errors, []);
    console.log('PASS', engine.name(), width, locale, 'task bounds and edges');
  } finally { await browser.close(); }
}

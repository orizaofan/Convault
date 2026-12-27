import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { conversation, conversationResponses, list, message, mockApi, prefix } from './conversation-fixture.mjs';

const base = process.env.BASE_URL || 'http://localhost:56123';
const work = (id, title) => ({
  work_item_id: id, title, status: 'pending', conversation_id: conversation.id,
  created_at: message.created_at, updated_at: message.created_at,
});
const root = work('wi_root', '分工规划');
const summary = work('wi_summary', '汇总');
const branch = work('wi_branch', '测试分支');
const source = work('wi_other', '上游任务');
const tasks = [root, summary, branch, source];
const collaboration = {
  summary_work_item_id: summary.work_item_id, summary, branches: [branch], omissions: [],
  confirmations: [], reviewer_name: 'Reviewer', state: 'in_progress',
};
const tagged = { ...message, attachments: [], work: { work_item_id: root.work_item_id, kind: 'instruction', material_ids: [] } };
const routes = {
  ...conversationResponses(conversation, [tagged], []),
  [prefix + '/work-items']: list(tasks),
  [prefix + '/schedules']: list([]),
  '/api/work-items/wi_root/collaboration': collaboration,
};
for (const task of tasks) {
  const path = '/api/work-items/' + task.work_item_id;
  routes[path] = {
    work_item: task, instructions: [], questions: [], results: [], materials: [], next_actions: [],
    not_yet_incorporated_seqs: [], runs: [],
  };
  routes[path + '/traces'] = list([]);
}
Object.assign(routes['/api/work-items/wi_root'], {
  collaboration, relationships: [{id:'rel', blocked:true, kind:'depends_on', source_work_item_id:source.work_item_id, title:source.title}],
});

for (const [engine, width] of [[chromium, 1280], [webkit, 402]]) {
  const browser = await engine.launch();
  try {
    for (const [label, destination] of [['查看汇总任务', summary], [branch.title, branch], ['依赖 · 上游任务', source]]) {
      const page = await browser.newPage({locale:'zh-CN', viewport:{width, height:874}, serviceWorkers:'block'});
      page.setDefaultTimeout(6000);
      await mockApi(page, routes);
      await page.goto(base + '/#/c/' + conversation.id);
      await page.locator('#msg-1').getByRole('button', {name:root.title}).click();
      await page.getByRole('button', {name:label, exact:true}).click();
      await page.locator('.work-panel').getByRole('heading', {name:destination.title, exact:true}).waitFor();
      await page.close();
    }
    const page = await browser.newPage({locale:'zh-CN', viewport:{width, height:874}, serviceWorkers:'block'});
    page.setDefaultTimeout(6000);
    const version = '2026-12-13T00:00:00+00:00';
    const room = {space_id:12, space_kind:'external_room', member:false, active:true, tasks:[],
      approvals:[{id:'wi_request', version, signals:1}]};
    const bot = {id:'a1', token_id:'t1', active:true, name:'Review', accepting_work:true, personal:{tasks:[]}, spaces:[room]};
    await mockApi(page, {
      '/api/agents':list([bot]), '/api/agents/a1/inbox':list([]), '/api/agents/a1/follows':list([]),
      '/api/organizations/available-agents':list([]), '/api/agents/a1/extension-keys':list([]),
    });
    const approve = engine === chromium;
    let decision;
    await page.route('**/api/agents/a1/external-requests/wi_request', route => {
      decision = route.request().postDataJSON();
      room.approvals = [];
      return route.fulfill({json:{ok:true}});
    });
    await page.goto(base + '/#/settings/agents');
    const card = page.locator('.agent-space').filter({hasText:'外部工作区'});
    await card.waitFor();
    assert.equal(await card.locator('a').count(), 0);
    await card.getByRole('button', {name:approve ? '放行执行' : '拒绝接单'}).click();
    await card.waitFor({state:'detached'});
    assert.deepEqual(decision, {room_id:12, version, approve});
    const notice = page.locator('.notice-toast.info');
    await notice.waitFor();
    await page.evaluate(() => { location.hash = '#/'; });
    await notice.waitFor({state:'detached', timeout:1500});
    console.log(engine.name(), width, 'task links and private room decision passed');
  } finally {
    await browser.close();
  }
}

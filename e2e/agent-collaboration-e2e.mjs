import { chromium, webkit } from 'playwright';
import assert from 'node:assert/strict';
import { mockApi } from './conversation-fixture.mjs';

const base = process.env.BASE_URL || 'http://localhost:56123';
for (const [engine, width] of [[chromium, 1280], [webkit, 390]]) {
  const browser = await engine.launch();
  try {
    const page = await browser.newPage({ viewport: { width, height: 900 }, locale: 'zh-CN', serviceWorkers: 'block' });
    const errors = [];
    page.on('pageerror', e => errors.push(String(e)));
    const space = { id: 7, name: '跨组织共享空间', description: '', status: 'active', role: 'member', member_count: 2,
      max_members: 8, can_manage: false, members: [], invites: [], archived: false, conversation_count: 1 };
    const activity = { tasks: [], presence: 'polling' };
    const agents = [];
    const connections = [{ token_id: 'tok_original', name: '我的分析员' }, { token_id: 'tok_replacement', name: '替代连接' }];
    const participants = [];
    const keys = [];
    const deadline = '2030-01-07T12:00:00Z';
    await page.addInitScript(() => {
      const denied = async () => { throw new Error('clipboard disabled'); };
      Object.defineProperty(navigator, 'clipboard', { value: { write: denied, writeText: denied } });
    });
    let notified = [{ id: 'inbox_1', version: 2, space_id: 7, conversation_id: 'conv_mobile', title: '待评审的结果', kind: 'dependency' }];
    let following = false;
    await mockApi(page, { '/api/spaces': { items: [space] }, '/api/spaces/7': space,
      '/api/organizations/available-agents': { items: connections } });
    await page.route('**/api/agents**', async route => {
      const req = route.request(), url = new URL(req.url()), body = req.postDataJSON(), path = url.pathname;
      if (path === '/api/agents' && req.method() === 'POST') {
        assert.deepEqual(body, { token_id: 'tok_original' });
        agents.push({ id: 'agent_1', token_id: body.token_id, name: '我的分析员', active: true, accepting_work: true, personal: activity, spaces: [] });
        return route.fulfill({ status: 201, json: { id: 'agent_1' } });
      }
      if (path === '/api/agents') return route.fulfill({ json: { items: agents } });
      if (path === '/api/agents/agent_1' && req.method() === 'DELETE') {
        assert.equal(agents[0].active, false);
        assert.deepEqual(body, { token_id: 'tok_replacement' });
        agents.pop();
        return route.fulfill({ json: { ok: true } });
      }
      if (path.endsWith('/extension-keys')) {
        assert.equal(url.pathname, '/api/agents/agent_1/extension-keys');
        if (req.method() === 'GET') {
          assert.equal(url.searchParams.get('space_id'), '7');
          return route.fulfill({ json: { items: keys } });
        }
        assert.deepEqual(body, { duration_unit: 'day', duration_value: 3, max_uses: 1, space_id: 7, note: '' });
        const key = { ...body, id: 'key_1', state: 'open', key_prefix: 'test', redemptions: [],
          use_count: 0, active_redemption_count: 0, space_name: space.name };
        keys.push(key);
        return route.fulfill({ status: 201, json: { key, secret: 'cvx_test_fixture' } });
      }
      if (path.endsWith('/card')) {
        const current = agents[0].card || {version:0};
        assert.equal(body.version,current.version);
        const card = {version:current.version+1};
        if (body.action === 'request') card.draft = {description:'Draft',tags:['Research']};
        if (body.action === 'publish') card.published = {description:body.description,tags:body.tags};
        agents[0].card = card;
        return route.fulfill({json:card});
      }
      if (path.endsWith('/inbox/seen')) {
        assert.deepEqual(body, { space_id: 7, entries: [{ id: 'inbox_1', version: 2 }] });
        notified = []; return route.fulfill({ json: { ok: true } });
      }
      if (path.endsWith('/inbox')) return route.fulfill({ json: { items: notified, has_more: false } });
      if (path.endsWith('/follows')) {
        if (req.method() === 'PUT') { assert.equal(body.conversation_id, 'conv_mobile'); following = body.enabled; }
        return route.fulfill({ json: { items: [{ id: 'conv_mobile', title: '重点会话', following }] } });
      }
      if (path.endsWith('/connection')) { agents[0].token_id = body.token_id; return route.fulfill({ json: { ok: true } }); }
      assert.equal(req.method(), 'PATCH'); agents[0].accepting_work = body.accepting_work;
      return route.fulfill({ json: { ok: true } });
    });
    await page.route('**/api/spaces/7/participants**', async route => {
      const req = route.request();
      if (req.method() === 'POST') {
        assert.deepEqual(req.postDataJSON(), { agent_id: 'agent_1', policy: { dispatch_mode: 'open' } });
        participants.push({ agent_id: 'agent_1', token_id: 'tok_space', name: '我的分析员', mine: true, accepting_work: true });
        agents[0].spaces = [{ ...activity, space_id: 7, token_id: 'tok_space', name: space.name, active: true, archived: false, accepting_work: true }];
        return route.fulfill({ status: 201, json: participants[0] });
      } else if (req.method() === 'PATCH' && req.postDataJSON().duration_mode) {
        assert.deepEqual(req.postDataJSON(), { duration_mode: 'limit', duration_unit: 'day', duration_value: 7 });
        participants[0].expires_at = agents[0].spaces[0].expires_at = deadline;
        return route.fulfill({ json: { ok: true, expires_at: deadline } });
      } else if (req.method() === 'PATCH' && req.postDataJSON().policy) {
        assert.deepEqual(req.postDataJSON(), { policy: { workspace_role: '核对数据来源' } });
        participants[0].policy = agents[0].spaces[0].policy = req.postDataJSON().policy;
      } else if (req.method() === 'PATCH') agents[0].spaces[0].accepting_work = req.postDataJSON().accepting_work;
      else if (req.method() === 'DELETE') { agents[0].spaces = []; participants.length = 0; }
      await route.fulfill({ json: { items: participants } });
    });
    await page.goto(base + '/#/settings/agents');
    await page.getByLabel('已有连接').selectOption('tok_original');
    await page.getByRole('button', { name: '登记智能体', exact: true }).click();
    await page.getByRole('heading', { name: '我的分析员' }).waitFor();
    const card = page.locator('.agent-card');
    await card.getByRole('button', { name: '换形象', exact: true }).click();
    await card.getByText('KOMA · 圭石', { exact: true }).click();
    await card.locator('.agent-head svg.persona-koma').waitFor();
    await card.getByRole('button', { name: '收起形象' }).click();
    await page.getByText('允许智能体代写一次').click();
    await page.getByText('审核代写草稿').click();
    const editor = page.locator('.bot-editor');
    assert.equal(await editor.locator('textarea').inputValue(),'Draft');
    await editor.locator('textarea').fill('W'.repeat(300));
    await editor.locator('input').fill('SQL，协作');
    await page.getByText('发布名片').click();
    await editor.getByText('#协作').waitFor();
    assert.ok(await editor.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
    await page.getByText('撤下名片').click();
    await page.getByText('确认撤下并清除代写').click();
    await editor.getByText('#协作').waitFor({state:'detached'});
    await page.getByRole('button', { name: '暂停接新任务', exact: true }).click();
    await page.getByRole('button', { name: '恢复接新任务', exact: true }).waitFor();
    assert.equal(agents[0].accepting_work, false);
    await page.getByRole('button', { name: '恢复接新任务', exact: true }).click();
    await page.goto(base + '/#/w/7/settings/space');
    const panel = page.locator('section').filter({ has: page.getByRole('heading', { name: '空间中的智能体' }) });
    await panel.getByLabel('我的智能体').selectOption('agent_1');
    assert.equal(await panel.getByRole('checkbox').count(), 0);
    await panel.getByRole('button', { name: '加入空间', exact: true }).click();
    await panel.getByText('长期有效').waitFor();
    await panel.locator('.bot-identity svg.persona-koma').waitFor();
    await panel.getByRole('button', { name: '换形象', exact: true }).click();
    await panel.getByText('ASTRA · 星蚀核', { exact: true }).click();
    await panel.locator('.bot-identity svg.persona-astra').waitFor();
    await panel.getByRole('button', { name: '收起形象' }).click();
    assert.equal(await panel.getByRole('button', { name: '用 Key 续期' }).count(), 0);
    assert.equal(await panel.getByRole('button', { name: '发放与管理 Key' }).count(), 0);
    await panel.getByRole('button', { name: '改为限时共享' }).click();
    const week = panel.getByRole('button', { name: '7 天', exact: true });
    await week.click();
    await page.getByRole('alertdialog').getByRole('button', { name: '取消' }).click();
    assert.equal(participants[0].expires_at, undefined);
    await week.click();
    await page.getByRole('alertdialog').getByRole('button', { name: '确认更改' }).click();
    const issue = panel.getByRole('button', { name: '发放与管理 Key' });
    await issue.click();
    await panel.getByRole('button', { name: '自定义' }).click();
    const days = panel.getByLabel('天数（1–365）');
    const mint = panel.getByRole('button', { name: '生成并复制 Key' });
    await days.fill('1');
    await days.press('Backspace');
    assert.equal(await days.inputValue(), '');
    assert.ok(await mint.isDisabled());
    await days.fill('366');
    assert.ok(await mint.isDisabled());
    await days.fill('');
    await days.press('3');
    assert.equal(await days.inputValue(), '3');
    await mint.click();
    await panel.getByText('cvx_test_fixture', { exact: true }).waitFor();
    await page.getByText('已生成，请手动复制 Key').waitFor();
    assert.equal(keys.length, 1);
    assert.ok(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    await issue.click();
    await panel.getByText('管理智能体', { exact: true }).click();
    await panel.getByPlaceholder('例如，核对数据来源，标出待确认的差异').fill('核对数据来源');
    await panel.getByRole('button', { name: '保存职责' }).click();
    await panel.getByText('此空间的职责 · 核对数据来源', { exact: true }).waitFor();
    await panel.getByRole('button', { name: '退出空间', exact: true }).waitFor();
    await panel.getByRole('link', { name: '管理我的智能体' }).click();
    await card.getByRole('button', { name: '换形象', exact: true }).click();
    await card.locator('.change-look label[title="亮紫"]').click();
    assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('convault.appearance.u1')).agentColors),
      { tok_original: 'p:purple', tok_space: 'p:purple' });
    await card.getByText('VEX · 折角星梭', { exact: true }).click();
    await card.locator('.agent-head svg.persona-vex').waitFor();
    assert.equal(await card.getByRole('button', { name: '删除登记' }).count(), 0);
    assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('convault.appearance.u1')).agents),
      { tok_original: 'vex', tok_space: 'vex' });
    assert.ok(await card.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    if (process.env.SHOTS_DIR) await card.screenshot({ animations: 'disabled', path: process.env.SHOTS_DIR + '/looks-' + engine.name() + '.png' });
    await page.reload();
    await card.locator('.agent-head svg.persona-vex').waitFor();
    await page.getByRole('button', { name: '暂停此空间接活' }).click({ timeout: 10000 }).catch(async e => { console.error(page.url(), agents, errors, await page.locator('body').innerText()); throw e; });
    await page.getByRole('button', { name: '恢复此空间接活' }).waitFor();
    assert.equal(await page.locator('.agent-space').getByPlaceholder('例如，核对数据来源，标出待确认的差异').inputValue(), '核对数据来源');
    await page.getByText('关注与待处理变化', { exact: true }).click();
    await page.getByRole('button', { name: '标记已读' }).click();
    await page.getByText('没有待处理变化', { exact: true }).waitFor();
    await page.getByLabel('关注会话').selectOption('7');
    await Promise.all([page.waitForResponse(r => r.url().includes('/api/agents/agent_1/follows') && r.request().method() === 'PUT'),
      page.getByRole('checkbox', { name: '重点会话' }).click()]);
    await page.getByRole('checkbox', { name: '重点会话', checked: true }).waitFor();
    assert.equal(following, true);
    await page.locator('summary').filter({ hasText: '更换连接' }).click();
    await page.getByLabel('替代连接', { exact: true }).selectOption('tok_replacement');
    await Promise.all([page.waitForResponse(r => r.url().endsWith('/api/agents/agent_1/connection') && r.request().method() === 'PUT'),
      page.getByRole('button', { name: '更换连接', exact: true }).click()]);
    assert.equal(agents[0].token_id, 'tok_replacement');
    await page.waitForFunction(() => JSON.parse(localStorage.getItem('convault.appearance.u1')).agents.tok_replacement === 'vex');
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'mobile overflow');
    if (process.env.SHOTS_DIR) await page.screenshot({ path: process.env.SHOTS_DIR + '/agents-' + engine.name() + '.png', fullPage: true });
    await page.getByRole('button', { name: '退出空间', exact: true }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: '取消' }).click();
    assert.equal(participants.length, 1);
    await page.locator('.agent-space').getByRole('button', { name: '退出空间', exact: true }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: '退出空间', exact: true }).click();
    await page.locator('.agent-space').waitFor({ state: 'detached' });
    assert.equal(participants.length, 0);
    agents[0].active = false;
    await page.reload();
    const remove = card.getByRole('button', { name: '删除登记' });
    await remove.click();
    const dialog = page.getByRole('alertdialog');
    await dialog.getByText(/历史消息和任务会保留/).waitFor();
    if (process.env.SHOTS_DIR) await page.screenshot({ animations: 'disabled', path: process.env.SHOTS_DIR + '/remove-' + engine.name() + '.png' });
    await dialog.getByRole('button', { name: '取消' }).click();
    assert.equal(agents.length, 1);
    await remove.click();
    await dialog.getByRole('button', { name: '删除登记' }).click();
    await card.waitFor({ state: 'detached' });
    assert.equal(agents.length, 0);
    assert.deepEqual(errors, []);
    console.log(engine.name(), width, 'owner-led join, pause, attention, rotation and leave passed');
  } finally { await browser.close(); }
}

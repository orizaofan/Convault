// Real local app and isolated disposable data. Browser UI + scripted task executors.
import { chromium, webkit } from 'playwright';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';

const base = process.env.BASE_URL;
assert(process.env.ADMIN_PASSWORD && ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(base).hostname));
const btn = (p, name) => p.getByRole('button', { name, exact: true });
const shot = (page, name) => process.env.SHOTS_DIR &&
  page.screenshot({ path: process.env.SHOTS_DIR + '/' + name + '-' + page.viewportSize().width + '.png' });

async function perform(agent, name, args) {
  const result = await fetch(base + '/mcp', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + agent.token, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: randomUUID(), method: 'tools/call',
      params: { name, arguments: { ...args, idempotency_key: randomUUID() } } }),
  });
  const { result: output } = await result.json();
  assert.ok(output && !output.isError, name);
  return output.structuredContent;
}
async function deliver(agent, id, summary) {
  const run = await perform(agent, 'claim_work_item', { work_item_id: id });
  assert.ok(run.claimed);
  return perform(agent, 'submit_work_result', { run_id: run.run_id, summary });
}

for (const [engine, width] of [[chromium, 1280], [webkit, 402], [webkit, 320]]) {
  const browser = await engine.launch();
  const page = await browser.newPage({ viewport: { width, height: 874 }, isMobile: width < 500, hasTouch: width < 500,
    locale: 'zh-CN', serviceWorkers: 'block' });
  const errors = [], agents = [];
  let chat, headers;
  page.on('pageerror', e => errors.push(e.message));
  page.setDefaultTimeout(10000);
  try {
    await page.goto(base);
    await page.getByLabel('用户名').fill(process.env.ADMIN_USERNAME || 'admin');
    await page.getByLabel('密码').fill(process.env.ADMIN_PASSWORD);
    await btn(page, '登录').click();
    await page.locator('.sidebar').waitFor();
    headers = { 'X-CSRF-Token': (await page.context().cookies(base)).find(c => c.name.endsWith('cv_csrf')).value };
    const request = async (method, path, data) => {
      const response = await page.request.fetch(base + '/api' + path, { method, headers, data });
      assert.ok(response.ok(), method + ' ' + path + ' ' + response.status());
      return response.json();
    };
    const conv = await request('POST', '/conversations', { title: '试点上线评审' });
    chat = '/conversations/' + conv.id;
    const original = await request('POST', chat + '/messages', { text: '试点报告：上传成功 188/200，目标 99%。' });
    for (const name of ['数据分析', '质量复核', '项目负责人']) {
      agents.push(await request('POST', '/tokens', { name, conversation_ids: [conv.id],
        permissions: ['read', 'append_messages', 'execute_work'], expires_in_days: 1 }));
    }
    const created = await request('POST', chat + '/collaborations', {
      client_message_id: randomUUID(), title: '试点上线结论', instructions: '检查本周上线条件',
      material_ids: [original.id], summary_executor_token_id: agents[2].id, summary_instructions: '给出上线建议',
      branches: ['计算成功率', '核对流程'].map((title, i) => ({ title, instructions: title, executor_token_id: agents[i].id })),
    });
    const summary = created.work_item.work_item_id;
    const [numbers, quality] = created.collaboration.branches.map(b => b.work_item_id);
    const path = '/work-items/' + summary + '/collaboration';
    await deliver(agents[0], numbers, '上传成功率 94%。');
    const kept = await deliver(agents[1], quality, '复核流程全部通过。');
    await deliver(agents[2], summary, '暂缓上线。上传成功 188/200，低于 99% 目标。');
    await page.goto(base + '/#/c/' + conv.id);
    const card = page.locator('.synthesis-message').last();
    const confirm = btn(card, '确认采用这版成果');
    await confirm.waitFor();
    const panel = page.locator('.collaboration-status');
    await btn(card, '查看汇总任务').click();
    await btn(panel, '确认采用这版成果').waitFor();
    await btn(panel, '指定返工').click();
    assert.equal(await btn(panel, '确认采用这版成果').count(), 0);
    await panel.getByLabel('修改原因').fill('请补充结论。');
    await request('PATCH', '/messages/' + original.id, { text: '试点报告：上传成功 198/200，目标 99%。', base_revision: 0 });
    await panel.getByText('成果或依据已变化，请重新核对。', { exact: true }).waitFor();
    assert.ok(await btn(panel, '提交返工').isDisabled());
    assert.equal(await panel.getByLabel('修改原因').inputValue(), '请补充结论。');
    await btn(panel, '取消').click();
    await btn(page, '关闭任务面板').click();
    await card.locator('.source-diff ins').filter({ hasText: '198/200' }).waitFor();
    assert.equal(await card.locator('.source-diff del').innerText(), '188/200');
    assert.equal(await confirm.count(), 0);
    await card.scrollIntoViewIfNeeded();
    await shot(page, 'correction');
    await btn(card, '查看原消息 #' + original.seq).click();
    await page.locator('#msg-' + original.seq + '.highlight').waitFor();
    assert.ok((await page.locator('#msg-' + original.seq).innerText()).includes('198/200'));
    await btn(card, '查看汇总任务').click();
    await btn(panel, '指定返工').click();
    const target = panel.getByLabel('返工范围');
    assert.equal(await target.inputValue(), '');
    await target.selectOption(numbers);
    const reason = '按更正后的上传数重新计算成功率。';
    await panel.getByLabel('修改原因').fill(reason);
    const send = btn(panel, '提交返工');
    await send.scrollIntoViewIfNeeded();
    await shot(page, 'revision');
    assert.ok(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    const posted = page.waitForResponse(r => r.url().endsWith(path + '/revision') && r.request().method() === 'POST');
    await send.click();
    const response = await posted;
    assert.ok(response.ok(), 'revision ' + response.status());
    const view = await response.json();
    assert.deepEqual(view.branches.map(b => b.status), ['pending', 'completed']);
    assert.equal(view.summary.status, 'pending');
    assert.equal(view.revision_request.reason, reason);
    await panel.locator('.revision-note').filter({ hasText: reason }).waitFor();
    await btn(page, '关闭任务面板').click();
    await deliver(agents[0], numbers, '更正后上传成功率 99%。');
    await deliver(agents[2], summary, '上传成功 198/200，达到 99% 目标。建议上线。');
    await confirm.waitFor();
    await confirm.click();
    await card.getByText('成果已确认采用', { exact: true }).waitFor();
    const final = await request('GET', path);
    assert.equal(final.state, 'confirmed');
    assert.deepEqual(final.changes, []);
    assert.equal(final.branches[1].latest_result_message_id, kept.result_message_id);
    assert.deepEqual(errors, []);
    console.log('PASS', engine.name(), width, 'live correction, source, one-branch revision, retained delivery and new approval');
  } catch (error) {
    await shot(page, 'failure');
    throw error;
  } finally {
    await page.goto('about:blank');
    if (chat) await page.request.delete(base + '/api' + chat, { headers });
    for (const agent of agents) await page.request.delete(base + '/api/tokens/' + agent.id, { headers });
    await browser.close();
  }
}

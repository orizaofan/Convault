// BASE_URL=http://127.0.0.1:5173 node e2e/work-create-retry-e2e.mjs
// For a real test backend, also set WORK_RETRY_LIVE=1 and ADMIN_PASSWORD (optional ADMIN_USERNAME).
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { conversation, list, mockApi } from './conversation-fixture.mjs';

const base = process.env.BASE_URL ?? 'http://127.0.0.1:5173';
const live = process.env.WORK_RETRY_LIVE === '1';
const title = '核对合成样例', instructions = '核对明细并生成摘要。';

async function testConversation(page) {
  if (!live) {
    const tasks = new Map();
    await mockApi(page, { ['/api/conversations/' + conversation.id + '/schedules']: list([]) });
    await page.route(url => /^\/api\/work-items\/test-\d+(\/traces)?$/.test(url.pathname), r => {
      const path = new URL(r.request().url()).pathname;
      const detail = [...tasks.values()].find(t => path.endsWith('/' + t.work_item.work_item_id));
      return r.fulfill({ json: detail ?? list([]) });
    });
    return { id: conversation.id, tasks };
  }
  assert.ok(process.env.ADMIN_PASSWORD, 'set ADMIN_PASSWORD for the test backend');
  await page.goto(base);
  await page.locator('input[autocomplete="username"]').fill(process.env.ADMIN_USERNAME ?? 'admin');
  await page.getByLabel('密码').fill(process.env.ADMIN_PASSWORD);
  await page.getByRole('button', { name: '登录' }).click();
  await page.locator('.sidebar').waitFor();
  const csrf = (await page.context().cookies(base)).find(c => ['cv_csrf', '__Host-cv_csrf'].includes(c.name));
  const request = async (method, path, data) => {
    const res = await page.request.fetch(base + path, { method, data, headers: { 'X-CSRF-Token': csrf.value } });
    assert.ok(res.ok(), method + ' ' + path + ' returned ' + res.status());
    return res;
  };
  const { id } = await (await request('POST', '/api/conversations', { title: '任务重试合成测试 ' + Date.now() })).json();
  return { id, cleanup: () => request('DELETE', '/api/conversations/' + id) };
}

async function run(browser) {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, locale: 'zh-CN', serviceWorkers: 'block' });
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const fixture = await testConversation(page);
  const path = '/api/conversations/' + fixture.id + '/work-items';
  const records = [];
  try {
    await page.route('**' + path, async route => {
      if (route.request().method() === 'GET') {
        if (live) return route.continue();
        return route.fulfill({ json: list([...fixture.tasks.values()].map(t => t.work_item)) });
      }
      const body = route.request().postDataJSON();
      let overview;
      if (live) {
        const response = await route.fetch();
        assert.equal(response.status(), 201);
        overview = await response.json();
        assert.equal(overview.work_item.attachment_required, true);
      } else {
        overview = fixture.tasks.get(body.client_message_id);
        if (!overview) {
          const id = 'test-' + (fixture.tasks.size + 1);
          const task = { work_item_id: id, conversation_id: fixture.id, title: body.title,
            status: 'pending', updated_at: conversation.updated_at, created_at: conversation.created_at };
          overview = { work_item: task, instructions: [{ message_id: id + '-message', seq: 1, text: body.instructions,
            kind: 'instruction', created_at: task.created_at, by: { kind: 'user' } }],
            not_yet_incorporated_seqs: [], questions: [], results: [], runs: [], materials: [], next_actions: [] };
          fixture.tasks.set(body.client_message_id, overview);
        }
      }
      records.push({ body, id: overview.work_item.work_item_id, instructions: overview.instructions.length });
      // The server has already committed. Only the response on its way back to the browser is lost.
      if (records.length === 1) return route.abort('connectionreset');
      return route.fulfill({ status: 201, json: overview });
    });

    await page.goto(base + '/#/c/' + fixture.id);
    const panel = page.locator('.work-panel');
    const form = panel.locator('.work-create');
    const openList = async () => {
      await page.getByRole('button', { name: '会话操作' }).click();
      await page.getByRole('menuitem', { name: /^任务/ }).click();
    };
    const start = async () => {
      await panel.getByRole('button', { name: '新建任务', exact: true }).click();
      await form.getByLabel('任务名称').fill(title);
      await form.getByLabel('要做什么').fill(instructions);
      await form.getByLabel('最终结果必须附文件').check();
    };
    const create = form.getByRole('button', { name: '创建任务' });
    await openList();
    await start();
    await create.click();
    await form.getByRole('alert').waitFor();
    assert.equal(records.length, 1);
    assert.equal(records[0].body.attachment_required, true);
    assert.ok(records[0].body.client_message_id, 'the original create needs a retry key');

    await page.reload();
    await openList();
    // The task shortcut now opens the current task; the persisted draft remains in the list.
    await panel.getByRole('button', { name: '返回任务列表' }).click();
    await panel.getByRole('button', { name: '继续编辑任务草稿' }).click();
    assert.equal(await form.getByLabel('任务名称').inputValue(), title);
    assert.equal(await form.getByLabel('要做什么').inputValue(), instructions);
    assert.ok(await form.getByLabel('最终结果必须附文件').isChecked());
    await form.getByRole('button', { name: '原样重试' }).click();
    await panel.locator('.work-detail').waitFor();
    assert.deepEqual(records[1], records[0], 'retry sends the same payload and opens the same task');
    assert.equal(records[1].instructions, 1);
    const back = panel.getByRole('button', { name: '返回任务列表' });
    await back.click();
    await panel.locator('.work-row').first().waitFor();
    assert.equal(await panel.locator('.work-row').count(), 1);

    await start();
    await create.click();
    await panel.locator('.work-detail').waitFor();
    assert.equal(records.length, 3);
    const { client_message_id: firstKey, ...firstPayload } = records[0].body;
    const { client_message_id: newKey, ...newPayload } = records[2].body;
    assert.deepEqual(newPayload, firstPayload);
    assert.ok(newKey && newKey !== firstKey, 'an intentional new draft needs its own key');
    assert.notEqual(records[0].id, records[2].id);
    assert.equal(records[2].instructions, 1);
    await back.click();
    await panel.locator('.work-row').nth(1).waitFor();
    assert.equal(await panel.locator('.work-row').count(), 2);
    assert.deepEqual(errors, []);
  } finally {
    await fixture.cleanup?.();
    await page.close();
  }
}

for (const engine of [chromium, webkit]) {
  const browser = await engine.launch();
  try {
    await run(browser);
    console.log('PASS', engine.name(), live ? 'real backend' : 'fixture', 'lost response, reload, same task once, intentional duplicate content');
  } finally { await browser.close(); }
}

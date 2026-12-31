// A slow task creation must not remove another editor's task draft or its message materials.
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { conversation, conversationResponses, file, list, message, mockApi, prefix } from './conversation-fixture.mjs';

const base = process.env.BASE_URL ?? 'http://127.0.0.1:5173';
const chat = base + '/#/c/' + conversation.id;
const messages = [message, { ...message, id: 'msg_second_material', seq: 2, text: 'Second material', attachments: [] }];
const task = { work_item_id: 'w_receipt', conversation_id: conversation.id, title: 'Submitted A',
  status: 'pending', created_at: message.created_at, updated_at: message.created_at };
const overview = { work_item: task, instructions: [], questions: [], results: [], runs: [], materials: [], next_actions: [], not_yet_incorporated_seqs: [] };

async function mock(page, auth) {
  await mockApi(page, {
    ...conversationResponses({ ...conversation, last_seq: 2 }, messages, [file]),
    [prefix + '/schedules']: list([]),
    '/api/work-items/w_receipt': overview, '/api/work-items/w_receipt/traces': list([]),
  });
  await page.route('**/api/auth/me', r => r.fulfill({ json: { kind: 'user', role: 'admin', user_id: auth.id, username: 'reader' + auth.id } }));
}

async function addMaterial(page, seq) {
  await page.locator(`#msg-${seq} .bubble`).click(); // Reveal mobile actions before using the menu.
  await page.getByRole('button', { name: `消息 #${seq} 的更多操作` }).click();
  await page.getByRole('menuitem', { name: '以此创建任务…', exact: true }).click();
}

async function write(page, title) {
  const form = page.locator('.work-create');
  await form.getByLabel('任务名称', { exact: true }).fill(title);
  await form.locator('textarea').fill('Instructions ' + title);
}

async function check(browser, scenario) {
  const switchAccount = scenario === 'account change';
  const context = await browser.newContext({ viewport: { width: 390, height: 830 }, locale: 'zh-CN', serviceWorkers: 'block' });
  try {
    const auth = { id: 1 };
    const owner = await context.newPage(), peer = await context.newPage();
    for (const page of [owner, peer]) { page.setDefaultTimeout(4500); await mock(page, auth); }
    await owner.goto(chat);
    await addMaterial(owner, 1);
    await write(owner, 'Submitted A');

    let acknowledge, record;
    const requested = new Promise(resolve => { record = resolve; });
    const hold = new Promise(resolve => { acknowledge = resolve; });
    await owner.route('**' + prefix + '/work-items', async route => {
      if (route.request().method() !== 'POST') return route.fallback();
      record(route.request().postDataJSON());
      await hold;
      await route.fulfill({ json: overview });
    });
    await owner.locator('.work-create .btn.primary').click();
    const sent = await requested;
    assert.equal(sent.instructions, 'Instructions Submitted A');
    assert.deepEqual(sent.material_ids, [message.id]);

    await peer.goto(chat);
    const editor = switchAccount ? owner : peer;
    if (switchAccount) {
      auth.id = 2;
      await peer.evaluate(() => localStorage.setItem('convault.auth-sync', JSON.stringify({ kind: 'login', userId: 2, at: Date.now() })));
      await owner.getByRole('button', { name: '账户：reader2', exact: true }).waitFor({ state: 'attached' });
      // Hash navigation preserves the pending request in this document.
      await owner.evaluate(hash => { location.hash = hash; }, '#/c/' + conversation.id);
    }
    await addMaterial(editor, 2);
    await write(editor, 'New editor draft');
    // Even restoring the exact submitted contents creates a new, independently owned edit.
    let expected = 'New editor draft';
    let materials = switchAccount ? [2] : [1, 2];
    if (scenario === 'another tab restores identical contents') {
      expected = 'Submitted A';
      materials = [1];
      await write(editor, expected);
      await editor.getByRole('button', { name: '移除资料 #2', exact: true }).click();
    }
    assert.equal(await editor.locator('.work-create .work-material').count(), materials.length);

    const response = owner.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === prefix + '/work-items');
    acknowledge();
    await (await response).finished();
    await owner.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));

    if (!switchAccount) await owner.locator('.work-detail').waitFor();
    await editor.reload();
    await editor.getByRole('button', { name: '会话操作' }).click();
    await editor.getByRole('menuitem', { name: /^任务/ }).click();
    await editor.getByRole('button', { name: '继续编辑任务草稿' }).click();
    const form = editor.locator('.work-create');
    assert.equal(await form.getByLabel('任务名称', { exact: true }).inputValue(), expected);
    assert.equal(await form.locator('textarea').inputValue(), 'Instructions ' + expected);
    assert.deepEqual(await form.locator('.work-material button').evaluateAll(buttons => buttons.map(b => b.getAttribute('aria-label'))),
      materials.map(seq => `移除资料 #${seq}`));
  } finally {
    await context.close();
  }
}

async function anotherTabOpensAndClosesDraft(browser) {
  const context = await browser.newContext({ viewport: { width: 390, height: 830 }, locale: 'zh-CN', serviceWorkers: 'block' });
  try {
    const owner = await context.newPage(), peer = await context.newPage();
    for (const page of [owner, peer]) {
      page.setDefaultTimeout(4500);
      await mock(page, { id: 1 });
      await page.goto(chat);
    }
    await peer.getByRole('button', { name: '会话操作' }).click();
    await peer.getByRole('menuitem', { name: /^任务/ }).click();
    const create = peer.getByRole('button', { name: '新建任务', exact: true });
    const resume = peer.getByRole('button', { name: '继续编辑任务草稿' });
    await create.waitFor();
    await addMaterial(owner, 1);
    await write(owner, 'First saved in owner');
    await resume.click();
    const form = peer.locator('.work-create');
    assert.equal(await form.locator('textarea').inputValue(), 'Instructions First saved in owner');

    // An open editor keeps its own fields. Discarding that version must not delete the owner's update.
    await write(owner, 'Changed while peer was editing');
    assert.equal(await form.locator('textarea').inputValue(), 'Instructions First saved in owner');
    await form.getByRole('button', { name: '取消', exact: true }).click();
    await resume.click();
    assert.equal(await form.locator('textarea').inputValue(), 'Instructions Changed while peer was editing');
    await write(owner, 'Changed before returning to the list');
    await peer.getByRole('button', { name: '返回任务列表' }).click();
    await resume.click();
    assert.equal(await form.locator('textarea').inputValue(), 'Instructions Changed before returning to the list');
    assert.equal(await form.getByRole('button', { name: '移除资料 #1' }).count(), 1);

    // A matching revision still can be explicitly discarded.
    await form.getByRole('button', { name: '取消', exact: true }).click();
    await create.waitFor();
    await peer.reload();
    await peer.getByRole('button', { name: '会话操作' }).click();
    await peer.getByRole('menuitem', { name: /^任务/ }).click();
    await create.waitFor();
  } finally {
    await context.close();
  }
}

async function staleEditorActions(browser) {
  const context = await browser.newContext({ viewport: { width: 390, height: 830 }, locale: 'zh-CN', serviceWorkers: 'block' });
  try {
    const owner = await context.newPage(), peer = await context.newPage();
    const menu = async page => {
      await page.getByRole('button', { name: '会话操作' }).click();
      await page.getByRole('menuitem', { name: /^任务/ }).click();
    };
    for (const page of [owner, peer]) {
      page.setDefaultTimeout(4500);
      await mock(page, { id: 1 });
      await page.goto(chat);
    }
    await menu(owner);
    await owner.getByRole('button', { name: '新建任务', exact: true }).click();
    await owner.locator('.work-create').getByLabel('任务名称', { exact: true }).fill('Initial title');
    await menu(peer);
    const resume = page => page.getByRole('button', { name: '继续编辑任务草稿' });
    const back = page => page.getByRole('button', { name: '返回任务列表' }).click();
    const close = page => page.getByRole('button', { name: '关闭任务面板' }).click();
    const form = peer.locator('.work-create');
    await resume(peer).click();
    // Hold storage notifications on this peer to exercise actions before asynchronous delivery.
    const key = 'convault.draft.u1.new-work:' + conversation.id;
    await peer.evaluate(key => window.addEventListener('storage', event => {
      if (event.key === key) event.stopImmediatePropagation();
    }, true), key);
    await write(owner, 'New owner edit');
    await form.getByLabel('任务名称', { exact: true }).fill('');
    await back(peer);
    await resume(peer).click();
    assert.equal(await form.locator('textarea').inputValue(), 'Instructions New owner edit');

    await close(peer);
    await close(owner);
    await addMaterial(owner, 1);
    await write(owner, 'Owner with first material');
    await addMaterial(peer, 2);
    assert.equal(await form.getByLabel('任务名称', { exact: true }).inputValue(), 'Owner with first material');
    assert.equal(await form.locator('textarea').inputValue(), 'Instructions Owner with first material');
    assert.deepEqual(await form.locator('.work-material button').evaluateAll(nodes => nodes.map(el => el.getAttribute('aria-label'))),
      ['移除资料 #1', '移除资料 #2']);
    await back(peer);
    await back(owner);
    await resume(owner).click();
    await owner.locator('.work-create').getByRole('button', { name: '取消', exact: true }).click();
    await resume(peer).click(); // label still reflects the earlier snapshot
    assert.equal(await form.getByLabel('任务名称', { exact: true }).inputValue(), '');
    assert.equal(await form.locator('.work-material').count(), 0);

    // A failed write is the one case in which the in-memory edit is newer than storage.
    await write(peer, 'On disk');
    await peer.evaluate(key => {
      const set = Storage.prototype.setItem;
      Storage.prototype.setItem = function (name, value) {
        if (name === key) throw new DOMException('Quota exceeded', 'QuotaExceededError');
        return set.call(this, name, value);
      };
    }, key);
    await write(peer, 'In memory');
    await back(peer);
    await resume(peer).click();
    assert.equal(await form.locator('textarea').inputValue(), 'Instructions In memory');
    let sent;
    await peer.route('**' + prefix + '/work-items', route => {
      if (route.request().method() !== 'POST') return route.fallback();
      sent = route.request().postDataJSON();
      return route.fulfill({ json: overview });
    });
    await form.locator('.btn.primary').click();
    await peer.locator('.work-detail').waitFor();
    assert.equal(sent.instructions, 'Instructions In memory');
    await back(peer);
    await peer.getByRole('button', { name: '新建任务', exact: true }).waitFor();
    assert.equal(await peer.evaluate(key => localStorage.getItem(key), key), null);
  } finally {
    await context.close();
  }
}

async function mergeEdits(browser) {
  const context = await browser.newContext({ viewport: { width: 390, height: 830 }, locale: 'zh-CN', serviceWorkers: 'block' });
  try {
    const owner = await context.newPage(), peer = await context.newPage();
    for (const page of [owner, peer]) {
      page.setDefaultTimeout(4500);
      await mock(page, { id: 1 });
      await page.route('**' + prefix + '/executors', route => route.fulfill({ json: { executors: [
        { token_id: 't_owner', name: 'Test executor', permissions: ['read', 'execute_work'], presence: 'polling', has_access: true },
      ] } }));
      await page.goto(chat);
    }
    const form = page => page.locator('.work-create');
    const materials = page => form(page).locator('.work-material button').evaluateAll(nodes => nodes.map(n => n.getAttribute('aria-label')));
    await addMaterial(owner, 1);
    await write(owner, 'Original');
    await addMaterial(peer, 2);
    await form(peer).locator('textarea').fill('Peer instructions');
    await form(peer).getByText('Test executor', { exact: true }).click();
    await form(peer).getByRole('button', { name: '换形象', exact: true }).click();
    await form(peer).getByText('VEX · 折角星梭', { exact: true }).click();
    await form(peer).locator('.agent-option.on svg.persona-vex').waitFor();
    assert.ok(await form(peer).getByRole('radio', { name: 'Test executor' }).isChecked());
    assert.equal(await form(peer).locator('textarea').inputValue(), 'Peer instructions');
    await form(peer).getByRole('button', { name: '收起形象' }).click();

    await form(owner).getByLabel('任务名称', { exact: true }).fill('Owner title');
    assert.equal(await form(owner).locator('textarea').inputValue(), 'Peer instructions');
    assert.ok(await form(owner).getByRole('radio', { name: 'Test executor' }).isChecked());
    assert.deepEqual(await materials(owner), ['移除资料 #1', '移除资料 #2']);

    await form(peer).getByLabel('任务名称', { exact: true }).fill('Last title');
    await form(owner).getByRole('button', { name: '移除资料 #1' }).click();
    assert.equal(await form(owner).getByLabel('任务名称', { exact: true }).inputValue(), 'Last title');
    await form(peer).getByRole('button', { name: '移除资料 #2' }).click();
    assert.deepEqual(await materials(peer), []);
    await peer.reload();
    await peer.getByRole('button', { name: '会话操作' }).click();
    await peer.getByRole('menuitem', { name: /^任务/ }).click();
    await peer.getByRole('button', { name: '继续编辑任务草稿' }).click();
    assert.equal(await form(peer).getByLabel('任务名称', { exact: true }).inputValue(), 'Last title');
    assert.equal(await form(peer).locator('textarea').inputValue(), 'Peer instructions');
    assert.ok(await form(peer).getByRole('radio', { name: 'Test executor' }).isChecked());
    assert.deepEqual(await materials(peer), []);

    // The owner still has #2 on screen. Actively editing after a peer discards starts a new draft from that form.
    await form(peer).getByRole('button', { name: '取消', exact: true }).click();
    await form(owner).locator('textarea').fill('Explicit new instructions');
    await peer.getByRole('button', { name: '继续编辑任务草稿' }).click();
    assert.equal(await form(peer).locator('textarea').inputValue(), 'Explicit new instructions');
    assert.deepEqual(await materials(peer), ['移除资料 #2']);
  } finally {
    await context.close();
  }
}

async function materialLogout(browser, removeFirst) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', serviceWorkers: 'block' });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(4500);
    await mock(page, { id: 1 });
    await page.route('**' + prefix + '/work-items', r => r.fulfill({ json: list([task]) }));
    let logoutRequests = 0;
    const responses = removeFirst ? [200] : [503, 401, 200];
    await page.route('**/api/auth/logout', r => {
      const status = responses[logoutRequests++];
      return r.fulfill({ status, json: status === 200 ? { ok: true } : { detail: 'Temporary failure' } });
    });
    await page.goto(chat);
    await page.locator('#msg-1 .bubble').click();
    await page.getByRole('button', { name: '消息 #1 的更多操作' }).click();
    await page.getByRole('menuitem', { name: '添加到任务…' }).click();
    await page.getByRole('button', { name: '补充要求', exact: true }).click();
    const remove = page.getByRole('button', { name: '移除资料 #1', exact: true });
    await remove.waitFor();
    const logout = async () => {
      await page.getByRole('button', { name: '账户：reader1' }).click();
      await page.getByRole('menuitem', { name: '退出登录' }).click();
    };
    await logout();
    const dialog = page.getByRole('alertdialog', { name: '退出登录？' });
    await dialog.getByRole('button', { name: '取消', exact: true }).click();
    assert.equal(logoutRequests, 0);
    await remove.waitFor();
    if (removeFirst) await remove.click();
    else {
      const problem = page.locator('.notice-toast').filter({ hasText: '未能确认退出登录' });
      for (const _status of responses.slice(0, -1)) {
        await logout();
        await dialog.getByRole('button', { name: '仍然退出' }).click();
        await problem.last().waitFor();
        await remove.waitFor();
        assert.ok(await page.evaluate(key => localStorage.getItem(key), 'convault.draft.u1.materials:' + conversation.id));
        await problem.last().getByRole('button').click();
      }
    }
    await logout();
    if (!removeFirst) await dialog.getByRole('button', { name: '仍然退出' }).click();
    await page.locator('.login-card').waitFor();
    assert.equal(logoutRequests, responses.length);
    assert.equal(await page.evaluate(key => localStorage.getItem(key), 'convault.draft.u1.materials:' + conversation.id), null);
  } finally {
    await context.close();
  }
}

for (const engine of [chromium, webkit]) {
  const browser = await engine.launch();
  try {
    await mergeEdits(browser);
    console.log('PASS', engine.name(), 'merge individual edits and material removals across two open drafts');
    for (const scenario of ['account change', 'another tab adds materials', 'another tab restores identical contents']) {
      await check(browser, scenario);
      console.log('PASS', engine.name(), scenario);
    }
    await anotherTabOpensAndClosesDraft(browser);
    console.log('PASS', engine.name(), 'open, cancel and revisit a task draft edited in another tab');
    await staleEditorActions(browser);
    console.log('PASS', engine.name(), 'clear stale text, add materials, reopen deleted and memory-only drafts');
    for (const removeFirst of [false, true]) {
      await materialLogout(browser, removeFirst);
      console.log('PASS', engine.name(), removeFirst ? 'logout after removing the last material' : 'logout with selected materials');
    }
  } finally {
    await browser.close();
  }
}

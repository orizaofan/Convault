// Disposable local instance only. Real storage and web writes. The executor question is scripted via MCP.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chromium, webkit } from 'playwright';

const { BASE_URL: base, ADMIN_PASSWORD, SHOTS } = process.env;
assert(ADMIN_PASSWORD && ['127.0.0.1', 'localhost'].includes(new URL(base).hostname));

async function exercise(page, tag) {
  page.setDefaultTimeout(9500);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  const login = await page.request.post(base + '/api/auth/login', { data: { username: 'admin', password: ADMIN_PASSWORD } });
  assert(login.ok());
  const csrf = (await page.context().cookies(base)).find(c => c.name.endsWith('cv_csrf')).value;
  const api = async (path, data) => {
    const res = await page.request.fetch(base + '/api/' + path, {
      method: data ? 'POST' : 'GET', data, headers: { 'X-CSRF-Token': csrf },
    });
    assert(res.ok(), path + ' ' + res.status());
    return res.json();
  };
  const stamp = randomUUID().slice(0, 8);
  const cid = (await api('conversations', { title: '周报 ' + stamp })).id;
  const path = 'conversations/' + cid;
  const executor = await api('tokens', { name: '校对 ' + stamp, conversation_ids: [cid],
    permissions: ['read', 'execute_work'], expires_in_days: 1 });
  const tool = async (name, args) => {
    const res = await fetch(base + '/mcp', { method: 'POST', headers: {
      'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
      Authorization: 'Bearer ' + executor.token,
    }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name, arguments: { ...args, idempotency_key: randomUUID() } } }) });
    const { result } = await res.json();
    assert(result && !result.isError, name);
    return result.structuredContent;
  };
  const task = await api(path + '/work-items', { title: '校对周报', instructions: '核对周报', executor_token_id: executor.id });
  const wid = task.work_item.work_item_id;
  const claim = await tool('claim_work_item', { work_item_id: wid });
  await tool('request_user_input', { run_id: claim.run_id, question: '哪份周报？' });
  await page.goto(base + '/#/c/' + cid);
  const input = page.locator('.composer textarea');
  const button = name => page.getByRole('button', { name, exact: true });
  const choose = bytes => page.locator('.composer input[type=file]').evaluate((el, bytes) => {
    const files = new DataTransfer();
    files.items.add(new File([bytes], '周报.txt', { type: 'text/plain', lastModified: 1700000000000 }));
    el.files = files.files;
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }, bytes);
  const ready = page.locator('.composer .pending.done');
  const bar = page.locator('.reply-bar');
  await input.fill('周报');
  await input.press('Enter');
  await input.pressSequentially('draft');
  assert.equal(await input.inputValue(), '周报\ndraft');
  await choose('east');
  await ready.waitFor();
  const question = page.locator('.question-state.open');
  await question.locator('.question-reply').waitFor();
  const reply = await question.locator('button').boundingBox();
  const deadline = await question.locator('span.muted').boundingBox();
  assert.ok(deadline.x >= reply.x + reply.width + 8 || deadline.y >= reply.y + reply.height + 6);
  await button('回复这个问题').tap();
  await bar.waitFor();
  assert.equal(await input.inputValue(), '');
  assert.equal(await ready.count(), 0);
  await input.fill('西区');
  await choose('west');
  await ready.waitFor();
  await button('取消回复（草稿保留）').tap();
  assert.equal(await input.inputValue(), '周报\ndraft');
  await page.reload();
  await ready.waitFor();
  await button('回复这个问题').tap();
  await bar.waitFor();
  await ready.waitFor();
  assert.equal(await input.inputValue(), '西区');
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
  if (SHOTS) await page.screenshot({ path: SHOTS + '/' + tag + '.png' });

  // Commit once, drop only its response, and exercise the real receipt replay.
  const attempts = [];
  await page.route('**/api/work-items/' + wid + '/inputs', async route => {
    attempts.push(route.request().postDataJSON());
    if (attempts.length > 1) return route.continue();
    const res = await route.fetch();
    assert(res.ok(), 'answer not saved ' + res.status());
    await route.abort('connectionreset');
  });
  await button('发送回答').tap();
  await page.getByText(/尚未收到回答回执/).waitFor();
  assert.equal(await input.inputValue(), '西区');
  await button('发送回答').tap();
  await bar.waitFor({ state: 'detached' });
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts[0], attempts[1]);
  assert.equal(await input.inputValue(), '周报\ndraft');
  await ready.waitFor();
  const sent = page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith(path + '/messages'));
  await button('发送').tap();
  assert((await sent).ok());
  const rows = (await api(path + '/messages')).items;
  const answers = rows.filter(m => m.work?.kind === 'answer');
  const drafts = rows.filter(m => m.text === '周报\ndraft');
  assert.equal(answers.length, 1);
  assert.equal(answers[0].text, '西区');
  assert.equal(drafts.length, 1);
  const files = [];
  for (const [row, content] of [[answers[0], 'west'], [drafts[0], 'east']]) {
    assert.equal(row.attachments.length, 1);
    const file = row.attachments[0];
    assert.equal(file.original_name, '周报.txt');
    const res = await page.request.get(base + '/api/attachments/' + file.id + '/content');
    assert(res.ok());
    assert.equal(await res.text(), content);
    files.push(file.id);
  }
  assert.notEqual(...files);
  const sibling = (await api('conversations', { title: '周报 ' + stamp })).id;
  const shared = '分享记录 ' + stamp;
  await page.goto(base + '/#/share?text=' + encodeURIComponent(shared));
  const dest = page.getByLabel('目标会话');
  const submit = page.locator('.share-target-body button[type=submit]');
  await dest.waitFor();
  assert.equal(await dest.inputValue(), '');
  assert(await submit.isDisabled());
  await dest.locator('option[value="' + sibling + '"]').waitFor({ state: 'attached' });
  const options = await dest.locator('option').filter({ hasText: stamp }).allTextContents();
  assert.equal(new Set(options).size, 2);
  assert(options.some(text => text.includes('0 条消息')));
  await dest.selectOption(cid);
  assert.match(await page.locator('.share-destination').innerText(), /4 条消息/);
  if (SHOTS) await page.screenshot({ path: SHOTS + '/share-' + tag + '.png' });
  const saved = page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith(path + '/messages'));
  await submit.tap();
  assert((await saved).ok());
  assert.equal((await api(path + '/messages')).items.filter(m => m.text === shared).length, 1);
  assert.equal((await api('conversations/' + sibling + '/messages')).items.length, 0);
  // Dispatch feedback belongs to the chat, not the earlier task opened immediately afterwards.
  const next = await tool('claim_work_item', { work_item_id: wid });
  await tool('submit_work_result', { run_id: next.run_id, lease_token: next.lease_token, summary: '核对完毕' });
  await page.goto(base + '/#/c/' + cid);
  await input.fill('@');
  await page.locator('.mention-item').filter({ hasText: stamp }).first().tap();
  await input.fill('检查交付文件');
  await page.locator('.assign-send').tap();
  const toast = page.locator('.notice-toast.info').filter({ hasText: '已派单给' });
  await toast.waitFor();
  await page.evaluate(hash => { location.hash = hash; }, '#/c/' + cid + '/w/' + wid);
  await page.locator('.work-detail[data-task-id="' + wid + '"]').waitFor();
  assert.equal(await toast.count(), 0);
  assert.deepEqual(errors, []);
  console.log('PASS', tag, cid, files.join(' '), 'two attempts, one answer, verified bytes and share');
}

for (const [engine, width] of [[webkit, 320], [chromium, 390], [webkit, 412]]) {
  const browser = await engine.launch();
  try {
    const page = await browser.newPage({ locale: 'zh-CN', serviceWorkers: 'block', isMobile: true,
      hasTouch: true, viewport: { width, height: 786 } });
    await exercise(page, engine.name() + '-' + width);
  } finally { await browser.close(); }
}

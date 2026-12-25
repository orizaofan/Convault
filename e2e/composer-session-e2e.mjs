// Start the frontend locally, then run BASE_URL=http://127.0.0.1:5173 node composer-session-e2e.mjs.
// Responses are synthetic, including the delayed acknowledgements and logout failures.
import assert from 'node:assert/strict';
import { chromium, devices, webkit } from 'playwright';
import { draftIs, conversation, file, list, message, mockApi, prefix } from './conversation-fixture.mjs';

const base = process.env.BASE_URL ?? 'http://127.0.0.1:5173';
const chat = base + '/#/c/' + conversation.id;
const first = { ...message, id: 'first', text: 'First source', attachments: [] };
const second = { ...first, seq: 2, id: 'second', text: 'Second source' };
const editor = page => page.getByLabel('消息内容');
const draftKey = 'convault.draft.u1.message:' + conversation.id;

async function revisit(page) {
  await page.goto(base + '/#/');
  await page.locator('.sidebar .conv-item').click();
  await editor(page).waitFor();
}

async function openChat(page, { holdEvents = false } = {}) {
  await mockApi(page);
  // Reconnecting SSE also probes auth/me. Isolate the 401 tests before the first request.
  if (holdEvents) await page.route('**/api/events', () => {});
  await page.route('**' + prefix + '/messages?limit=*', route => route.fulfill({ json: list([first, second]) }));
  await page.goto(chat);
  await page.locator('#msg-2').waitFor();
}

// Keep the POST pending while the user performs other actions through the UI.
async function holdPost(page, path, json) {
  let release, record;
  const gate = new Promise(resolve => { release = resolve; });
  const requested = new Promise(resolve => { record = resolve; });
  await page.route('**' + path, async route => {
    if (route.request().method() !== 'POST') return route.fallback();
    record(route.request().postDataJSON());
    await gate;
    await route.fulfill({ json });
  });
  return { requested, release };
}

async function quote(page, seq) {
  const msg = page.locator('#msg-' + seq);
  if (!(await msg.getAttribute('class')).includes('actions-open')) await msg.locator('.bubble').tap();
  await page.getByRole('button', { name: '消息 #' + seq + ' 的更多操作' }).click();
  await page.getByRole('menuitem', { name: '引用此消息' }).click();
}

async function upload(page, name) {
  await page.locator('.composer input[type=file]').setInputFiles({ name, mimeType: 'text/plain', buffer: Buffer.alloc(0) });
  await page.locator('.pending.done').filter({ hasText: name }).waitFor();
}

async function uploadRoutes(page) {
  await page.route('**/api/attachments/att-*.txt', route => route.fulfill({ json: { ...file, message_id: null } }));
  await page.route('**' + prefix + '/upload-sessions', route => route.fulfill({
    json: { upload_id: route.request().postDataJSON().filename, status: 'pending', received_bytes: 0, declared_size_bytes: 0 },
  }));
  await page.route('**/api/upload-sessions/*/complete', route => {
    const name = new URL(route.request().url()).pathname.split('/').at(-2);
    return route.fulfill({ json: { attachment: { ...file, id: 'att-' + name, message_id: null, original_name: name } } });
  });
}

async function ordinaryMessage(page) {
  await openChat(page);
  await uploadRoutes(page);
  await quote(page, 1);
  await upload(page, 'sent.txt');
  await editor(page).fill('sent text');
  const ack = await holdPost(page, prefix + '/messages', { ...message, id: 'sent', seq: 3, text: 'sent text' });
  await page.locator('.composer .send').click();
  const sent = await ack.requested;
  assert.equal(sent.reply_to_message_id, first.id);
  assert.deepEqual(sent.attachment_ids, ['att-sent.txt']);
  assert.ok(await page.getByLabel('移除 sent.txt').isDisabled());

  await editor(page).fill('next draft');
  await quote(page, 2);
  await upload(page, 'next.txt');
  ack.release();
  await page.locator('.send[aria-busy=false]').waitFor();
  assert.equal(await editor(page).inputValue(), 'next draft');
  assert.equal(await page.evaluate(key => JSON.parse(localStorage.getItem(key)).v, draftKey), 'next draft');
  assert.deepEqual(await page.locator('.pending-name').allTextContents(), ['next.txt']);
  assert.equal(await page.getByLabel('移除引用 #1').count(), 0);
  await page.getByLabel('移除引用 #2').waitFor();
  const nextPost = page.waitForRequest(r => r.method() === 'POST' && new URL(r.url()).pathname === prefix + '/messages');
  await page.locator('.composer .send').click();
  const next = (await nextPost).postDataJSON();
  assert.equal(next.text, 'next draft');
  assert.deepEqual(next.attachment_ids, ['att-next.txt']);
  assert.equal(next.reply_to_message_id, second.id);
}

async function delayedSpaceReceipt(page) {
  const space = { id: 7, name: '复核组', status: 'ready', role: 'member', archived: false };
  await mockApi(page, { '/api/spaces': list([space]), '/api/spaces/7': space, [prefix + '/schedules']: list([]) });
  await page.goto(chat);
  await editor(page).fill('私人会话里发出的消息');
  const ack = await holdPost(page, prefix + '/messages', { ...first, seq: 3, id: 'sent' });
  await page.locator('.composer .send').click();
  await ack.requested;
  // Reuse the same synthetic conversation ID across spaces to catch mis-scoped writes.
  await page.goto(base + '/#/w/7/c/' + conversation.id);
  await page.waitForFunction(() => document.querySelector('.mobile-back')?.getAttribute('href')?.includes('/w/7'));
  assert.equal(await editor(page).inputValue(), '');
  await editor(page).fill('项目草稿');
  ack.release();
  await page.waitForFunction(k => localStorage.getItem(k) === null, draftKey);
  assert.equal(await editor(page).inputValue(), '项目草稿');
  await page.reload();
  assert.equal(await editor(page).inputValue(), '项目草稿');
}

async function blockedStorage(page) {
  await openChat(page);
  await page.evaluate(key => {
    const original = Storage.prototype.setItem;
    Storage.prototype.setItem = function(k, v) {
      if (k === key) throw new DOMException('full', 'QuotaExceededError');
      return original.call(this, k, v);
    };
  }, draftKey);
  await editor(page).fill('只在当前页面');
  await page.getByText('本机暂存失败，请勿离开').waitFor();
  assert.equal(await editor(page).inputValue(), '只在当前页面');
}

async function uploadLookupFailure(page) {
  await openChat(page);
  let sessions = 0, lookups = 0, attempts = 0;
  const uploadSession = { upload_id: 'resume', status: 'pending', received_bytes: 0 };
  await page.route('**' + prefix + '/upload-sessions', route => {
    sessions++;
    return route.fulfill({ json: uploadSession });
  });
  await page.route('**/api/upload-sessions/resume', route => {
    if (++lookups === 1) return route.fulfill({ status: 503, json: { detail: 'retry lookup' } });
    return route.fulfill({ json: { ...uploadSession, status: 'ready' } });
  });
  await page.route('**/api/upload-sessions/resume/complete', route => {
    if (++attempts <= 2) return route.abort('failed');
    return route.fulfill({ json: { attachment: { ...file, id: 'resume-file', message_id: null } } });
  });
  await page.locator('.composer input[type=file]').setInputFiles({ name: 'resume.txt', mimeType: 'text/plain', buffer: Buffer.alloc(0) });
  const retry = page.locator('.pending-actions').getByRole('button', { name: '重试' });
  await retry.click();
  await page.locator('.pending.error').filter({ hasText: 'retry lookup' }).waitFor();
  await retry.click();
  await page.locator('.pending.done').waitFor();
  assert.deepEqual([sessions, lookups, attempts], [1, 2, 3]);
}

async function failedMessage(page) {
  await openChat(page);
  const attempts = [];
  await page.route('**' + prefix + '/messages', route => {
    if (route.request().method() !== 'POST') return route.fallback();
    attempts.push(route.request().postDataJSON());
    if (attempts.length < 3) return route.fulfill({ status: 503, json: { detail: 'unavailable' } });
    return route.fulfill({ json: { ...message, seq: 3, text: attempts[2].text } });
  });
  await editor(page).fill('retry unchanged');
  for (let i = 0; i < 2; i++) {
    const response = page.waitForResponse(r => r.status() === 503);
    await page.locator('.composer .send').click();
    await response;
    await page.locator('.send[aria-busy=false]').waitFor();
    await draftIs(page, 'retry unchanged');
    if (i === 0) await page.reload();
    else await revisit(page);
  }
  assert.equal(attempts[0].client_message_id, attempts[1].client_message_id);
  await editor(page).fill('edited after failure');
  await page.locator('.composer .send').click();
  await page.waitForFunction(() => document.querySelector('.composer textarea').value === '');
  assert.notEqual(attempts[1].client_message_id, attempts[2].client_message_id);
}

async function revisitedMessage(page) {
  await openChat(page);
  const ack = await holdPost(page, prefix + '/messages', { ...message, id: 'sent', seq: 3 });
  await editor(page).fill('repeatable text');
  await page.locator('.composer .send').click();
  await ack.requested;
  await page.goto(base + '/#/');
  await page.locator('.sidebar .conv-item').click();
  assert.equal(await page.locator('.composer .send').isDisabled(), true);
  await editor(page).fill('');
  await editor(page).fill('repeatable text');
  ack.release();
  await page.locator('.send[aria-busy=false]').waitFor();
  assert.equal(await editor(page).inputValue(), 'repeatable text', 're-entering identical text is a new edit');
}

async function quickAssign(page) {
  await openChat(page);
  await page.route('**' + prefix + '/executors', route => route.fulfill({
    json: { executors: [{ token_id: 'example', name: '校对员', permissions: ['read', 'execute_work'], presence: 'connected' }] },
  }));
  await editor(page).fill('@');
  await page.getByRole('option', { name: /校对员/ }).waitFor();
  await page.getByRole('option', { name: /校对员/ }).tap();
  await page.locator('.assign-bar').waitFor();
  await editor(page).fill('task instructions');
  const ack = await holdPost(page, prefix + '/work-items', {});
  await page.locator('.composer .send').click();
  assert.equal((await ack.requested).instructions, 'task instructions');
  await editor(page).fill('next message after task');
  await quote(page, 2);
  ack.release();
  await page.locator('.send[aria-busy=false]').waitFor();
  assert.equal(await editor(page).inputValue(), 'next message after task');
  await page.getByLabel('移除引用 #2').waitFor();
  assert.equal(await page.locator('.assign-bar').count(), 0);
}

async function answer(page) {
  await openChat(page);
  // Restore a real persisted answer binding and the ordinary draft that was set aside.
  await page.evaluate(id => {
    const save = (key, v) => localStorage.setItem('convault.draft.u1.' + key + ':' + id, JSON.stringify({ at: Date.now(), v }));
    save('reply', { workId: 'wi_review', questionId: 'question', name: '校对员', seq: 1, text: 'Which edition?', title: 'Review' });
    save('aside', 'original message draft');
    save('message', 'my answer');
  }, conversation.id);
  await page.reload();
  await page.locator('.reply-bar').waitFor();
  const ack = await holdPost(page, '/api/work-items/wi_review/inputs', {});
  await page.locator('.composer .send').click();
  assert.equal((await ack.requested).question_id, 'question');
  await editor(page).fill('new notes');
  ack.release();
  await page.locator('.send[aria-busy=false]').waitFor();
  assert.equal(await editor(page).inputValue(), 'new notes');
  assert.equal(await page.locator('.reply-bar').count(), 0);
  assert.match(await page.locator('.aside-bar').innerText(), /original message draft/);
}

async function cancelStandaloneAnswer(page) {
  await openChat(page);
  await page.evaluate(id => {
    localStorage.setItem('convault.draft.u1.reply:' + id, JSON.stringify({ at: Date.now(),
      v: { workId: 'wi_review', questionId: 'question', name: '校对员', seq: 1, text: 'Which edition?', title: 'Review' } }));
  }, conversation.id);
  await page.reload();
  await page.locator('.reply-bar').waitFor();
  const picker = await page.locator('.composer input[type=file]').elementHandle();
  await editor(page).fill('只答这个问题');
  await page.getByRole('button', {name: '取消回复（草稿保留）'}).tap();
  assert.equal(await editor(page).inputValue(), '');
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('convault.draft.u1.answer:wi_review:question')).v), '只答这个问题');
  assert.equal(await picker.evaluate(input => input.isConnected), false);
  await page.reload();
  assert.equal(await editor(page).inputValue(), '');
  assert.equal(await page.locator('.reply-bar').count(), 0);
}

// Use the same bytes, name, size and modification time. The two messages need
// independent upload sessions even if the first completion response is late.
async function overlappingAnswerUpload(page) {
  await openChat(page);
  await page.evaluate(id => {
    const save = (key, v) => localStorage.setItem('convault.draft.u1.' + key + ':' + id, JSON.stringify({ at: Date.now(), v }));
    save('reply', { workId: 'wi_review', questionId: 'question', name: '校对员', seq: 1, text: 'Which edition?', title: 'Review' });
    save('aside', 'original message draft');
    save('message', 'answer draft');
  }, conversation.id);
  await page.reload();
  await page.locator('.reply-bar').waitFor();
  let sessions = 0;
  await page.route('**' + prefix + '/upload-sessions', route => route.fulfill({
    json: { upload_id: 'overlap-' + ++sessions, status: 'pending', received_bytes: 0 },
  }));
  await page.route('**/api/upload-sessions/overlap-*/chunks/0', route =>
    route.fulfill({ json: { received_bytes: 4 } }));
  const completed = n => ({ attachment: { ...file, id: 'att_overlap_' + n, message_id: null,
    original_name: '周报.txt', size_bytes: 4 } });
  const firstUpload = await holdPost(page, '/api/upload-sessions/overlap-1/complete', completed(1));
  await page.route('**/api/upload-sessions/overlap-2/complete', route => route.fulfill({ json: completed(2) }));
  const choose = () => page.locator('.composer input[type=file]').evaluate(input => {
    const dt = new DataTransfer();
    dt.items.add(new File(['east'], '周报.txt', { type: 'text/plain', lastModified: 456 }));
    input.files = dt.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
  try {
    const pending = page.waitForRequest('**/api/upload-sessions/overlap-1/complete');
    await choose();
    await pending;
    await page.getByRole('button', {name: '取消回复（草稿保留）'}).click();
    assert.equal(await editor(page).inputValue(), 'original message draft');
    await choose();
    await page.locator('.pending.done').waitFor();
    assert.equal(sessions, 2);
  } finally {
    firstUpload.release();
  }
  const key = 'convault.draft.u1.uploads:' + conversation.id;
  await page.waitForFunction(key => JSON.parse(localStorage.getItem(key)).v.filter(r => r.attachment).length === 2, key);
  const entries = await page.evaluate(key => JSON.parse(localStorage.getItem(key)).v, key);
  assert.equal(entries.find(r => r.answer === 'answer:wi_review:question').attachment.id, 'att_overlap_1');
  assert.equal(entries.find(r => !r.answer).attachment.id, 'att_overlap_2');
  assert.equal(await page.locator('.pending.done').count(), 1);
}

async function crossTabReceipt(page) {
  await openChat(page);
  await uploadRoutes(page);
  await upload(page, 'sent-by-first.txt');
  await editor(page).fill('first tab');
  const ack = await holdPost(page, prefix + '/messages', { ...message, id: 'sent', seq: 3 });
  const other = await page.context().newPage();
  try {
    await mockApi(other);
    await uploadRoutes(other);
    await other.goto(chat);
    await upload(other, 'only-in-second.txt');
    await editor(other).fill('draft from the other tab');
    await page.locator('.composer .send').click();
    await ack.requested;
    ack.release();
    await page.locator('.send[aria-busy=false]').waitFor();
    await other.reload();
    assert.equal(await editor(other).inputValue(), 'draft from the other tab');
    assert.deepEqual(await other.locator('.pending-name').allTextContents(), ['only-in-second.txt']);
  } finally { await other.close(); }
}

async function proxy401(page) {
  await openChat(page, { holdEvents: true });
  await editor(page).fill('my unsent note');
  const other = await page.context().newPage();
  try {
    await openChat(other);
    let sends = 0;
    await page.route('**' + prefix + '/messages', route => {
      if (route.request().method() !== 'POST') return route.fallback();
      return route.fulfill(++sends > 1
        ? { status: 401, json: { detail: 'Authentication required' } }
        : { status: 401, contentType: 'text/html', body: '<p>Sign in to the proxy</p>' });
    });
    await page.locator('.composer .send').click();
    await page.getByText(/发送失败/).waitFor();
    await draftIs(page, 'my unsent note');
    assert.equal(await other.evaluate(() => localStorage.getItem('convault.auth-sync')), null);
    const previous = await other.evaluate(key => JSON.parse(localStorage.getItem(key)).v, draftKey);
    assert.equal(previous, 'my unsent note');
    const validSession = page.waitForResponse(r => r.url().endsWith('/api/auth/me') && r.ok());
    await page.locator('.composer .send').click();
    await validSession;
    await page.getByText(/发送失败/).waitFor();
    await draftIs(page, 'my unsent note');
    await page.route('**/api/auth/me', r => sends < 3 ? r.fallback() : r.fulfill({ status: 401, json: { detail: 'Authentication required' } }));
    await page.locator('.composer .send').click();
    await page.locator('.login-card').waitFor();
    await other.locator('.login-card').waitFor();
    assert.equal(sends, 3);
    assert.equal(await other.evaluate(key => localStorage.getItem(key), draftKey), null);
  } finally { await other.close(); }
}

async function renewedSession(page) {
  await openChat(page, { holdEvents: true });
  await editor(page).fill('same user, newer login');
  const peer = await page.context().newPage();
  try {
    await openChat(peer);
    await page.bringToFront();
    let release, started;
    const gate = new Promise(r => { release = r; });
    const pending = new Promise(r => { started = r; });
    let probes = 0;
    await page.route('**/api/auth/me', async r => {
      if (++probes > 1) return r.fulfill({ json: { user_id: 1, username: 'mobile-reader', role: 'admin' } });
      started();
      await gate;
      return r.fulfill({ status: 401, json: { detail: 'Authentication required' } });
    });
    await page.route('**' + prefix + '/messages', r => r.fulfill({ status: 401, json: { detail: 'Authentication required' } }));
    await page.locator('.composer .send').click();
    await pending;
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    const renewed = page.waitForResponse(r => r.url().endsWith('/api/auth/me') && r.ok());
    await peer.evaluate(() => localStorage.setItem('convault.auth-sync', JSON.stringify({ kind: 'login', userId: 1, at: Date.now() })));
    await renewed;
    const late = page.waitForResponse(r => r.url().endsWith('/api/auth/me') && r.status() === 401);
    release();
    await late;
    await draftIs(page, 'same user, newer login');
    assert.equal(await peer.evaluate(() => JSON.parse(localStorage.getItem('convault.auth-sync')).kind), 'login');
    assert.equal(probes, 2);
  } finally { await peer.close(); }
}

async function proxyChunk401(page) {
  await openChat(page);
  await editor(page).fill('draft next to my upload');
  await page.route('**' + prefix + '/upload-sessions', r => r.fulfill({
    json: { upload_id: 'fixture', status: 'pending', received_bytes: 0, declared_size_bytes: 4 },
  }));
  await page.route('**/api/upload-sessions/fixture/chunks/0', r => r.fulfill({
    status: 401, contentType: 'text/html', body: '<p>Gateway authentication</p>',
  }));
  await page.locator('.composer input[type=file]').setInputFiles({ name: 'four.txt', mimeType: 'text/plain', buffer: Buffer.from('four') });
  await page.locator('.pending.error').waitFor();
  await draftIs(page, 'draft next to my upload');
  assert.equal(await page.evaluate(() => localStorage.getItem('convault.auth-sync')), null);
}

async function revisitedAssignment(page) {
  await openChat(page);
  await page.route('**' + prefix + '/executors', r => r.fulfill({
    json: { executors: [{ token_id: 'agent', name: '校对员', permissions: ['read', 'execute_work'], presence: 'connected' }] },
  }));
  await quote(page, 1);
  await editor(page).fill('@');
  await page.getByRole('option', { name: /校对员/ }).click();
  await editor(page).fill('my assignment');
  let release;
  const gate = new Promise(r => { release = r; });
  const attempts = [];
  await page.route('**' + prefix + '/work-items', async r => {
    if (r.request().method() !== 'POST') return r.fallback();
    attempts.push(r.request().postDataJSON());
    if (attempts.length === 1) {
      await gate;
      return r.fulfill({ status: 503, json: { detail: 'offline' } });
    }
    return r.fulfill({ json: {} });
  });
  const requested = page.waitForRequest(r => r.method() === 'POST' && r.url().endsWith('/work-items'));
  await page.locator('.composer .send').click();
  await requested;
  await revisit(page);
  await page.locator('.assign-bar').waitFor();
  await page.getByLabel('移除引用 #1').waitFor();
  release();
  await page.getByText(/尚未收到派单回执/).waitFor();
  await page.reload();
  await page.getByText(/尚未收到派单回执/).waitFor();
  await page.locator('.composer .send').click();
  await page.waitForFunction(() => document.querySelector('.composer textarea')?.value === '');
  assert.deepEqual(attempts[0], attempts[1]);
  assert.ok(attempts[0].client_message_id);
  assert.deepEqual(attempts[0].material_ids, [first.id]);
  assert.equal(await page.locator('.assign-bar').count(), 0);
}

async function retryContinuedTask(page) {
  await mockApi(page);
  const executor = { token_id: 'agent', name: '校对员', permissions: ['read', 'execute_work'], presence: 'connected' };
  const work = { work_item_id: 'work_resume', title: 'review', status: 'completed', conversation_id: conversation.id,
    created_at: conversation.created_at, updated_at: conversation.updated_at, executor, outstanding_inputs: 0 };
  const quoted = { ...first, work: { work_item_id: work.work_item_id, kind: 'result', material_ids: [], run_id: null } };
  await page.route('**' + prefix + '/messages?limit=*', r => r.fulfill({ json: list([quoted]) }));
  await page.route('**' + prefix + '/work-items', r => r.fulfill({ json: list([work]) }));
  await page.route('**' + prefix + '/executors', r => r.fulfill({ json: { executors: [executor] } }));
  const attempts = [];
  await page.route('**/api/work-items/work_resume/*', r => {
    attempts.push({ path: new URL(r.request().url()).pathname, body: r.request().postDataJSON() });
    if (attempts.length === 1) {
      work.status = 'pending';
      return r.abort('failed'); // the server applied the continuation, then the connection broke
    }
    return r.fulfill({ json: {} });
  });
  await page.goto(chat);
  await page.evaluate(([id, attachment]) => localStorage.setItem('convault.draft.u1.uploads:' + id, JSON.stringify({
    at: Date.now(), v: [{ key: 'f', name: attachment.original_name, size: attachment.size_bytes, type: 'text/plain', attachment }],
  })), [conversation.id, { ...file, message_id: null }]);
  await page.route('**/api/attachments/' + file.id, r => r.fulfill({ json: { ...file, message_id: attempts.length ? 'already-bound' : null } }));
  await page.reload();
  await quote(page, 1);
  await editor(page).fill('@');
  await page.getByRole('option', { name: /校对员/ }).click();
  await page.locator('.assign-bar').filter({ hasText: '继续任务' }).waitFor();
  await editor(page).fill('Continue review');
  await page.locator('.composer .send').click();
  await page.getByText(/尚未收到派单回执/).waitFor();
  await page.reload();
  await page.locator('.assign-bar').filter({ hasText: '继续任务' }).waitFor();
  await page.locator('.pending.done').waitFor();
  await page.locator('.composer .send').click();
  await page.waitForFunction(() => document.querySelector('.composer textarea')?.value === '');
  assert.equal(attempts[0].path, '/api/work-items/work_resume/continue');
  assert.deepEqual(attempts[0], attempts[1], 'the unchanged retry must use the original endpoint, data and key');
  assert.deepEqual(attempts[1].body.attachment_ids, [file.id]);
}

async function attachmentProbe(page) {
  await openChat(page);
  const uploadsKey = 'convault.draft.u1.uploads:' + conversation.id;
  const saved = { key: 'pending-file', name: file.original_name, size: file.size_bytes, type: 'text/plain', attachment: { ...file, message_id: null } };
  await page.evaluate(([key, item]) => localStorage.setItem(key, JSON.stringify({ at: Date.now(), v: [item] })), [uploadsKey, saved]);
  let status = 503;
  await page.route('**/api/attachments/' + file.id, r => r.fulfill({ status, json: { detail: 'probe failed' } }));
  const observed = page.waitForResponse(r => r.status() === 503);
  await page.reload();
  await observed;
  await page.locator('.pending.done').waitFor();
  assert.equal(await page.evaluate(k => JSON.parse(localStorage.getItem(k)).v[0].attachment.id, uploadsKey), file.id);
  assert.ok(await page.locator('.composer .send').isEnabled());
  status = 404;
  await page.reload();
  await page.locator('.pending.error').waitFor();
  assert.equal(await page.evaluate(k => JSON.parse(localStorage.getItem(k)).v[0].attachment, uploadsKey), undefined);
}

async function logout(page) {
  await openChat(page);
  await editor(page).fill('keep me until signed out');
  let outcome = 'offline';
  await page.route('**/api/auth/logout', route => {
    if (outcome === 'offline') return route.abort('internetdisconnected');
    if (outcome === 'unavailable') return route.fulfill({ status: 503, json: { detail: 'Fixture maintenance' } });
    if (outcome === 'proxy') return route.fulfill({ status: 401, contentType: 'text/html', body: '<p>Proxy response</p>' });
    if (outcome === 'empty') return route.fulfill({ status: 204 });
    if (outcome === 'invalid') return route.fulfill({ json: { ok: false } });
    return route.fulfill({ json: { ok: true } });
  });
  const confirmSignout = async () => {
    await page.goto(base + '/#/');
    await page.getByRole('button', { name: '账户：mobile-reader' }).click();
    await page.getByRole('menuitem', { name: '退出登录' }).click();
    await page.getByRole('button', { name: '仍然退出' }).click();
  };
  for (outcome of ['offline', 'unavailable', 'proxy', 'empty', 'invalid']) {
    await confirmSignout();
    await page.getByRole('alert').filter({ hasText: '确认退出登录' }).waitFor();
    assert.equal(await page.locator('.login-card').count(), 0);
    assert.equal(await page.evaluate(key => JSON.parse(localStorage.getItem(key)).v, draftKey), 'keep me until signed out');
    assert.equal(await page.evaluate(() => localStorage.getItem('convault.auth-sync')), null);
    await page.getByRole('alert').getByRole('button').click();
    await page.locator('.sidebar .conv-item').click();
    await draftIs(page, 'keep me until signed out');
  }
  outcome = 'success';
  await confirmSignout();
  await page.locator('.login-card').waitFor();
  assert.equal(await page.evaluate(key => localStorage.getItem(key), draftKey), null);
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('convault.auth-sync')).kind), 'logout');
}

for (const engine of [webkit, chromium]) {
  const browser = await engine.launch();
  try {
    for (const check of [delayedSpaceReceipt, blockedStorage, uploadLookupFailure, ordinaryMessage, failedMessage, revisitedMessage, quickAssign, answer, cancelStandaloneAnswer, overlappingAnswerUpload, crossTabReceipt, proxy401, renewedSession, proxyChunk401, revisitedAssignment, retryContinuedTask, attachmentProbe, logout]) {
      const context = await browser.newContext({ ...devices['iPhone 17 Pro'], locale: 'zh-CN', serviceWorkers: 'block' });
      const page = await context.newPage();
      page.setDefaultTimeout(6000);
      try {
        await check(page);
        console.log(engine.name(), check.name, 'passed');
      } finally {
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }
}

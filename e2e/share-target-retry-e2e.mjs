// Start the frontend locally, then run BASE_URL=http://127.0.0.1:5173 node share-target-retry-e2e.mjs.
import assert from 'node:assert/strict';
import { chromium, devices, webkit } from 'playwright';
import { conversation, conversationResponses, file, list, message, mockApi } from './conversation-fixture.mjs';

const base = process.env.BASE_URL || 'http://127.0.0.1:5173';
const created = { ...conversation, id: 'conv_share', title: 'Shared files' };

async function share(page, switchDestination) {
  // Deliver the same one-shot payload as the installed share target, without OS integration.
  await page.addInitScript(() => {
    let share = {
      title: 'Shared files', text: 'share this', url: '',
      files: ['a.txt', 'b.txt'].map(name => new File([name], name, { type: 'text/plain' })),
    };
    Object.defineProperty(navigator, 'serviceWorker', { value: {
      register: async () => ({}),
      controller: { postMessage(msg, ports) {
        if (msg.type === 'CONSUME_SHARE') {
          ports[0].postMessage({ share });
          share = null;
        }
      } },
    } });
  });
  await mockApi(page);
  const creates = [], starts = [], writes = [], sessions = new Map();
  const messages = new Map();
  let rejectSecond = true;
  await page.route('**/api/**', async route => {
    const req = route.request(), path = new URL(req.url()).pathname;
    if (path === '/api/conversations' && req.method() === 'POST') {
      creates.push(req.postDataJSON());
      if (creates.length === 1) return route.abort('failed'); // committed; reply was lost
      assert.deepEqual(creates[1], creates[0]);
      return route.fulfill({ json: created });
    }
    if (path.endsWith('/upload-sessions') && req.method() === 'POST') {
      const { filename, size_bytes } = req.postDataJSON();
      const dest = path.split('/')[3];
      starts.push([dest, filename]);
      if (filename === 'b.txt' && rejectSecond) {
        rejectSecond = false;
        return route.fulfill({ status: 507, json: { detail: 'temporary quota' } });
      }
      const id = 'ups_' + starts.length;
      sessions.set(id, { dest, filename, size: size_bytes, bytes: 0 });
      return route.fulfill({ json: { upload_id: id, status: 'pending', received_bytes: 0 } });
    }
    if (path.startsWith('/api/upload-sessions/')) {
      const [, , , id, action] = path.split('/');
      const session = sessions.get(id);
      if (action === 'chunks') {
        session.bytes += req.postDataBuffer().length;
        return route.fulfill({ json: { received_bytes: session.bytes } });
      }
      assert.equal(action, 'complete');
      assert.equal(session.bytes, session.size);
      return route.fulfill({ json: { attachment: { ...file, id: 'att_' + id, original_name: session.filename } } });
    }
    if (path.endsWith('/messages') && req.method() === 'POST') {
      const body = req.postDataJSON();
      writes.push(body);
      const dest = path.split('/')[3];
      for (const att of body.attachment_ids) assert.equal(sessions.get(att.slice(4)).dest, dest);
      messages.set(body.client_message_id, body);
      if (writes.length === 1) return route.abort('failed'); // message committed without an acknowledgement
      return route.fulfill({ json: { ...message, conversation_id: dest, text: body.text } });
    }
    if (path.startsWith('/api/conversations/' + created.id)) {
      const section = path.split('/')[4];
      const data = !section ? created : section === 'executors' ? { executors: [] }
        : section === 'transfers' ? { transfers: [] } : list([]);
      return route.fulfill({ json: data });
    }
    return route.fallback();
  });

  await page.goto(base + '/#/share');
  await page.getByRole('button', { name: '移除 b.txt' }).waitFor();
  const dest = page.getByLabel('目标会话'), save = page.locator('.share-target-body button[type=submit]');
  const alert = page.getByRole('alert');
  await dest.selectOption('__new__');
  await save.click();
  await alert.waitFor();
  assert.ok(creates[0].client_request_id);
  assert.equal(await save.textContent(), '重试');
  assert.ok(await page.getByPlaceholder('输入新会话名称').isDisabled());
  await save.click();
  await page.getByText('保存失败：temporary quota').waitFor();
  assert.equal(await dest.inputValue(), created.id);
  const picker=page.locator('.share-picker-value');
  await picker.waitFor();
  assert.equal(await picker.innerText(),await dest.locator('option:checked').textContent());
  assert.ok(await picker.evaluate(e=>e.scrollWidth<=e.clientWidth+1));
  assert.deepEqual(starts, [[created.id, 'a.txt'], [created.id, 'b.txt']]);
  if (switchDestination) await dest.selectOption(conversation.id);
  await save.click();
  await page.waitForFunction(() => document.querySelector('.share-target-body textarea')?.disabled &&
    !!document.querySelector('.share-target-body [role=alert]'));
  assert.ok(await dest.isDisabled());
  await save.click();
  const target = switchDestination ? conversation.id : created.id;
  await page.waitForURL('**/#/c/' + target);
  assert.equal(creates.length, 2);
  assert.deepEqual(starts.slice(2), switchDestination ? [[target, 'a.txt'], [target, 'b.txt']] : [[target, 'b.txt']]);
  assert.equal(writes.length, 2);
  assert.equal(messages.size, 1);
  assert.deepEqual(writes[0], writes[1]);
  assert.equal(writes[0].attachment_ids.length, 2);
}

async function shareWithoutActiveWorker(page) {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'serviceWorker', { value: {
      register: async () => { throw new Error('Registration failed'); },
      controller: null,
      getRegistration: async () => undefined,
      ready: new Promise(() => {}),
    } });
  });
  await mockApi(page);
  await page.goto(base + '/#/share?text=Shared%20note');
  const editor = page.locator('.share-target-body textarea');
  await editor.waitFor({ timeout: 5000 });
  assert.equal(await editor.inputValue(), 'Shared note');
  await page.goto(base + '/#/share');
  await page.getByText(/当前没有待处理的系统分享内容/).waitFor();
  await editor.fill('Manual note');
  assert.ok(await page.locator('.share-target-body button[type=submit]').isDisabled());
}

async function chooseDestination(page) {
  const next = { ...conversation, id: 'conv_second', title: 'Second destination' };
  await mockApi(page, conversationResponses(next, [], []));
  let releaseList;
  const gate = new Promise(resolve => { releaseList = resolve; });
  let failList = true;
  await page.route('**/api/conversations?**', async route => {
    const params = new URL(route.request().url()).searchParams;
    if (params.get('limit') !== '200') {
      return route.fulfill({ json: list(params.has('q') ? [conversation] : [conversation, next]) });
    }
    assert.equal(params.get('archived'), 'exclude');
    if (failList) return route.fulfill({ status: 503, json: { detail: 'try again' } });
    await gate;
    return route.fulfill({ json: params.has('cursor') ? list([next]) : { ...list([conversation]), next_cursor: 'second-page' } });
  });
  await page.goto(base + '/#/share?text=Keep%20this%20note');
  const editor = page.locator('.share-target-body textarea');
  const dest = page.getByLabel('目标会话');
  const alert = page.locator('.share-target-body [role=alert]');
  await alert.waitFor();
  assert.equal(await editor.inputValue(), 'Keep this note');
  failList = false;
  await alert.getByRole('button', { name: '重试' }).click();
  assert.equal(await dest.inputValue(), '');
  releaseList();
  const more = page.locator('.share-target-body').getByRole('button', { name: '加载更多' });
  await more.waitFor();
  assert.equal(await dest.inputValue(), '');
  assert.ok(await page.locator('.share-target-body button[type=submit]').isDisabled());
  await more.click();
  await dest.locator('option[value="conv_second"]').waitFor({ state: 'attached' });
  await dest.selectOption(next.id);
  await page.locator('.sidebar input[type=search]').fill('Quarterly');
  await page.waitForFunction(() => document.querySelectorAll('.sidebar .conv-item').length === 1);
  assert.equal(await dest.inputValue(), next.id);
  const sent = page.waitForRequest(req => req.method() === 'POST' && req.url().endsWith('/messages'));
  await page.route('**/api/conversations/*/messages', route => route.fulfill({ json: { ...message, conversation_id: next.id } }));
  await page.locator('.share-target-body button[type=submit]').click();
  const request = await sent;
  assert.ok(request.url().endsWith('/' + next.id + '/messages'));
  assert.equal(request.postDataJSON().text, 'Keep this note');
}

for (const engine of [webkit, chromium]) {
  const browser = await engine.launch();
  try {
    for (const change of [false, true]) {
      const page = await browser.newPage({ ...devices['iPhone 17 Pro'], locale: 'zh-CN', serviceWorkers: 'block' });
      try {
        await share(page, change);
        console.log('PASS', engine.name(), change ? 'change destination after partial upload' : 'retry same share');
      } finally {
        await page.close();
      }
    }
    const page = await browser.newPage({ ...devices['iPhone 17 Pro'], locale: 'zh-CN', serviceWorkers: 'block' });
    try {
      await shareWithoutActiveWorker(page);
      console.log('PASS', engine.name(), 'URL and manual shares after failed registration');
    } finally {
      await page.close();
    }
    const tablet = await browser.newPage({ viewport: { width: 1024, height: 768 }, locale: 'zh-CN', serviceWorkers: 'block' });
    try {
      await chooseDestination(tablet);
      console.log('PASS', engine.name(), 'destination retry, pagination and independent sidebar filter');
    } finally {
      await tablet.close();
    }
  } finally {
    await browser.close();
  }
}

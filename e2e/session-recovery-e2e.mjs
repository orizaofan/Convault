// A gateway error or stale session probe must preserve the current account and its drafts.
import assert from 'node:assert/strict';
import { chromium, devices, webkit } from 'playwright';
import { conversation, list, message, mockApi, prefix } from './conversation-fixture.mjs';

const base = process.env.BASE_URL ?? 'http://127.0.0.1:5173';
const chat = base + '/#/c/' + conversation.id;
const first = { ...message, id: 'first', text: 'First source', attachments: [] };
const second = { ...first, seq: 2, id: 'second', text: 'Second source' };
const editor = page => page.getByLabel('消息内容');
// The error can paint one render before the restored text, so wait for the text instead of sampling it.
const draftIs = async (page, text) => {
  const deadline = Date.now() + 3000;
  while (await editor(page).inputValue() !== text && Date.now() < deadline) await page.waitForTimeout(20);
  assert.equal(await editor(page).inputValue(), text);
};
const draftKey = 'convault.draft.u1.message:' + conversation.id;

async function openChat(page) {
  await mockApi(page);
  await page.route('**' + prefix + '/messages?limit=*', route => route.fulfill({ json: list([first, second]) }));
  await page.goto(chat);
  await page.locator('#msg-2').waitFor();
}

async function proxy401(page) {
  await openChat(page);
  await editor(page).fill('my unsent note');
  const other = await page.context().newPage();
  try {
    await openChat(other);
    let expired = false;
    await page.route('**' + prefix + '/messages', route => {
      if (route.request().method() !== 'POST') return route.fallback();
      return route.fulfill(expired
        ? { status: 401, json: { detail: 'Authentication required' } }
        : { status: 401, contentType: 'text/html', body: '<p>Sign in to the proxy</p>' });
    });
    await page.locator('.composer .send').click();
    await page.getByText(/发送失败/).waitFor();
    await draftIs(page, 'my unsent note');
    assert.equal(await other.evaluate(() => localStorage.getItem('convault.auth-sync')), null);
    const previous = await other.evaluate(key => JSON.parse(localStorage.getItem(key)).v, draftKey);
    assert.equal(previous, 'my unsent note');
    expired = true;
    const validSession = page.waitForResponse(r => r.url().endsWith('/api/auth/me') && r.ok());
    await page.locator('.composer .send').click();
    await validSession;
    await draftIs(page, 'my unsent note');
    await page.route('**/api/auth/me', r => r.fulfill({ status: 401, json: { detail: 'Authentication required' } }));
    await page.locator('.composer .send').click();
    await page.locator('.login-card').waitFor();
    await other.locator('.login-card').waitFor();
    assert.equal(await other.evaluate(key => localStorage.getItem(key), draftKey), null);
  } finally { await other.close(); }
}

async function renewedSession(page) {
  await openChat(page);
  // Each failed event stream also checks the account. Keep it connecting, so only the probes under test count.
  await page.route('**/api/events', () => {});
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
    await page.getByRole('button', {name:/^账户：/}).click();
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
    for (const check of [proxy401, renewedSession, proxyChunk401, logout]) {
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

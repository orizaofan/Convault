// Real isolated local application. Drop replies only AFTER the backend has accepted the write.
// BASE_URL=http://127.0.0.1:5173 ADMIN_PASSWORD=... node e2e/delivery-recovery-e2e.mjs
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';

const base = process.env.BASE_URL;
assert(base && process.env.ADMIN_PASSWORD && ['localhost', '127.0.0.1', '[::1]'].includes(new URL(base).hostname));
const button = (p, name) => p.getByRole('button', { name, exact: true });
for (const [engine, width] of [[chromium, 1280], [webkit, 402]]) {
  const browser = await engine.launch();
  const page = await browser.newPage({ viewport: { width, height: 874 }, isMobile: width < 500,
    hasTouch: width < 500, locale: 'zh-CN', serviceWorkers: 'block' });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.setDefaultTimeout(12000);
  let path, headers;
  try {
    await page.goto(base);
    await page.locator('input[autocomplete="username"]').fill(process.env.ADMIN_USERNAME ?? 'admin');
    await page.getByLabel('密码').fill(process.env.ADMIN_PASSWORD);
    await button(page, '登录').click();
    await page.locator('.sidebar').waitFor();
    headers = { 'X-CSRF-Token': (await page.context().cookies(base)).find(c => c.name.endsWith('cv_csrf')).value };
    const created = await page.request.post(base + '/api/conversations', { data: { title: '试点数据复核' }, headers });
    assert.ok(created.ok());
    const { id } = await created.json();
    path = base + '/api/conversations/' + id;
    const chat = base + '/#/c/' + id;
    await page.goto(chat);
    const input = page.locator('.composer-box textarea');
    const status = page.locator('.composer-note');
    const first = '这周的试点数据已经核对完了。';
    const next = '我再补一份明细。';
    await input.fill(first);
    await page.context().setOffline(true);
    await status.filter({ hasText: '离线 · 文字已暂存到本机' }).waitFor();
    await page.context().setOffline(false);
    await status.filter({ hasText: '离线' }).waitFor({ state: 'detached' });

    const completions = [];
    await page.route('**/upload-sessions/*/complete', async route => {
      const saved = await route.fetch();
      assert.ok(saved.ok());
      completions.push([route.request().url(), (await saved.json()).attachment.id]);
      if (completions.length === 1) return route.abort('failed');
      return route.fulfill({ response: saved });
    });
    await page.locator('.composer input[type=file]').setInputFiles({
      name: '试点核对.txt', mimeType: 'text/plain', buffer: Buffer.from('复核样本 23 条'),
    });
    await page.locator('.pending.done').waitFor();
    assert.equal(completions.length, 2);
    assert.deepEqual(completions[0], completions[1]);

    // Keep the first delivery out of live catch-up until the client reloads. On WebKit,
    // also delay the refreshed history so the user can explicitly retry the same write.
    let hideHistory = true;
    await page.route(url => url.pathname === '/api/conversations/' + id + '/messages' && !!url.search, route => {
      if (!hideHistory) return route.fallback();
      return route.fulfill({ json: { items: [], has_more: false } });
    });
    const attempts = [], ids = [];
    let release;
    const hold = new Promise(resolve => { release = resolve; });
    await page.route(url => url.href === path + '/messages', async route => {
      if (route.request().method() !== 'POST') return route.fallback();
      attempts.push(route.request().postDataJSON());
      const saved = await route.fetch();
      assert.ok(saved.ok());
      ids.push((await saved.json()).id);
      if (attempts.length > 1) {
        await page.locator('.pending-send').getByText(first, { exact: true }).waitFor();
        return route.fulfill({ response: saved });
      }
      await hold;
      if (width === 402) return route.fulfill({ status: 200, contentType: 'application/json', body: '' });
      return route.abort('failed');
    });
    await button(page, '发送').click();
    await status.filter({ hasText: '等待回执' }).waitFor();
    if (width === 402) await input.fill(next);
    release();
    const retry = button(page, '重试原消息');
    await retry.waitFor();
    if (width === 1280) hideHistory = false;
    await page.reload();
    await page.locator('.conv-header h2', { hasText: '试点数据复核' }).waitFor();
    if (width === 402) {
      await retry.waitFor();
      await page.locator('.pending-meta').filter({ hasText: '原消息待确认' }).waitFor();
      assert.equal(await input.inputValue(), next);
      if (process.env.SHOTS_DIR) await page.screenshot({ path: process.env.SHOTS_DIR + '/recovery-' + width + '.png' });
      hideHistory = false;
      await retry.click();
    }
    await retry.waitFor({ state: 'detached' });
    await page.locator('.send[aria-busy=false]').waitFor();
    if (width === 1280) await status.filter({ hasText: '已保存' }).waitFor();
    await page.locator('.pending.done').waitFor({ state: 'detached' });
    if (process.env.SHOTS_DIR) await page.screenshot({ path: process.env.SHOTS_DIR + '/saved-' + width + '.png' });
    assert.equal(await input.inputValue(), width === 402 ? next : '');
    assert.equal(attempts.length, width === 402 ? 2 : 1);
    if (width === 402) {
      assert.deepEqual(attempts[0], attempts[1]);
      assert.equal(ids[0], ids[1]);
    }
    assert.ok(attempts[0].client_message_id);
    assert.deepEqual(attempts[0].attachment_ids, [completions[0][1]]);
    const rows = (await (await page.request.get(path + '/messages?limit=10')).json()).items;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].text, first);
    assert.deepEqual(rows[0].attachments.map(a => a.id), [completions[0][1]]);
    assert.deepEqual(errors, []);
    console.log('PASS', engine.name(), width, 'single stored message and attachment after lost receipts, reload and retry');

    if (width === 1280) {
      // Drop the first commit acknowledgement and leave the connection alive. The client
      // must send the same op ID after its watchdog reconnects even with presence frames.
      const sent = [], receipts = [], snapshots = [];
      await page.routeWebSocket(/\/board\/live(?:\?|$)/, ws => {
        const server = ws.connectToServer();
        ws.onMessage(data => {
          const frame = JSON.parse(data);
          if (frame.type === 'commit') sent.push(frame.ops.map(op => op.id));
          server.send(data);
        });
        server.onMessage(data => {
          const frame = JSON.parse(data);
          if (frame.type === 'ready') snapshots.push(frame.changes);
          if (frame.type === 'ack') {
            receipts.push(frame.receipts);
            if (receipts.length === 1) return;
          }
          ws.send(data);
        });
      });
      // Install the WebSocket route on a new document before opening the board.
      await page.reload();
      await input.waitFor();
      await page.goto(chat + '/boards');
      const saved = page.locator('.drawing-status').filter({ hasText: '已保存' });
      await saved.waitFor();
      if (await button(page, '稍后阅读').count()) await button(page, '稍后阅读').click();
      const box = await page.locator('.drawing-stage canvas').last().boundingBox();
      await page.locator('label:has([data-testid="toolbar-rectangle"])').first().click();
      await page.mouse.move(box.x + 225, box.y + 200);
      await page.mouse.down();
      await page.mouse.move(box.x + 400, box.y + 306, { steps: 10 });
      await page.mouse.up();
      await page.locator('.drawing-status').filter({ hasText: '正在保存' }).waitFor();
      await saved.waitFor({ timeout: 40000 });
      assert.equal(sent.length, 2);
      assert.deepEqual(sent[0], sent[1]);
      assert.deepEqual(receipts[0], receipts[1]);
      await page.reload();
      await saved.waitFor();
      assert.deepEqual(snapshots.at(-1).filter(row => row.value).map(row => row.value.type), ['rectangle']);
      console.log('PASS lost live-board acknowledgement, replayed the same operation and stored one rectangle');
    }
  } finally {
    if (path) {
      await page.goto('about:blank');
      await page.request.delete(path, { headers });
    }
    await browser.close();
  }
}

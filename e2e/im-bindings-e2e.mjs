import assert from 'node:assert/strict';
import { webkit, chromium, devices } from 'playwright';
import { mockApi, list, conversation } from './conversation-fixture.mjs';

const base = process.env.BASE_URL ?? 'http://127.0.0.1:5270';
for (const engine of [webkit, chromium]) {
  const browser = await engine.launch();
  try {
    for (const fail of [false, true]) {
      const page = await browser.newPage({ ...devices['iPhone 17 Pro'], locale: 'zh-CN', serviceWorkers: 'block' });
      page.setDefaultTimeout(6000);
      await mockApi(page, {
        '/api/im/adapters': { items: [{ provider: 'telegram', label: 'Telegram', implementation_status: 'working', capabilities: {} }] },
        '/api/im/connections': list(['A', 'B'].map(id => ({ id, provider: 'telegram', display_name: 'Bot ' + id, secret_env: {}, enabled: true }))),
        '/api/im/events': list([]),
        '/api/im/connections/B/bindings': list([{ id: 'bind_B', external_chat_id: 'CHAT_B', conversation_id: conversation.id }]),
      });
      let release;
      const gate = new Promise(resolve => { release = resolve; });
      await page.route('**/api/im/connections/A/bindings', async route => {
        await gate;
        await route.fulfill(fail
          ? { status: 503, json: { detail: 'old connection error' } }
          : { json: list([{ id: 'bind_A', external_chat_id: 'CHAT_A', conversation_id: conversation.id }]) });
      });
      await page.goto(base + '/#/settings/im');
      await page.getByText('Bot B', { exact: true }).waitFor();
      const buttons = page.getByRole('button', { name: '聊天绑定', exact: true });
      await buttons.first().click();
      await page.getByText('「Bot A」的聊天绑定', { exact: true }).waitFor();
      await buttons.last().click();
      const panel = page.getByRole('region', { name: '聊天绑定' });
      await panel.getByText('CHAT_B', { exact: true }).waitFor();
      const finished = page.waitForResponse(response => response.url().endsWith('/A/bindings'));
      release();
      await (await finished).finished();
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.match(await panel.innerText(), /Bot B/);
      assert.equal(await panel.getByText('CHAT_B', { exact: true }).count(), 1);
      assert.equal(await panel.getByText('CHAT_A', { exact: true }).count(), 0);
      assert.equal(await page.getByText('old connection error', { exact: true }).count(), 0);
      await panel.getByRole('button', { name: '收起', exact: true }).click();
      assert.equal(await panel.count(), 0);
      console.log('PASS', engine.name(), fail ? 'stale error ignored' : 'stale bindings ignored');
      await page.close();
    }
  } finally {
    await browser.close();
  }
}

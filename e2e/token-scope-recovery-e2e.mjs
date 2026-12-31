// BASE_URL=http://127.0.0.1:5173 node e2e/token-scope-recovery-e2e.mjs
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { conversation, list, mockApi } from './conversation-fixture.mjs';

const base = process.env.BASE_URL ?? 'http://127.0.0.1:5173';
function hold() {
  let release;
  const promise = new Promise(resolve => { release = resolve; });
  return { promise, release };
}

for (const engine of [chromium, webkit]) {
  const browser = await engine.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, locale: 'zh-CN', serviceWorkers: 'block' });
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    const first = { ...conversation, title: '复核资料' };
    const other = { ...first, id: 'conv_b', title: '其他资料' };
    const privateConv = { ...first, id: 'conv_private', title: '私密资料', private: true };
    let token = { id: 'tok_scope', name: '复核助手', prefix: 'review', created_at: conversation.created_at,
      active: true, permissions: ['read', 'export'], all_but_private: false, conversations: [first] };
    await mockApi(page);
    const delayedPage = hold();
    let recovered = false;
    await page.route(u => u.pathname === '/api/conversations' && u.searchParams.get('archived') === 'include', async route => {
      if (!new URL(route.request().url()).searchParams.has('cursor')) {
        return route.fulfill({ json: { items: [first], next_cursor: 'next-page' } });
      }
      if (!recovered) {
        await delayedPage.promise;
        return route.fulfill({ status: 503, json: { detail: '第二页暂不可用' } });
      }
      return route.fulfill({ json: list([other, privateConv]) });
    });
    let tokenResponse;
    await page.route('**/api/tokens', async r => r.fulfill(tokenResponse ? await tokenResponse : { json: list([token]) }));
    const writes = [];
    await page.route('**/api/tokens/' + token.id + '/*', route => {
      assert.equal(route.request().method(), 'PUT');
      const endpoint = new URL(route.request().url()).pathname.split('/').pop();
      const patch = route.request().postDataJSON();
      writes.push(endpoint);
      if (endpoint === 'scope-mode') token = { ...token, all_but_private: patch.all_but_private };
      else if (endpoint === 'conversations') {
        assert.deepEqual(patch.base_conversation_ids, [first.id, other.id]);
        assert.deepEqual(patch.conversation_ids, [other.id]);
        token = { ...token, conversations: [other, privateConv] };
      }
      else {
        assert.equal(endpoint, 'permissions');
        assert.deepEqual(patch.base_permissions, ['read', 'export']);
        token = { ...token, permissions: patch.permissions };
      }
      return route.fulfill({ json: token });
    });
    await page.goto(base + '/#/settings/tokens');
    const row = page.locator('[data-token-id="' + token.id + '"]');
    const modal = page.getByRole('alertdialog');
    await row.locator('.token-row').click();
    await row.getByRole('button', { name: '换形象', exact: true }).click();
    await row.getByText('ASTRA · 星蚀核', { exact: true }).click();
    await row.locator('.token-row svg.persona-astra').waitFor();
    await row.getByRole('button', { name: '恢复自动', exact: true }).click();
    assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('convault.appearance.u1')).agents), {});
    await row.getByRole('button', { name: '收起形象' }).click();
    assert.deepEqual(writes, []);
    await row.getByRole('button', { name: '改为全部会话' }).click();
    await modal.getByText(/私密的除外（包括以后新建的）/).waitFor();
    assert.doesNotMatch(await modal.innerText(), /目前 0 个/);
    await modal.getByRole('button', { name: '取消' }).click();
    await row.getByRole('button', { name: '编辑范围' }).click();
    const edit = row.locator('.scope-edit');
    await edit.getByRole('status').waitFor();
    delayedPage.release();
    await edit.getByRole('alert').getByText(/第二页暂不可用/).waitFor();
    assert.equal(await edit.getByText('还没有会话').count(), 0);
    await edit.getByRole('button', { name: '取消' }).click();

    await page.locator('.settings-page-head').getByRole('button', { name: '创建令牌' }).click();
    const form = page.locator('.token-form');
    await form.getByRole('radio', { name: '只限选定的会话' }).check();
    await form.getByRole('alert').waitFor();
    recovered = true;
    await form.getByRole('button', { name: '重试' }).click();
    await form.getByRole('checkbox', { name: '其他资料' }).waitFor();
    await form.getByRole('button', { name: '取消', exact: true }).click();
    assert.deepEqual(writes, []);
    await row.getByRole('button', { name: '改为全部会话' }).click();
    await modal.getByText(/目前 2 个/).waitFor();
    const oldRead = hold();
    tokenResponse = oldRead.promise;
    // Another tab granted the second conversation after this tab read the token.
    token = { ...token, conversations: [first, other] };
    await modal.getByRole('button', { name: '改为全部会话' }).click();
    await modal.waitFor({ state: 'detached' });
    await row.getByRole('button', { name: '改为只限选定' }).click();
    await modal.getByText(/单独授权的 2 个会话/).waitFor();
    await modal.getByRole('button', { name: '取消' }).click();

    await row.getByRole('button', { name: '编辑权限' }).click();
    const permissions = row.locator('.perm-edit');
    await permissions.getByRole('button', { name: '记录员（Recorder）' }).click();
    await permissions.getByRole('button', { name: '保存权限' }).click();
    const currentRead = hold();
    tokenResponse = currentRead.promise;
    await modal.getByRole('button', { name: '确认修改权限' }).click();
    await modal.waitFor({ state: 'detached' });
    await row.locator('.perm-list').getByText('追加消息', { exact: true }).waitFor();
    currentRead.release({ status: 503, json: { detail: '列表刷新暂不可用' } });
    await page.getByRole('alert').getByText(/列表刷新暂不可用/).waitFor();
    const retired = page.waitForResponse(r => r.url().endsWith('/api/tokens') && r.status() === 200);
    oldRead.release({ json: list([]) });
    await (await retired).finished();
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await row.getByRole('button', { name: '编辑范围' }).click();
    assert.ok(await edit.getByRole('checkbox', { name: '其他资料' }).isChecked());
    await edit.getByRole('checkbox', { name: '复核资料' }).uncheck();
    // The backend merges our removal with a concurrent grant to the private conversation.
    await edit.getByRole('button', { name: '保存范围' }).click();
    await edit.waitFor({ state: 'detached' });
    await row.getByRole('button', { name: '编辑范围' }).click();
    assert.ok(await edit.getByRole('checkbox', { name: '私密资料' }).isChecked());
    assert.equal(await edit.getByRole('checkbox', { name: '复核资料' }).isChecked(), false);
    await edit.getByRole('button', { name: '取消' }).click();
    assert.ok(await row.getByRole('button', { name: '改为只限选定' }).isVisible());
    assert.ok(await row.locator('.perm-list').getByText('追加消息', { exact: true }).isVisible());
    assert.deepEqual(writes, ['scope-mode', 'permissions', 'conversations']);
    assert.deepEqual(errors, []);
    console.log('PASS', engine.name(), 'scope list recovery; confirmed writes and overlapping reads');
  } finally {
    await browser.close();
  }
}

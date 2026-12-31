import { chromium, webkit } from 'playwright';
import assert from 'node:assert/strict';
import { mockApi } from './conversation-fixture.mjs';

const base = process.env.BASE_URL || 'http://localhost:56123';
for (const [engine, width] of [[chromium, 1280], [webkit, 390]]) {
  const browser = await engine.launch();
  try {
    const page = await browser.newPage({ viewport: { width, height: 900 }, locale: 'zh-CN', serviceWorkers: 'block' });
    page.setDefaultTimeout(15000);
    const errors = [];
    page.on('pageerror', e => errors.push(String(e)));
    const org = { id: 1, name: '研发组织', role: 'owner', members: [{ user_id: 1, username: 'owner', role: 'owner' }], agents: [], projects: [] };
    const perms = ['read', 'append_messages', 'upload_attachments', 'execute_work'];
    const space = { id: 7, name: '协作项目', description: '', status: 'active', role: 'owner', member_count: 1, max_members: 8,
      can_manage: true, members: org.members, invites: [], archived: false, conversation_count: 1 };
    const grants = { organization: null, can_manage: true, grants: [] };
    await mockApi(page, {
      '/api/organizations': { items: [org, {id:2,name:'另一组织',role:'owner'}] }, '/api/organizations/1': org,
      '/api/organizations/2': {...org,id:2,name:'另一组织',agents:[],invites:[]},
      '/api/organizations/available-agents': { items: [{ token_id: 'tok_existing', name: '已有 Codex', permissions: perms }] },
      '/api/spaces': { items: [space] }, '/api/spaces/7': space, '/api/spaces/7/agents': grants,
    });
    await page.route('**/api/organizations/1/agents', async route => {
      assert.equal(route.request().method(), 'POST');
      const body = route.request().postDataJSON();
      assert.equal(body.token_id, 'tok_existing');
      assert.equal(body.permissions, undefined);
      org.agents.push({ id: 5, name: '已有 Codex', owner_user_id: 1, mine: true, active: true, permissions: perms });
      await route.fulfill({ status: 201, json: { id: 5 } });
    });
    await page.route('**/api/organizations/1/invites', async route => {
      assert.equal(route.request().method(), 'POST');
      const secret = 'cvo_synthetic_qr_invite_secret_123456';
      const invite = {
        id: 'ogi_1',
        organization_id: 1,
        role: 'member',
        state: 'open',
        note: null,
        max_uses: 5,
        use_count: 0,
        uses_left: 5,
        created_at: '2026-12-05T10:00:00Z',
        expires_at: '2026-12-12T10:00:00Z',
        revoked_at: null,
      };
      org.invites = [invite];
      await route.fulfill({ status: 201, json: { invite, secret, url: base + '/#/org-join/' + secret } });
    });
    await page.goto(base + '/#/settings/organizations', { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.getByLabel('选择组织', { exact: true }).selectOption('1').catch(async e => { console.error(errors, (await page.locator('body').innerText()).slice(0,2000)); throw e; });
    await page.getByText('新建另一个组织', {exact:true}).click();
    const nameBox = await page.getByLabel('组织名称', { exact: true }).boundingBox();
    const createBox = await page.getByRole('button', { name: '创建组织', exact: true }).boundingBox();
    if (createBox.x >= nameBox.x + nameBox.width) {
      assert(Math.abs((createBox.y + createBox.height) - (nameBox.y + nameBox.height)) <= 1);
    }
    await page.getByLabel('选择我的已有智能体').selectOption('tok_existing');
    assert.equal(await page.getByLabel('执行任务', { exact: true }).count(), 0);
    assert.equal(await page.getByLabel('读取', { exact: true }).count(), 0);
    await page.getByRole('button', { name: '共享给组织', exact: true }).click();
    await page.getByRole('button', { name: '停止共享', exact: true }).waitFor();
    await Promise.all([
      page.waitForResponse(r => new URL(r.url()).pathname === '/api/organizations/1' && r.request().method() === 'GET'),
      page.getByRole('button', { name: '生成邀请二维码' }).click(),
    ]);
    await page.locator('[data-testid="qr-code-card"] .qr-svg-box > svg > path').waitFor();
    assert.equal(await page.locator('.copy-box').innerText(), base + '/#/org-join/cvo_synthetic_qr_invite_secret_123456');
    assert.equal(await page.locator('body').innerText().then(t => t.includes('cvt_')), false);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'mobile overflow');
    if (process.env.SHOTS_DIR) await page.screenshot({ path: process.env.SHOTS_DIR + '/organizations-' + engine.name() + '.png', fullPage: true });
    await page.getByLabel('选择组织', { exact: true }).selectOption('2');
    assert.equal(await page.getByTestId('qr-code-card').count(), 0, 'Never show an invite for another organization');
    let created = false;
    const legacy = {id:'tok_pre_role',name:'旧版只读',active:true,permissions:['read'],scopes:['read'],
      space_wide:false,legacy_space_scope:true,conversations:[{id:'conv_a',title:'A'}]};
    await page.route('**/api/tokens*', async route => {
      if (route.request().method() === 'POST') {
        const body = route.request().postDataJSON();
        assert.equal(body.name, '空间机器人');
        assert.equal(body.permissions, undefined);
        assert.equal(body.conversation_ids, undefined);
        created = true;
        await route.fulfill({ status: 201, json: { id: 'tok_new_shared', token: 'cvt_synthetic_test_only', name: body.name } });
      } else await route.fulfill({ json: { items: [legacy] } });
    });
    await page.goto(base + '/#/w/7/settings/tokens', { waitUntil: 'domcontentloaded' });
    const old = page.locator('[data-token-id="tok_pre_role"]');
    await old.getByText(/保留原范围/).waitFor({timeout:5000});
    assert.ok(!(await old.innerText()).includes('全部会话'));
    await page.getByRole('button', { name: '创建令牌', exact: true }).click();
    assert.equal(await page.getByRole('checkbox').count(), 0);
    assert.equal(await page.getByRole('radiogroup', { name: '会话范围' }).count(), 0);
    await page.getByText('当前空间的全部会话（包括以后新建的）', { exact: true }).waitFor();
    await page.getByPlaceholder('如 Codex 笔记本').fill('空间机器人');
    await page.getByRole('button', { name: '创建令牌', exact: true }).click();
    await page.getByRole('button', { name: '创建令牌', exact: true }).waitFor();
    const secret = page.getByText('cvt_synthetic_test_only', { exact: true });
    assert.equal(await secret.isVisible(), false);
    await page.getByText('手动查看密钥', { exact: true }).click();
    await secret.waitFor();
    assert.equal(created, true);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'mobile overflow');
    assert.deepEqual(errors, []);
    console.log(engine.name(), width, 'organization roster and native fixed-space tokens passed');
  } finally { await browser.close(); }
}

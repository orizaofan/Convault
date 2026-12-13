import { chromium, webkit } from 'playwright';
import assert from 'node:assert/strict';
import { mockApi } from './conversation-fixture.mjs';

const origin = new URL(process.env.BASE_URL || 'http://localhost:56123').origin;
const secret = 'cvp_' + 'a'.repeat(43);
const url = origin + '/#/space-join/' + secret;
const expires_at = '2030-01-05T08:00:00Z';
for (const [engine, width] of [[chromium, 1280], [webkit, 402], [webkit, 320]]) {
  // Production hosts the website at / and the app at /app/. Also test plain self-hosting.
  const base = width === 320 ? origin : origin + '/app';
  const browser = await engine.launch();
  try {
    const page = await browser.newPage({ viewport: { width, height: 890 }, locale: 'zh-CN', serviceWorkers: 'block' });
    page.setDefaultTimeout(5000);
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'clipboard', { value: {
        writeText: async value => { window.lastCopiedLink = value; },
      } });
    });
    const errors = [];
    page.on('pageerror', e => errors.push(String(e)));
    const capture = async name => {
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      if (process.env.SCREENSHOTS) await page.screenshot({ path: process.env.SCREENSHOTS + '/' + name + width + '.png' });
    };
    const group = { id: 7, name: '研究协作组', kind: 'external_group', status: 'active', role: 'owner',
      member_count: 1, max_members: 8, can_manage: true, archived: false, invites: [],
      members: [{ user_id: 1, username: 'mobile-reader', role: 'owner' }] };
    const room = { ...group, id: 8, kind: 'external_room' };
    group.invites = [{ id: 'pending', role: 'external', state: 'used', pending_agent_count: 1,
      offered_agent_count: 1, use_count: 1, max_uses: 1, expires_at }];
    let revoked = false;
    const agent = { name: '研究助理', agent_id: 'a1', accepting_work: true, expires_at };
    const added = { ...agent, name: 'relayDemo', agent_id: 'a2' };
    let connected = 0, paused = false, removed = false;
    const me = { kind: 'user', user_id: 1, username: 'mobile-reader', role: 'user', onboarding_pending: false };
    let payload, redeemed, invited;
    let accepts = 0;
    const renewal = 'cvx_synthetic_renewal_key_123456';
    const spaces = { items: [group] };
    await mockApi(page, {
      '/api/auth/me': me,
      '/api/spaces': spaces, '/api/spaces/7': group, '/api/spaces/8': room,
      '/api/spaces/7/participants': { items: [{ ...agent, mine: true }], space_kind: group.kind },
      '/api/agents': { items: [] },
      ['/api/space-invites/' + secret]: { space_id: group.id, role: 'external', space_name: group.name, space_kind: group.kind, expires_at },
    });
    await page.route('**/api/spaces/7/invites/pending', route => {
      assert.equal(route.request().method(), 'DELETE');
      revoked = true;
      group.invites = [];
      return route.fulfill({ json: {} });
    });
    await page.route('**/api/spaces/7/invites', route => {
      payload = route.request().postDataJSON();
      return route.fulfill({ status: 201, json: { invite: { id: 'i1', role: payload.role, offered_agent_count: payload.offer_my_agents ? 1 : 0 }, secret, url } });
    });
    await page.route('**/api/space-invites/' + secret + '/accept', route => {
      accepts++;
      spaces.items = [room, { ...room, id: 9, role: 'viewer', room_owner: 'alice' },
        { ...room, id: 10, role: 'member', room_owner: 'bob' }];
      return route.fulfill({ json: { space: room, already_member: accepts > 1 } });
    });
    await page.route('**/api/spaces/8/external-agents', route =>
      route.fulfill({ json: { items: connected ? [] : [agent] } }));
    await page.route('**/api/spaces/8/participants', route =>
      route.fulfill({ json: { items: connected && !paused && !removed ? [agent] : [],
        unavailable: paused && !removed ? [{ name: agent.name, agent_id: agent.agent_id }] : [], space_kind: room.kind } }));
    await page.route('**/api/spaces/8/participants/a1', route => {
      assert.equal(route.request().method(), 'DELETE');
      removed = true;
      return route.fulfill({ json: { ok: true } });
    });
    await page.route('**/api/spaces/8/external-agents/a1', route => {
      connected++;
      return route.fulfill({ status: 201, json: { agent_id: 'a1' } });
    });

    if (width === 1280) {
      await page.goto(base + '/#/w/7/');
      await page.locator('.space-switcher-btn').first().click();
      await page.getByText('外部成员入组码').click();
      await page.waitForURL('**/#/w/7/settings/space/invite');
    } else {
      await page.goto(base + '/#/w/7/settings/space');
    }
    const role = page.getByLabel('邀请角色');
    await role.waitFor();
    assert.equal(await role.inputValue(), 'external');
    const dialog = page.getByRole('alertdialog');
    const undoInvite = page.locator('.space-invite-row').getByRole('button', { name: '撤销入组码' });
    await undoInvite.click();
    await dialog.getByText(/收回此码关联的待接入授权/).waitFor();
    await dialog.getByText('取消', { exact: true }).click();
    assert.equal(revoked, false);
    await undoInvite.click();
    await dialog.getByRole('button', { name: '撤销入组码' }).click();
    await undoInvite.waitFor({ state: 'detached' });
    assert.equal(revoked, true);
    const adminBot = page.locator('.space-bot').first();
    await adminBot.getByText('调整时限').click();
    await adminBot.getByText('仅本组到期').click();
    await dialog.getByText(/独立工作区仍按各自期限使用/).waitFor();
    await dialog.getByText('取消', { exact: true }).click();
    await adminBot.getByText('调整时限').click();
    await adminBot.getByText('管理智能体', { exact: true }).click();
    await adminBot.getByText('终止本组共享', { exact: true }).click();
    await dialog.getByText(/所有独立工作区都会立即停用/).waitFor();
    await dialog.getByText('取消', { exact: true }).click();
    await adminBot.getByText('管理智能体', { exact: true }).click();
    await role.selectOption('viewer');
    await page.getByRole('button', { name: '补邀已有成员' }).click();
    assert.equal(await role.inputValue(), 'external');
    assert.equal(payload, undefined);
    const issued = [];
    await page.route('**/api/agents/a1/extension-keys*', route => {
      if (route.request().method() === 'GET') {
        const cursor = new URL(route.request().url()).searchParams.get('cursor');
        if (cursor) {
          assert.equal(cursor, '1:k1');
          return route.fulfill({ json: { items: [{ ...issued[0], id: 'k2', note: 'earlier credit' }] } });
        }
        return route.fulfill({ json: { items: issued, next_cursor: issued.length ? '1:k1' : null } });
      }
      const key = { ...route.request().postDataJSON(), id: 'k1', state: 'open', key_prefix: 'test',
        redemptions: [], use_count: 0, active_redemption_count: 0 };
      issued.push(key);
      return route.fulfill({ status: 201, json: { key, secret: renewal } });
    });
    const issue = page.getByRole('button', { name: '发放与管理 Key' });
    await issue.click();
    const scope = page.locator('.key-panel').getByLabel('适用范围');
    await scope.waitFor();
    assert.equal(await scope.inputValue(), '7');
    await scope.selectOption({ label: '通用（含独立工作区）' });
    await page.getByRole('button', { name: '生成并复制 Key' }).click();
    await page.getByText(renewal, { exact: true }).waitFor();
    assert.equal(issued.length, 1);
    assert.equal(issued[0].space_id, null);
    const keyPanel = page.locator('.key-panel');
    await keyPanel.getByRole('button', { name: '下一页' }).click();
    await keyPanel.getByText(/earlier credit/).waitFor();
    await keyPanel.getByRole('button', { name: '上一页' }).click();
    await keyPanel.getByText(/earlier credit/).waitFor({ state: 'detached' });
    await issue.click();
    await page.getByText('仅生成工作区入组码', { exact: true }).click();
    await page.getByText('仅工作区，不含智能体', { exact: true }).waitFor();
    assert.equal(payload.offer_my_agents, false);
    assert.equal(payload.require_agents, false);
    await page.getByText('生成含智能体的入组码', { exact: true }).click();
    await page.getByText('含 1 个可选智能体', { exact: true }).waitFor();
    assert.equal(payload.require_agents, true);
    await page.locator('[data-testid="qr-code-card"] svg path').first().waitFor();
    const qr = page.locator('.qr-svg-box svg').first();
    assert.ok(await qr.evaluate(svg => svg.width.baseVal.value % svg.viewBox.baseVal.width === 0));
    assert.equal(payload.role, 'external');
    assert.equal(payload.offer_my_agents, true);
    assert.equal(await page.locator('.space-invite-copy-row code').innerText(), secret);
    await page.locator('.space-invite-banner').scrollIntoViewIfNeeded();
    await page.locator('.notice-toast').first().waitFor({ state: 'hidden', timeout: 7000 });
    await capture('invite');
    if (process.env.SCREENSHOTS) await page.locator('.qr-svg-box').first().screenshot({ path: process.env.SCREENSHOTS + '/qr' + width + '.png' });
    await page.locator('[data-testid="qr-code-card"]').first().getByText('复制链接', {exact:true}).click();
    const copied = await page.evaluate(() => window.lastCopiedLink);
    assert.equal(copied, base + '/#/space-join/' + secret);
    if (width === 1280) {
      await page.goto(base + '/#/w/7/');
      await page.locator('.space-switcher-btn').first().click();
      await page.getByText('扫码或输入入组 Key').click();
      await page.getByLabel('邀请链接或口令').fill(secret);
      await page.getByText('立即前往').click();
    } else {
      await page.goto(copied);
    }
    await page.getByText('你已是该协作组的内部成员').waitFor();
    assert.equal(await page.getByText('进入独立工作区').count(), 0);
    assert.equal(accepts, 0);
    await capture('owner');
    if (width !== 320) {
      await page.getByRole('link', { name: '进入已有协作组' }).click();
      await page.waitForURL('**/#/w/7/');
      await page.goto('about:blank');
    }
    spaces.items = [];
    me.user_id = 2;
    me.username = 'guest-reader';
    if (width === 320) {
      let signedIn = false;
      await page.route('**/api/auth/me', route => route.fulfill(signedIn ? { json: me } : { status: 401, json: {} }));
      await page.route('**/api/auth/providers', route => route.fulfill({ json: { google: false } }));
      await page.route('**/api/auth/login', route => {
        signedIn = true;
        return route.fulfill({ json: { ...me, onboarding_pending: true } });
      });
      await page.route('**/api/auth/logout', route => route.fulfill({ json: { ok: true } }));
      await page.getByRole('button', { name: '退出并用其他账号加入' }).click();
      await page.locator('.space-join-banner').waitFor();
      assert.equal(page.url(), copied);
      // Returning to the login screen must also support pasting just the raw Key.
      await page.goto('about:blank');
      await page.goto(base + '/');
      await page.getByText('扫码或输入入组 Key', { exact: true }).click();
      await page.getByLabel('邀请链接或口令').fill(secret);
      await page.getByText('立即前往').click();
      await page.locator('.space-join-banner').waitFor();
      await page.locator('input[autocomplete=username]').fill(me.username);
      await page.locator('input[autocomplete=current-password]').fill('demo-only');
      await page.locator('.login-card button.primary').click();
    } else if (width === 402) {
      // React StrictMode can mount the preview twice. Simulate an outage until
      // the user sees the retry action, including any concurrent preview reads.
      let offline = true;
      await page.route('**/api/space-invites/' + secret, route => offline ? route.abort('failed') : route.fallback());
      await page.goto('about:blank');
      await page.goto(copied + '?conv=not_shared');
      await page.getByText('暂时无法验证邀请', { exact: true }).waitFor();
      offline = false;
      await page.getByRole('button', { name: '重试', exact: true }).click();
    } else {
      await page.goto(copied);
    }
    await page.getByText(/确认领取会占用此码的一个名额/).waitFor();
    await page.getByText('进入独立工作区').waitFor();
    await capture('join');
    assert.equal(accepts, 0);
    await page.getByText('进入独立工作区').click();
    await page.waitForURL('**/#/w/8/settings/space');
    assert.equal(accepts, 1);
    const connect = page.getByRole('button', { name: '接入智能体', exact: true });
    await connect.waitFor();
    // A first-time guest can use this room without completing personal MCP onboarding.
    me.onboarding_pending = true;
    await page.reload();
    await connect.waitFor();
    assert.equal(await page.getByText('稍后阅读').count(), 0);
    assert.equal(await role.inputValue(), 'viewer');
    assert.equal(await role.locator('option').count(), 2);
    assert.equal(await page.locator('.space-add-member').count(), 0);
    await capture('room');
    assert.equal(await page.locator('.external-workspace a').first().getAttribute('href'), '#/w/8/new');
    assert.equal(await page.locator('.external-workspace a').last().getAttribute('href'), '#/w/8/library');
    assert.equal(await page.locator('.settings-tabs a').count(), 2);
    await connect.click();
    await page.getByText('取消', { exact: true }).last().click();
    assert.equal(connected, 0);
    await connect.click();
    await page.getByText('允许接入', { exact: true }).click();
    await page.locator('.space-bot').getByText('可接新任务').waitFor();
    assert.equal(connected, 1);
    assert.deepEqual(errors, []);
    await capture('connected');
    await page.route('**/api/spaces/8/extension-keys/redeem', route => {
      redeemed = route.request().postDataJSON();
      agent.expires_at = '2030-01-08T08:00:00Z';
      return route.fulfill({ json: { agent_name: agent.name, duration_unit: 'day', duration_value: 3,
        expires_at: agent.expires_at, was_expired: false } });
    });
    await page.getByText('用 Key 续期', { exact: true }).click();
    await page.locator('.space-bot form input').fill(renewal);
    await page.getByText('确认兑换', { exact: true }).click();
    await page.locator('.space-bot').getByText(/2030-01-08/).waitFor();
    assert.match(redeemed.request_id, /^[A-Za-z0-9_-]{8,80}$/);
    const firstRequest = redeemed.request_id;
    assert.deepEqual(redeemed, { key: renewal, agent_id: 'a1', request_id: firstRequest });
    await page.route('**/api/spaces/8/invites', route => {
      invited = route.request().postDataJSON();
      return route.fulfill({ status: 201, json: {
        invite: { id: 'i2', role: invited.role }, secret: secret + '_private', url: url + '_private',
      } });
    });
    await page.getByText('成员与邀请', { exact: true }).click();
    await page.locator('.space-invite-form button').click();
    await page.locator('.space-invite-banner').waitFor();
    assert.equal(invited.role, 'viewer');
    assert.equal(invited.max_uses, 1);
    assert.equal(invited.offer_my_agents, false);
    paused = true;
    await page.locator('.space-bots').getByText('刷新', { exact: true }).click();
    await page.getByText(/暂不可用，授权仍保留/).waitFor();
    assert.equal(await page.getByText('用 Key 续期', { exact: true }).count(), 0);
    const remove = page.locator('.space-bot').getByRole('button', { name: '移除', exact: true });
    await remove.click();
    await page.getByRole('alertdialog').getByText(/原有效期继续计算/).waitFor();
    await page.getByRole('alertdialog').getByText('取消', { exact: true }).click();
    assert.equal(removed, false);
    await remove.click();
    await page.getByRole('alertdialog').getByText('移除', { exact: true }).click();
    await page.getByText('暂无可接入的智能体', { exact: true }).waitFor();
    await page.locator('.space-bots').getByText('扫码或输入入组 Key', { exact: true }).click();
    await page.getByLabel('邀请链接或口令').fill(secret);
    await page.getByText('立即前往').click();
    await page.getByText('进入独立工作区').waitFor();
    // A fresh offer must use the existing room and still require separate agent consent.
    await page.getByText('进入独立工作区').click();
    await page.waitForURL('**/#/w/8/settings/space');
    await page.getByText('暂无可接入的智能体', { exact: true }).waitFor();
    assert.equal(connected, 1);
    assert.ok(removed);
    if (width === 1280) {
      await page.goto(base + '/#/w/8/');
      await page.locator('.space-switcher-btn').first().click();
      const labels = page.locator('.room-menu-label strong');
      assert.deepEqual(await labels.allTextContents(), ['我的', '受邀 · 只读 · alice', '受邀 · 可编辑 · bob']);
    }
    assert.deepEqual(errors, []);
    await page.route('**/api/space-invites/' + secret, route => route.fulfill({ status: 410, json: { detail: 'unavailable' } }));
    await page.goto(copied);
    await page.getByText(/邀请已失效或名额已用完/).waitFor();
    const shortcuts = page.getByRole('link', { name: /我的工作区 ·/ });
    assert.equal(await shortcuts.count(), 1);
    assert.equal(await shortcuts.getAttribute('href'), '#/w/8/settings/space');
    await capture('expired');
    await shortcuts.click();
    await page.waitForURL('**/#/w/8/settings/space');
    assert.equal(accepts, 2);
    assert.deepEqual(errors, []);
    // Regression: a member already has dot. Only a second invitation can add relayDemo.
    agent.name = 'dot';
    paused = removed = false;
    const second = 'cvp_' + 'b'.repeat(43);
    let acceptedSecond = 0, activatedSecond = 0;
    await page.route('**/api/space-invites/' + second, route => route.fulfill({ json: {
      space_id: group.id, role: 'external', space_name: group.name, space_kind: group.kind, expires_at,
    } }));
    await page.route('**/api/space-invites/' + second + '/accept', route => {
      acceptedSecond++;
      return route.fulfill({ json: { space: room, already_member: true } });
    });
    await page.route('**/api/spaces/8/external-agents', route => route.fulfill({ json: {
      items: acceptedSecond && !activatedSecond ? [added] : [],
    } }));
    await page.route('**/api/spaces/8/external-agents/a2', route => {
      activatedSecond++;
      return route.fulfill({ status: 201, json: { agent_id: added.agent_id } });
    });
    await page.route('**/api/spaces/8/participants', route => route.fulfill({ json: {
      items: activatedSecond ? [agent, added] : [agent], space_kind: room.kind,
    } }));
    await page.goto(base + '/#/w/8/');
    const shortcut = page.getByRole('button', { name: '智能体接入与续期', exact: true });
    await shortcut.waitFor();
    await capture('shortcut');
    await shortcut.click();
    await page.waitForURL('**/#/w/8/settings/space');
    const bots = page.locator('.space-bots');
    const dot = bots.locator('.space-bot').filter({ hasText: 'dot' });
    const relayDemo = bots.locator('.space-bot').filter({ hasText: 'relayDemo' });
    await dot.getByText('用 Key 续期').waitFor();
    assert.equal(await relayDemo.count(), 0);
    await bots.getByText('扫码或输入入组 Key', { exact: true }).click();
    await page.getByLabel('邀请链接或口令').fill(second);
    await page.getByText('立即前往').click();
    await page.getByText('进入独立工作区').waitFor();
    assert.equal(acceptedSecond, 0);
    await page.getByText('进入独立工作区').click();
    await page.waitForURL('**/#/w/8/settings/space');
    await relayDemo.getByText('接入智能体').waitFor();
    assert.equal(acceptedSecond, 1);
    assert.equal(activatedSecond, 0);
    assert.equal(await relayDemo.getByText('用 Key 续期').count(), 0);
    await dot.getByText('用 Key 续期').waitFor();
    await page.locator('.notice-toast').first().waitFor({ state: 'hidden', timeout: 7000 });
    await capture('supplement');
    await relayDemo.getByText('接入智能体').click();
    await page.getByRole('alertdialog').getByText('取消', { exact: true }).click();
    assert.equal(activatedSecond, 0);
    await relayDemo.getByText('接入智能体').click();
    await page.getByRole('alertdialog').getByText('允许接入', { exact: true }).click();
    await relayDemo.getByText('用 Key 续期').click();
    assert.equal(activatedSecond, 1);
    const relayDemoKey = 'cvx_synthetic_relayDemo_renewal_123456';
    await page.route('**/api/spaces/8/extension-keys/redeem', route => {
      redeemed = route.request().postDataJSON();
      added.expires_at = '2030-01-11T08:00:00Z';
      return route.fulfill({ json: { agent_name: added.name, duration_unit: 'day', duration_value: 6,
        expires_at: added.expires_at, was_expired: false } });
    });
    await relayDemo.locator('form input').fill(relayDemoKey);
    let lostRequest;
    await page.route('**/api/spaces/8/extension-keys/redeem', route => {
      lostRequest = route.request().postDataJSON().request_id;
      return route.abort('failed');
    }, { times: 1 });
    await relayDemo.getByRole('button', { name: '确认兑换', exact: true }).click();
    await relayDemo.getByText(/暂时无法确认兑换结果/).waitFor();
    await relayDemo.getByRole('button', { name: '确认兑换', exact: true }).click();
    await relayDemo.locator('form').waitFor({ state: 'detached' });
    assert.equal(redeemed.request_id, lostRequest);
    assert.ok(redeemed.request_id && redeemed.request_id !== firstRequest);
    assert.deepEqual(redeemed, { key: relayDemoKey, agent_id: 'a2', request_id: redeemed.request_id });
    await relayDemo.getByText(/2030-01-11/).waitFor();
    await dot.getByText(/2030-01-08/).waitFor();
    await dot.getByText('用 Key 续期').waitFor();
    assert.deepEqual(errors, []);
    // The old source is unavailable while its replacement awaits re-consent.
    // It must render once, without a misleading trial or a second removal action.
    let reconnected = false;
    const expiredAgent = { ...added, expired: true, expires_at: '2020-01-01T08:00:00Z', accepting_work: false };
    await page.route('**/api/spaces/8/participants', route => route.fulfill({ json: {
      items: reconnected ? [expiredAgent] : [],
      unavailable: reconnected ? [] : [{ name: added.name, agent_id: added.agent_id }],
      space_kind: room.kind,
    } }));
    await page.route('**/api/spaces/8/external-agents', route => route.fulfill({ json: {
      items: [{ ...agent, reconnect: true }, ...(reconnected ? [] : [{ ...expiredAgent, reconnect: true }])],
    } }));
    await page.route('**/api/spaces/8/external-agents/a2', route => {
      reconnected = true;
      return route.fulfill({ status: 201, json: { agent_id: added.agent_id } });
    });
    await bots.getByText('刷新', { exact: true }).click();
    await relayDemo.getByText(/已到期，重新接入后/).waitFor();
    await dot.getByText(/原有效期不变.*2030-01-08/).waitFor();
    assert.equal(await relayDemo.count(), 1);
    assert.equal(await bots.getByText(/首次接入可用 7 天/).count(), 0);
    await page.locator('.notice-toast').first().waitFor({ state: 'hidden', timeout: 7000 });
    await capture('reconnect');
    const reconnect = relayDemo.getByRole('button', { name: '重新接入' });
    await reconnect.click();
    await page.getByRole('alertdialog').getByText(/已到期，重新接入后/).waitFor();
    await page.getByRole('alertdialog').getByText('取消', { exact: true }).click();
    assert.equal(reconnected, false);
    await reconnect.click();
    await page.getByRole('alertdialog').getByText('允许接入', { exact: true }).click();
    await relayDemo.getByText('共享已到期', { exact: true }).waitFor();
    await relayDemo.getByText('用 Key 续期').click();
    await relayDemo.locator('form input').waitFor();
    assert.deepEqual(errors, []);
    console.log(engine.name(), width, 'external invitation, explicit re-consent and renewal passed');
  } finally {
    await browser.close();
  }
}

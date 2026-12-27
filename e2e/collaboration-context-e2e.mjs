import { chromium, webkit } from 'playwright';
import assert from 'node:assert/strict';
import { conversation, conversationResponses, message, mockApi, prefix } from './conversation-fixture.mjs';
const base = process.env.BASE_URL || 'http://localhost:56123';
for (const [engine, width] of [[chromium, 1280], [webkit, 390]]) {
  const browser = await engine.launch();
  try {
    const page = await browser.newPage({ viewport: { width, height: 900 }, locale: 'zh-CN', serviceWorkers: 'block' });
    const errors = [];
    page.on('pageerror', e => errors.push(String(e)));
    const target = { work_item_id: 'wi_target', title: '评审草稿', status: 'pending', conversation_id: conversation.id, created_at: message.created_at, updated_at: message.created_at };
    const source = { ...target, work_item_id: 'wi_source', title: '上游草稿', status: 'completed', latest_result_message_id: 'msg_source' };
    const ov = { work_item: target, instructions: [], questions: [], results: [], materials: [], next_actions: [], not_yet_incorporated_seqs: [], runs: [], current_run: null, latest_result: null, relationships: [] };
    // A real PCM header lets both engines expose playback and exercise automatic caching.
    const wav = Buffer.alloc(1644);
    wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
    wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(16000, 28);
    wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
    wav.write('data', 36); wav.writeUInt32LE(wav.length - 44, 40);
    const voiceAtt = {
      id: 'att_voice_1',
      conversation_id: conversation.id,
      message_id: 'msg_agent_res',
      status: 'bound',
      original_name: '项目评审录音1.wav',
      reported_mime: 'audio/wav',
      detected_mime: 'audio/wav',
      size_bytes: wav.length,
      sha256: 'b'.repeat(64),
      created_at: message.created_at,
      source_kind: 'agent',
      image_width: null,
      image_height: null,
      previewable_image: false,
      preview: 'audio',
    };
    const messages = [
      { ...message, id: 'msg_out_work', seq: 1, text: 'hello', attachments: [], source: { kind: 'web', author_user_id: 1, author_name: 'mobile-reader' }, work: { kind: 'instruction', work_item_id: 'wi_target' } },
      { ...message, id: 'msg_peer_work', seq: 2, text: '请你帮我分析下系统改造的近期状态', attachments: [], source: { kind: 'web', author_user_id: 2, author_name: 'collaborator', author_avatar_url: '/api/users/2/avatar?v=1' }, work: { kind: 'instruction', work_item_id: 'wi_target' } },
      { ...message, id: 'msg_agent_res', seq: 3, text: '你好！云端执行端已收到并处理这项共享空间任务。', attachments: [voiceAtt], source: { kind: 'agent', token_id: 'tok_peer', sender: { token_name: 'cloud-runner' } }, work: { kind: 'result', work_item_id: 'wi_target', round: 1 } },
    ];
    const conv = { ...conversation, last_seq: 3, message_count: 3 };
    const tinyPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==', 'base64');
    const topologyFixture = {
      conversation: { id: conv.id, title: conv.title },
      counts: {
        callable_machines: 3,
        executing_machines: 2,
        waiting_user_machines: 0,
        ready_machines: 1,
        standby_machines: 0,
        busy_elsewhere_machines: 0,
        paused_machines: 0,
        observer_agents: 1,
        ungranted_executors: 0,
        open_groups: 2,
        total_groups: 2,
        parallel_active_groups: 1,
      },
      machines: [
        { token_id: 'tok_runner', name: 'cloud-runner', role_kind: 'executor', has_access: true, assignable_by_you: true, state: 'executing', presence: 'polling', has_webhook: false, last_poll_at: message.created_at, host_label: 'runner-node', capabilities: ['python', 'network'], max_concurrent: 2, running_here: 1, running_elsewhere: 0, active_work_ids: ['wi_p1'] },
        { token_id: 'tok_mac', name: 'mac-studio', role_kind: 'executor', has_access: true, assignable_by_you: true, state: 'executing', presence: 'polling', has_webhook: false, last_poll_at: message.created_at, host_label: 'studio', capabilities: ['gpu', 'browser'], max_concurrent: 2, running_here: 1, running_elsewhere: 0, active_work_ids: ['wi_p2'] },
        { token_id: 'tok_idle', name: ' standby-box', role_kind: 'executor', has_access: true, assignable_by_you: true, state: 'ready', presence: 'polling', has_webhook: true, last_poll_at: message.created_at, host_label: null, capabilities: ['pdf'], max_concurrent: 1, running_here: 0, running_elsewhere: 0, active_work_ids: [] },
        { token_id: 'tok_peer', name: '协作伙伴', role_kind: 'observer', has_access: true, assignable_by_you: false, state: 'observer', presence: 'connected', has_webhook: false, last_poll_at: null, host_label: null, capabilities: [], max_concurrent: 0, running_here: 0, running_elsewhere: 0, active_work_ids: [] },
      ],
      task_groups: [
        {
          group_id: 'wi_p1',
          title: '系统架构近期状态交叉分析',
          is_parallel: true,
          open: true,
          dominant_status: 'in_progress',
          executing_machine_count: 2,
          active_machine_count: 2,
          total_branch_count: 2,
          completed_branch_count: 0,
          updated_at: message.created_at,
          branches: [
            { work_item_id: 'wi_p1', title: '系统架构近期状态交叉分析', status: 'in_progress', executor: { token_id: 'tok_runner', name: 'cloud-runner' }, attempt: 1, heartbeat_at: message.created_at, lease_expired: false, updated_at: message.created_at },
            { work_item_id: 'wi_p2', title: '系统架构近期状态交叉分析', status: 'in_progress', executor: { token_id: 'tok_mac', name: 'mac-studio' }, attempt: 1, heartbeat_at: message.created_at, lease_expired: false, updated_at: message.created_at },
          ],
          links: [],
        },
        {
          group_id: 'wi_target',
          title: '评审草稿',
          is_parallel: false,
          open: true,
          dominant_status: 'pending',
          executing_machine_count: 0,
          active_machine_count: 1,
          total_branch_count: 1,
          completed_branch_count: 0,
          updated_at: message.created_at,
          branches: [
            { work_item_id: 'wi_target', title: '评审草稿', status: 'pending', executor: { token_id: 'tok_idle', name: ' standby-box' }, attempt: null, heartbeat_at: null, lease_expired: false, updated_at: message.created_at },
          ],
          links: [
            { id: 'lnk_dep', kind: 'depends_on', source_group_id: 'wi_p1', source_work_item_id: 'wi_p1', title: '系统架构近期状态交叉分析', blocked: true, stale: false },
          ],
        },
      ],
    };
    await mockApi(page, { ...conversationResponses(conv, messages, []), '/api/conversations': { items: [conv], total: 1, next_cursor: null },
      [prefix + '/topology']: topologyFixture,
      [prefix + '/work-items']: { items: [target, source] }, [prefix + '/schedules']: { items: [] },
      '/api/work-items/wi_target': ov, '/api/work-items/wi_target/traces': { items: [] },
      [prefix + '/agent-access']: { tokens: [{ id: 'tok_peer', name: '协作伙伴' + 'W'.repeat(60), active: true, has_access: true, permissions: ['read'] }], claims: [] },
    });
    await page.route('**/api/users/2/avatar**', route => route.fulfill({ status: 200, contentType: 'image/png', body: tinyPng }));
    await page.route('**/api/attachments/att_voice_1/view**', route => route.fulfill({ status: 200, contentType: 'audio/wav', body: wav }));
    await page.route('**/api/attachments/att_voice_1/content**', route => route.fulfill({ status: 200, contentType: 'audio/wav', body: wav }));
    await page.route('**/api/work-items/wi_target/links**', async route => {
      if (route.request().method() === 'PUT') {
        assert.deepEqual(route.request().postDataJSON(), { source_work_item_id: 'wi_source', kind: 'review', source_result_id: 'msg_source' });
        ov.relationships = [{ id: 'link_1', kind: 'review', source_work_item_id: 'wi_source', title: source.title, source_result_id: 'msg_source', source_result_seq: 1, current_result_id: 'msg_source', source_status: 'completed', stale: false, blocked: false }];
      } else { assert.equal(route.request().method(), 'DELETE'); ov.relationships = []; }
      await route.fulfill({ json: { items: ov.relationships } });
    });
    await page.goto(base + '/#/c/' + conversation.id + '/w/wi_target');
    await page.getByText('依赖与评审依据', { exact: true }).click();
    await page.getByLabel('关联方式').selectOption('review');
    await page.getByLabel('同一会话的任务').selectOption('wi_source');
    await page.getByRole('button', { name: '添加关联', exact: true }).click();
    await page.getByText('领取条件已满足', { exact: true }).waitFor();
    assert.equal(ov.relationships[0].source_result_id, 'msg_source');
    await page.getByRole('button', { name: '移除关联' }).click();
    await page.getByRole('button', { name: '移除关联' }).waitFor({ state: 'detached' });
    await page.getByRole('button', { name: '关闭任务面板' }).click();
    await page.goto(base + '/#/c/' + conversation.id);
    let sent = false;
    await page.route('**/api/conversations/conv_mobile/messages', async route => {
      if (route.request().method() === 'GET') return route.fulfill({ json: { items: messages, has_more: false } });
      const body = route.request().postDataJSON();
      assert.deepEqual(body.mention_token_ids, ['tok_peer']);
      assert.equal(body.text, '请看这条讨论');
      sent = true;
      const saved = { ...message, id: 'msg_sent', seq: 4, text: body.text, attachments: [] };
      messages.push(saved);
      await route.fulfill({ status: 201, json: saved });
    });
    const memberMsg = page.locator('.msg.from-member').first();
    await memberMsg.waitFor();
    const [avatarBox, senderBox, memberTagBox] = await Promise.all([
      memberMsg.locator('.msg-avatar-slot').boundingBox(),
      memberMsg.locator('.msg-sender').boundingBox(),
      memberMsg.locator('.work-tag').boundingBox(),
    ]);
    assert.ok(avatarBox && senderBox && memberTagBox, 'member avatar, sender and work-tag rendered');
    assert.ok(avatarBox.x + avatarBox.width <= senderBox.x + 0.5, 'member avatar must not overlap sender name');
    assert.ok(avatarBox.x + avatarBox.width <= memberTagBox.x + 0.5, 'member avatar must not overlap work-tag');
    const tagBoxes = await page.locator('.msg .work-tag').evaluateAll(els => els.map(el => el.getBoundingClientRect().height));
    assert.equal(tagBoxes.length, 3);
    for (const h of tagBoxes) assert.ok(h <= 26, 'work-tag must stay single-line, got height ' + h);
    if (width > 500) await page.locator('.conv-view-switch .view-switch-count').filter({hasText:'2'}).click();
    else {
      await page.getByRole('button', { name: '会话操作' }).click();
      await page.getByRole('menuitem', { name: '机器与任务拓扑图' }).click();
    }
    await page.getByText('2 台并行中', { exact: true }).waitFor();
    await page.getByText('前置依赖', { exact: true }).waitFor();
    assert.ok((await page.locator('svg.topo-svg path.topo-edge-pulse').count()) >= 2, 'parallel active pulse paths rendered');
    topologyFixture.counts.executing_machines = 0;
    topologyFixture.task_groups[0].executing_machine_count = 0;
    for (const m of topologyFixture.machines.filter(m => m.state === 'executing')) {
      m.state = 'stalled';
      m.running_here = 0;
    }
    for (const b of topologyFixture.task_groups[0].branches) {
      b.lease_expired = true;
      b.phase = { code: 'stalled' };
    }
    await page.getByRole('button', { name: '刷新拓扑状态', exact: true }).click();
    await page.getByText('心跳中断', { exact: true }).first().waitFor();
    assert.equal(await page.getByText('可能已中断', { exact: true }).count(), 2);
    assert.equal(await page.locator('svg.topo-svg path.topo-edge-pulse').count(), 0);
    await page.getByRole('checkbox', { name: '选择机器 cloud-runner', exact: true }).check();
    await page.getByRole('checkbox', { name: '选择机器 mac-studio', exact: true }).check();
    await page.getByRole('button', { name: '并行派发（2 台机器）', exact: true }).click();
    const modes = page.getByRole('group', {name:'派单方式'});
    const team = modes.getByRole('button', {name:'分工汇总'});
    await team.waitFor();
    assert.equal(await team.getAttribute('aria-pressed'), 'true');
    assert.equal(await page.locator('.work-create').getByRole('textbox').count(), 1);
    await modes.getByRole('button', {name:'交给一位'}).click();
    assert.equal(await page.locator('.collaboration-plan').count(), 0);
    await team.click();
    assert.equal(await team.getAttribute('aria-pressed'), 'true');
    await page.getByRole('button', { name: '关闭任务面板' }).click();
    if (width > 500) await page.locator('.topo-toolbar').getByRole('button', { name: '返回对话', exact: true }).click();
    else await page.locator('.header-actions .topology-toggle').click();
    await page.locator('#att-att_voice_1 audio').dispatchEvent('play');
    await page.locator('#att-att_voice_1 .local-cache-pill').waitFor();
    await page.locator('.composer-box textarea').fill('请看这条讨论@');
    await page.getByRole('button',{name:'仅通知'}).click();
    await page.getByRole('checkbox', { name: '协作伙伴' }).check();
    assert.ok(await page.locator('.mention-menu').evaluate(el => el.scrollWidth <= el.clientWidth + 1),
      'Long agent names must fit the notification panel');
    assert.equal(await page.locator('.composer-box textarea').inputValue(), '请看这条讨论');
    await page.getByRole('button', { name: '发送', exact: true }).click();
    await page.locator('.composer-box textarea').fill('@');
    await page.getByRole('button',{name:'仅通知'}).click();
    await page.getByRole('checkbox', { name: '协作伙伴', checked: false }).waitFor();
    assert.equal(sent, true);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'mobile overflow');
    assert.deepEqual(errors, []);
    console.log(engine.name(), width, 'review basis and explicit conversation notification passed');
  } finally { await browser.close(); }
}

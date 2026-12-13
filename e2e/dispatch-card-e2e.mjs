import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { conversation, conversationResponses, message, mockApi, prefix } from './conversation-fixture.mjs';

const base = process.env.BASE_URL || 'http://127.0.0.1:5173';
for (const [engine, width, locale] of [[chromium, 1360, 'zh-CN'], [webkit, 402, 'zh-CN'], [webkit, 320, 'en-US']]) {
  const browser = await engine.launch();
  try {
    const page = await browser.newPage({ viewport: { width, height: 880 }, locale, hasTouch: width < 500, serviceWorkers: 'block' });
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    page.setDefaultTimeout(8000);
    const branches = ['wi_a', 'wi_b', 'wi_c'];
    const names = ['runner', 'runner-gemini', 'dot'];
    const titles = ['用模拟数据复算订单与收款差异', '还原项目讨论中的关键假设', '列出试点验收和停止条件'];
    const conv = { ...conversation, last_seq: 8, message_count: 8, title: '项目评审' };
    const agent = {kind: 'agent', token_id: 't0', sender: { token_name: 'runner' }};
    const items = ['wi_final', ...branches].map((id, i) => ({
      work_item_id: id, conversation_id: conv.id, title: i ? titles[i-1] : '汇总建议',
      executor: {token_id: 't' + Math.max(0, i-1), name: names[i-1] ?? names[0]},
      updated_at: message.created_at, created_at: message.created_at, status: i === 1 ? 'in_progress' : 'pending',
      phase: {code: i === 1 ? 'running' : i === 0 ? 'waiting_dependency' : 'waiting_executor'},
      ...(i ? {parallel_group_id: branches[0]} : {dispatch: {branch_ids: branches, planner_id: 'wi_root'}}),
    }));
    const messages = [null, 'wi_final', ...branches, 'wi_root', 'wi_a', null].map((id, i) => ({
      ...message, id: 'msg_' + i, seq: i+1, conversation_id: conv.id, attachments: [],
      source: i === 5 || i === 6 ? agent : {kind: 'web'},
      text: i === 0 ? '请安排一次项目评审' : i === 5 ? '已分配协作任务：分工回执' : i === 6 ? '第一项实际交付' :
        i === 7 ? '已分配协作任务：普通消息' : '自动指令' + i,
      work: id ? {work_item_id: id, kind: i >= 5 ? 'result' : 'instruction', material_ids: []} : null,
    }));
    const data = conversationResponses(conv, messages, []);
    data[prefix + '/work-items'] = { items };
    await mockApi(page, { ...data, '/api/conversations': { items: [conv], total: 1, next_cursor: null } });
    const url = base + '/#/c/' + conv.id;
    await page.goto(url);
    const card = page.locator('.dispatch-card');
    await card.waitFor();
    assert.equal(await card.locator('.dispatch-branch').count(), 3);
    assert.match(await card.innerText(), /runner/);
    assert.equal(await page.locator('.stream .msg').count(), 3);
    for (const seq of [1, 7, 8]) await page.locator('#msg-' + seq).waitFor();
    assert.ok(await card.evaluate(el => el.scrollWidth <= el.clientWidth + 1 && el.getBoundingClientRect().right <= innerWidth + 1));
    if (process.env.SHOTS_DIR) await card.screenshot({path: process.env.SHOTS_DIR + '/dispatch-' + width + '.png'});
    const toggle = card.locator('footer button[aria-expanded]');
    await toggle.click();
    assert.equal(await page.locator('.stream .msg').count(), 8);
    assert.match(await page.locator('#msg-6').innerText(), /分工回执/);
    await toggle.click();
    await page.goto(url + '/m/4');
    await page.locator('#msg-4.highlight').waitFor();
    assert.match(await page.locator('#msg-4').innerText(), /自动指令3/);
    await page.locator('#msg-4.highlight').waitFor({ state: 'hidden' });
    await page.locator('#msg-4').waitFor();
    // Preserve safety notices, pinned messages and incomplete batches.
    if (width === 1360) {
      const source = { message_id: messages[0].id, seq: 1, excerpt: '共同依据' };
      const quoted = messages.map((m,i) => i >= 1 && i <= 4 ? { ...m, quoted: [source] } : m);
      await page.route('**' + prefix + '/messages**', r => r.fulfill({ json: { items: quoted, has_more: false } }));
      await page.goto('about:blank');
      await page.goto(url);
      await card.locator('.dispatch-sources button').click();
      await page.locator('#msg-6').waitFor();
      for (const patch of [{ pinned: true }, { edited_at: message.created_at }, { seq: 44 },
        { quoted: [{...source, message_id: 'different'}] }, { quoted: [{...source, deleted: true}] }]) {
        const changed = quoted.map((m, i) => i === 4 ? { ...m, ...patch } : m);
        await page.route('**' + prefix + '/messages**', r => r.fulfill({ json: { items: changed, has_more: false } }));
        await page.goto('about:blank');
        await page.goto(url);
        await page.locator('#msg-6').waitFor();
        await page.locator('.work-tag-title').first().waitFor();
        assert.equal(await card.count(), 0);
      }
    }
    assert.deepEqual(errors, []);
    console.log('PASS', engine.name(), width, 'dispatch folding, original messages and search jump');
  } finally { await browser.close(); }
}

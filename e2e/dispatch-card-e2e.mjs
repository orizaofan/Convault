import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { conversation, conversationResponses, message, mockApi, prefix } from './conversation-fixture.mjs';

const base = process.env.BASE_URL || 'http://127.0.0.1:5173';
for (const [engine, width, locale] of [[chromium, 1360, 'zh-CN'], [webkit, 402, 'zh-CN'], [webkit, 320, 'en-US']]) {
  const browser = await engine.launch();
  try {
    const page = await browser.newPage({ viewport: { width, height: 880 }, locale, reducedMotion: 'no-preference', deviceScaleFactor: 2, hasTouch: width < 500, serviceWorkers: 'block' });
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
    // A result shown in the stream is marked as opened.
    await page.route('**/api/work-items/*/seen', r => r.fulfill({ json: { phase: { code: 'delivered', new_result: false, outstanding_inputs: 0 } } }));
    const url = base + '/#/c/' + conv.id;
    await page.goto(url);
    const card = page.locator('.dispatch-card');
    await card.waitFor();
    assert.equal(await card.locator('.dispatch-branch').count(), 3);
    assert.match(await card.innerText(), /runner/);
    assert.equal(await page.locator('.stream .msg').count(), 3);
    for (const seq of [1, 7, 8]) await page.locator('#msg-' + seq).waitFor();
    assert.ok(await card.evaluate(el => el.scrollWidth <= el.clientWidth + 1 && el.getBoundingClientRect().right <= innerWidth + 1));
    // Live progress: each row states what its agent recorded, and only a change moves.
    const zh = locale === 'zh-CN';
    const row = i => card.locator('.dispatch-branch').nth(i);
    const shot = async name => {
      if (!process.env.SHOTS_DIR) return;
      await page.waitForTimeout(400);
      await card.screenshot({path: process.env.SHOTS_DIR + '/dispatch-' + name + '-' + width + '.png'});
    };
    const update = async (i, patch) => {
      Object.assign(items[i], patch);
      await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    };
    const fits = async () => assert.ok(await card.evaluate(el => el.scrollWidth <= el.clientWidth + 1 &&
      [...el.querySelectorAll('.dispatch-branch')].every(r => r.scrollWidth <= r.clientWidth + 1)));
    const run = (text) => ({ status: 'in_progress', phase: {code: 'running', claimed_at: message.created_at},
      excerpt: text ? {kind: 'progress', text} : null });
    await card.getByText(zh ? '已交付 0/3' : '0/3 delivered').waitFor();
    await row(0).getByText(zh ? '已签收，等待首条进展' : 'Claimed · Waiting for the first update').waitFor();
    assert.equal(await card.locator('.fresh, [data-delivered]').count(), 0, 'opening a conversation replays nothing');
    await shot('start');
    await update(1, run('已对完 120 / 300 笔，正在核对退款'));
    await row(0).locator('.fresh').getByText('已对完 120 / 300 笔，正在核对退款').waitFor();
    assert.equal(await row(1).locator('.fresh').count(), 0, 'other rows stay still');
    await update(2, run('正在还原第二轮讨论的三个假设，并逐条核对它们在原始会议记录中的出处与上下文'));
    await row(1).locator('.fresh').waitFor();
    // The card is the one place for its own rows. An ordinary task keeps its line below the messages.
    const below = page.locator('.live-work-bubble');
    assert.equal(await below.count(), 0, 'progress on the card is not repeated below it');
    items.push({ ...items[1], ...run('正在整理会议纪要'), work_item_id: 'wi_plain', title: '整理会议纪要', parallel_group_id: null });
    await update(4, {});
    await below.getByText('正在整理会议纪要').waitFor();
    assert.equal(await below.count(), 1);
    await update(4, { status: 'cancelled', phase: {code: 'cancelled'}, excerpt: null });
    await below.waitFor({ state: 'detached' });
    await update(3, { status: 'waiting_for_user', phase: {code: 'needs_answer'} });
    await row(2).locator('.dispatch-state').getByText(zh ? '等你回答' : 'Waiting for your answer').waitFor();
    await update(1, { status: 'completed', phase: {code: 'result_new', new_result: true}, latest_result_message_id: 'msg_6', excerpt: null });
    await card.getByText(zh ? '已交付 1/3' : '1/3 delivered').waitFor();
    await row(0).getByText('第一项实际交付').waitFor();
    assert.equal(await row(0).getAttribute('data-delivered'), 'now');
    assert.equal(await card.locator('.dispatch-track i').count(), 3);
    assert.equal(await card.locator('.dispatch-track i.completed').count(), 1);
    await fits();
    await shot('mixed');
    await page.emulateMedia({ reducedMotion: 'reduce' });
    assert.equal(await card.locator('.dispatch-track [data-running]').evaluate(el => getComputedStyle(el, '::after').animationName), 'none');
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    for (const i of [2, 3]) await update(i, { status: 'completed', phase: {code: 'delivered'}, excerpt: null });
    await update(0, run());
    await card.getByText(zh ? '全部交付 · 正在汇总' : 'All delivered · Synthesizing').waitFor();
    await fits();
    assert.equal(await below.count(), 1, 'the synthesis has no row on the card, so it stays below');
    await shot('done');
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

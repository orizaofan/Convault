// Real browser, simulated shared space. Reject submissions to inspect the retry and cancel paths.
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { mockApi, conversation, conversationResponses, prefix, list, message, file } from './conversation-fixture.mjs';

const base = process.env.BASE_URL ?? 'http://localhost:56123';
const button = (root, name) => root.getByRole('button', { name, exact: true });
const goal = '核对本周数据，汇总上线建议';
const agents = ['数据分析', '质量复核'].map((name, i) => ({
  name, token_id: 'bot' + i, permissions: ['read', 'execute_work'], presence: 'polling', last_poll_at: new Date().toISOString(), has_access: true,
}));
const conv = { ...conversation, title: '上线评审' };
const source = { ...message, text: '本周试点数据，附核对表。', attachments: [{ ...file, original_name: '试点数据.txt' }] };
const space = { id: 7, name: '研发协作组', role: 'member', status: 'active', members: [
  { user_id: 2, role: 'member', username: '林默' }, { user_id: 3, role: 'viewer', username: '访客' },
] };
for (const [engine, width] of [[chromium, 1280], [webkit, 402], [webkit, 320]]) {
  const browser = await engine.launch();
  try {
    const page = await browser.newPage({ viewport: { width, height: 874 }, hasTouch: width < 500,
      isMobile: width < 500, locale: 'zh-CN', serviceWorkers: 'block' });
    page.setDefaultTimeout(6000);
    const errors = [], writes = [];
    let reads = 0;
    page.on('pageerror', e => errors.push(e.message));
    await mockApi(page, { ...conversationResponses(conv, [source], [file]), '/api/conversations': list([conv]),
      '/api/spaces': list([space]), '/api/spaces/7': space, [prefix + '/schedules']: list([]),
      [prefix + '/executors']: { executors: [...agents, { ...agents[1], name: '未授权', token_id: 'closed', has_access: false }] },
    });
    await page.route(url => url.pathname === prefix + '/agent-access', route => {
      reads++;
      return route.fulfill({ json: { tokens: [{ id: 'peer', name: '讨论员', active: true, permissions: ['read'], has_access: true }] } });
    });
    await page.route(url => url.pathname.startsWith(prefix + '/'), route => {
      if (route.request().method() !== 'POST') return route.fallback();
      const path = new URL(route.request().url()).pathname.slice(prefix.length);
      if (!['/messages', '/coordinated-work', '/parallel-work', '/work-items'].includes(path)) return route.fallback();
      writes.push([path, route.request().postDataJSON()]);
      return route.fulfill({ status: 503, json: { detail: 'retry ' + path } });
    });
    await page.goto(base + '/#/w/7/c/' + conv.id);
    const input = page.locator('.composer-box textarea');
    const menu = page.locator('.mention-menu');
    const form = page.locator('.work-create');
    const review = form.getByRole('region', { name: '派单核对' });
    const picked = () => form.locator('.agent-option input:checked').evaluateAll(els => els.map(el => el.value).sort());
    const original = page.locator('#msg-1');
    if (width < 500) await original.getByText(source.text).tap();
    else await original.hover();
    await button(original, '引用消息 #1').click();
    await input.fill(goal);
    await button(page, '@ 智能体派单').click();
    await menu.getByRole('option').first().waitFor();
    assert.equal(await menu.getByRole('option').count(), 2);
    assert.equal(reads, 0);
    if (process.env.SHOTS_DIR) await page.screenshot({ path: process.env.SHOTS_DIR + '/quote-' + width + '.png' });
    await button(menu, '多人协作').click();
    await review.getByText('#1', { exact: false }).waitFor();
    assert.match(await review.innerText(), /1 个文件/);
    assert.match(await review.innerText(), /由我确认/);
    assert.match(await review.innerText(), /派单不改变权限/);
    assert.equal(await form.getByLabel('要做什么').inputValue(), goal);
    assert.equal(await button(form, '分工汇总').getAttribute('aria-pressed'), 'true');
    await button(form, '取消').click();
    await form.waitFor({ state: 'detached' });
    assert.equal(await input.inputValue(), goal);
    await page.locator('.quote-chip').waitFor();
    assert.deepEqual(writes, []);

    await input.fill(goal + '＠');
    await button(menu, '多人协作').click();
    await form.locator('summary').click();
    const reviewer = form.getByLabel('成果确认人');
    assert.equal(await reviewer.locator('option', { hasText: '访客' }).count(), 0);
    await reviewer.selectOption('2');
    await form.getByLabel('协调智能体').selectOption('bot1');
    await form.locator('summary').click();
    await button(form, '独立作答').click();
    assert.deepEqual(await picked(), ['bot0', 'bot1']);
    assert.equal(await review.getByText('汇总', { exact: true }).count(), 0);
    await button(form, '重新推荐').click();
    await button(form, '调整人选').waitFor();
    await form.locator('.agent-option input:checked').first().waitFor();
    assert.deepEqual(await picked(), ['bot0', 'bot1']);
    await button(form, '分工汇总').click();
    await review.getByText('林默', { exact: true }).waitFor();
    await review.getByText('质量复核', { exact: true }).waitFor();
    if (process.env.SHOTS_DIR) {
      await page.locator('.notices > *').first().waitFor({ state: 'detached' });
      await page.screenshot({ path: process.env.SHOTS_DIR + '/review-' + width + '.png' });
    }
    assert.deepEqual(writes, []);
    await button(form, '开始协作').click();
    await form.getByRole('alert').filter({ hasText: 'retry /coordinated-work' }).waitFor();
    const [path, body] = writes[0];
    assert.equal(path, '/coordinated-work');
    assert.equal(body.instructions, goal);
    assert.equal(body.reviewer_user_id, 2);
    assert.equal(body.coordinator_token_id, 'bot1');
    assert.deepEqual(body.material_ids, [source.id]);
    assert.deepEqual(body.grant_token_ids, []);
    assert.ok(!body.grant_private);
    assert.ok(await button(form, '独立作答').isDisabled());
    await button(form, '已核对，继续编辑').click();
    await button(form, '独立作答').click();
    await button(form, '并行指派').click();
    await form.getByRole('alert').filter({ hasText: 'retry /parallel-work' }).waitFor();
    const [parallel, separate] = writes[1];
    assert.equal(parallel, '/parallel-work');
    assert.deepEqual(separate.executor_token_ids, body.executor_token_ids);
    assert.deepEqual(separate.material_ids, body.material_ids);
    assert.ok(!separate.coordinator_token_id && !separate.reviewer_user_id && !separate.grant_private);
    await button(form, '已核对，继续编辑').click();
    await button(form, '取消').click();
    await input.fill(goal + '@');
    await button(menu, '仅通知 AI').click();
    await menu.getByRole('checkbox', { name: '讨论员' }).check();
    await button(menu, '成员与 AI').click();
    await menu.getByRole('option').first().click();
    await button(page, '取消派单').waitFor();
    await input.fill(goal + '@');
    assert.equal(await button(menu, '仅通知 AI').count(), 1);
    await button(menu, '仅通知 AI').click();
    await menu.getByRole('checkbox', { name: '讨论员', checked: false }).check();
    await menu.getByRole('checkbox').press('Escape');
    assert.equal(await button(page, '取消派单').count(), 0);
    assert.match(await page.locator('.assign-label').innerText(), /讨论员/);
    await button(page, '发送').click();
    await page.locator('.composer [role=alert]').first().waitFor();
    assert.equal(writes.length, 3);
    assert.equal(writes[2][0], '/messages');
    assert.deepEqual(writes[2][1].mention_token_ids, ['peer']);
    assert.equal(writes[2][1].reply_to_message_id, source.id);
    assert.equal(writes[2][1].text, goal);
    assert.equal(reads, 1);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    assert.deepEqual(errors, []);
    console.log(engine.name(), width, 'quote, cancel, reviewer, modes and notify isolation passed');
  } finally { await browser.close(); }
}

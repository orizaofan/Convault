// Exercise the production UI without sending a real wake or granting access.
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { mockApi, conversation, conversationResponses, prefix, list } from './conversation-fixture.mjs';

const base = process.env.BASE_URL || 'http://localhost:56123';
const button = (root, name) => root.getByRole('button', { name, exact: true });
const agent = (token_id, name, tags, extra = {}) => ({
  token_id, name, permissions: ['read', 'execute_work'], profile: { tags, description: '' },
  has_access: true, assignable_by_you: true, presence: 'polling', ...extra,
});
const pool = [
  agent('closed', '未授权', ['数据核对'], { has_access: false }),
  agent('busy', '正在工作', ['数据核对'], { busy: 'full' }),
  agent('reader', '讨论员', ['数据核对'], { dispatch_mode: 'discuss_only' }),
  agent('revoked', '过期', ['数据核对'], { presence: 'unavailable', has_webhook: true }),
  agent('silent', '无响应', ['数据核对'], { presence: 'silent' }),
  agent('connected', '仅使用过令牌', ['数据核对'], { presence: 'connected' }),
  agent('denied', '不可指派', ['数据核对'], { assignable_by_you: false }),
  agent('translate', '双语编辑', ['翻译']),
  agent('verify', '指标复核', ['数据核对'], { presence: 'silent', has_webhook: true }),
  agent('lead', '项目负责人', ['汇总', '协调'], { owner_user_id: 2, dispatch_mode: 'confirm_others' }),
  agent('visual', '视觉设计', ['插画']),
  agent('test', '测试工程师', ['回归测试']),
];
for (const [engine, width, shared] of [[webkit, 402, true], [chromium, 1280, false], [webkit, 320, false]]) {
  const browser = await engine.launch();
  try {
    const page = await browser.newPage({ viewport: { width, height: 874 }, hasTouch: width < 500,
      isMobile: width < 500, locale: 'zh-CN', serviceWorkers: 'block' });
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    const conv = { ...conversation, title: '上线前评审', private: !shared, last_seq: 0, message_count: 0 };
    const space = { id: 7, role: 'member', name: '项目评审', status: 'active',
      members: [{ user_id: 2, username: '林默', role: 'member' }] };
    await mockApi(page, { ...conversationResponses(conv, [], []), '/api/conversations': list([conv]),
      '/api/spaces': list(shared ? [space] : []), '/api/spaces/7': space, [prefix + '/schedules']: list([]) });
    let available = pool;
    const writes = [];
    await page.route(url => url.pathname === prefix + '/executors', route => route.fulfill({ json: { executors: available } }));
    await page.route(url => url.pathname === prefix + '/coordinated-work', route => {
      writes.push(route.request().postDataJSON());
      return route.fulfill({ status: 503, json: { detail: 'retry team' } });
    });
    await page.goto(base + (shared ? '/#/w/7/c/' : '/#/c/') + conv.id);
    const goal = '完成数据核对，汇总上线建议';
    await page.locator('.composer-box textarea').fill(goal);
    await page.keyboard.insertText('@');
    await button(page.locator('.mention-menu'), '多人协作').click();
    const form = page.locator('.work-create');
    const editor = form.getByRole('textbox');
    const start = button(form, '开始协作');
    const picked = () => form.locator('.agent-option input:checked').evaluateAll(els => els.map(el => el.value).sort());
    await form.getByText('匹配「数据核对」', { exact: false }).waitFor();
    assert.equal(await editor.count(), 1);
    assert.equal(await editor.inputValue(), goal);
    assert.deepEqual(await picked(), ['lead', 'verify']);
    await form.locator('.dispatch-review dt').filter({ hasText: /^汇总$/ }).locator('xpath=following-sibling::dd[1]').filter({hasText:'项目负责人'}).waitFor();
    if (shared) await form.getByText('持有者 · 林默').waitFor();
    assert.ok(await start.isEnabled());
    assert.ok(await form.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    if (process.env.SHOTS_DIR) {
      await page.locator('.notices > *').first().waitFor({ state: 'detached' });
      await page.screenshot({ path: process.env.SHOTS_DIR + '/recommend-' + width + '.png' });
    }
    await editor.fill('翻译材料并准备插画');
    assert.deepEqual(await picked(), ['translate', 'visual']);
    await editor.fill('请5个智能体一起完成数据核对，汇总上线建议');
    assert.deepEqual(await picked(), ['lead', 'test', 'translate', 'verify', 'visual']);
    assert.equal(writes.length, 0);
    await button(form, '调整人选').click();
    await form.getByLabel('视觉设计', { exact: true }).uncheck();
    await editor.fill(goal);
    assert.deepEqual(await picked(), ['lead', 'test', 'translate', 'verify'], 'manual selection must survive edits');
    await button(form, '重新推荐').click();
    await form.getByText('匹配「数据核对」', { exact: false }).waitFor();
    await start.click();
    await form.getByRole('alert').filter({ hasText: 'retry team' }).waitFor();
    assert.equal(writes.length, 1);
    assert.deepEqual([...writes[0].executor_token_ids].sort(), ['lead', 'verify']);
    assert.equal(writes[0].coordinator_token_id, 'lead');
    assert.equal(writes[0].instructions, goal);
    assert.deepEqual(writes[0].grant_token_ids, []);
    assert.ok(!writes[0].grant_private);
    available = pool.map(a => a.token_id === 'verify' ? { ...a, busy: 'occupied' } : a);
    await button(page, '关闭任务面板').click();
    await page.locator('.composer-box textarea').fill(goal + '@');
    await button(page.locator('.mention-menu'), '任务草稿').click();
    await button(form, '原样重试').click();
    await form.getByRole('alert').filter({ hasText: 'retry team' }).waitFor();
    assert.equal(writes.length, 2);
    assert.deepEqual(writes[1], writes[0]);
    await button(form, '已核对，继续编辑').click();
    await button(form, '重新推荐').click();
    await editor.fill('请五位智能体分别核对数据');
    await form.getByText(/空闲人选不足 5 位/).waitFor();
    assert.ok(await start.isDisabled());
    assert.equal(writes.length, 2);
    const restricted = form.getByLabel('未授权', { exact: true });
    if (shared) {
      assert.ok(await restricted.isDisabled());
    } else {
      await restricted.check();
      await form.locator('.dispatch-review').getByText(/需授权「未授权」/).waitFor();
      const consent = form.getByRole('checkbox', { name: '同时将此私密会话单独授权给所选执行者' });
      const grant = button(form, '授权并开始协作');
      assert.equal(await consent.isChecked(), false);
      assert.ok(await grant.isDisabled());
      await consent.check();
      await grant.click();
      await form.getByRole('alert').filter({ hasText: 'retry team' }).waitFor();
      assert.deepEqual(writes[2].grant_token_ids, ['closed']);
      assert.equal(writes[2].grant_private, true);
      assert.notEqual(writes[2].client_message_id, writes[1].client_message_id);
    }
    assert.deepEqual(errors, []);
    console.log(engine.name(), width, 'recommendations, review, manual override, retry and access passed');
  } finally { await browser.close(); }
}

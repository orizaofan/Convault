// Synthetic API, real browser. A stopped branch asks for attention and is resolved where it is shown.
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { conversation, conversationResponses, list, message, mockApi, prefix } from './conversation-fixture.mjs';

const base = process.env.BASE_URL ?? 'http://127.0.0.1:5173';
const conv = { ...conversation, title: '市场调研', last_seq: 1, message_count: 1, attachment_count: 0 };
const synthesis = { synthesis_id: 'wi_final', synthesis_title: '季度报告', can_skip: true };
function branch(id, title, reason, status, code, excerpt, bot) {
  return {
    work_item_id: id, title, status, conversation_id: conv.id, conversation_title: conv.title,
    created_at: message.created_at, updated_at: message.created_at, parallel_group_id: 'wi_a',
    executor: { token_id: 'bot_' + id, name: bot, has_webhook: false }, next_step: null, latest_result_message_id: null,
    outstanding_inputs: 0, phase: { code, new_result: false, outstanding_inputs: 0 }, action: 'continue', excerpt,
    stuck: { reason, ...synthesis },
  };
}
const failed = branch('wi_a', '收集竞品价格', 'failed', 'failed', 'failed',
  { kind: 'result', text: '缺少原始价格表，无法继续。', message_id: 'r1', round: 1 }, '调研员');
const expired = branch('wi_b', '整理用户访谈', 'question_expired', 'cancelled', 'cancelled',
  { kind: 'question', text: '只看付费用户，还是全部用户？', message_id: 'q1' }, '访谈助手');
const question = { message_id: 'q1', seq: 1, kind: 'question', text: expired.excerpt.text, created_at: message.created_at,
  by: { kind: 'token', token_id: 'bot_wi_b', token_name: '访谈助手' }, answered: false };
const overview = { work_item: { ...expired, objective: '', web_url: '' }, stuck: expired.stuck, instructions: [], results: [],
  not_yet_incorporated_seqs: [], questions: [question], open_question: null, latest_result: null, materials: [], runs: [],
  current_run: null, next_actions: [] };

for (const [engine, width, locale] of [[webkit, 320, 'zh-CN'], [chromium, 402, 'en-US'], [chromium, 1280, 'zh-CN']]) {
  const browser = await engine.launch();
  try {
    const phone = width < 500;
    const zh = locale === 'zh-CN';
    const page = await browser.newPage({ viewport: { width, height: 874 }, isMobile: phone, hasTouch: phone, locale,
      deviceScaleFactor: 2, serviceWorkers: 'block' });
    page.setDefaultTimeout(6000);
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    let rows = [failed, expired];
    const posts = [];
    await mockApi(page, { '/api/work-items/wi_b/traces': list([]), ...conversationResponses(conv, [{ ...message, seq: 1, text: '开始调研', attachments: [] }], []),
      '/api/conversations': list([conv]), [prefix + '/schedules']: list([]), [prefix + '/work-items']: list([]) });
    await page.route('**/api/work-items/continue*', r => r.fulfill({ json: { attention: rows.length,
      sections: [{ key: 'stuck', items: rows, total: rows.length, page: 1, page_size: 30 }] } }));
    await page.route('**/api/work-items/wi_b', r => r.fulfill({ json: overview }));
    await page.route(/work-items\/[^/]+\/(continue|collaboration\/omit)$/, r => {
      const id = r.request().url().split('/work-items/')[1];
      posts.push([id, r.request().postDataJSON()]);
      rows = rows.filter(w => w.work_item_id !== (id.startsWith('wi_a') ? 'wi_a' : 'wi_b'));
      return r.fulfill({ json: { saved: true, stuck: {} } });
    });
    const label = (cn, en) => zh ? cn : en;
    await page.goto(base);
    if (phone) await page.locator('.attention-row').click();
    const tasks = page.locator(phone ? '.sidebar' : '.return-view');
    const section = tasks.getByRole('region', { name: label('协作卡住了', 'Collaboration stuck') });
    await section.waitFor();
    const row = section.locator('.stuck-task').filter({ hasText: failed.title });
    assert.match(await row.innerText(), /季度报告/);
    // An unanswered question needs words, so the list links to the task instead of retrying.
    const asked = section.locator('.stuck-task').filter({ hasText: expired.title });
    assert.equal(await asked.getByRole('button').count(), 1);
    assert.match(await asked.innerText(), /只看付费用户/);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/stuck-list-${width}.png` });

    await row.getByRole('button', { name: label('重试', 'Retry') }).click();
    await row.waitFor({ state: 'detached' });
    assert.equal(posts[0][0], 'wi_a/continue');
    assert.deepEqual(Object.keys(posts[0][1]), ['client_message_id']);

    await asked.getByRole('link', { name: label('补充回答', 'Answer now'), exact: true }).click();
    const callout = page.locator('.work-stuck');
    await callout.waitFor();
    assert.match(await callout.innerText(), /只看付费用户/);
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/stuck-task-${width}.png` });
    await callout.getByRole('button', { name: label('补充回答', 'Answer now') }).click();
    await page.locator('.work-actions textarea').waitFor();
    await page.locator('.work-actions').getByRole('button', { name: label('收起', 'Show less') }).click();
    await callout.getByRole('button', { name: label('跳过', 'Skip'), exact: true }).click();
    const dialog = page.getByRole('alertdialog').or(page.getByRole('dialog', { name: expired.title }));
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/stuck-skip-${width}.png` });
    assert.equal(posts.length, 1, 'skipping asks first');
    await dialog.getByRole('button', { name: label('跳过这项分工', 'Skip this branch') }).click();
    await assert.doesNotReject(page.waitForFunction(() => !document.querySelector('.dialog-backdrop')));
    assert.equal(posts[1][0], 'wi_final/collaboration/omit');
    assert.deepEqual(posts[1][1].branch_ids, ['wi_b']);
    assert.ok(posts[1][1].reason);
    assert.deepEqual(errors, []);
    console.log(`PASS stuck work ${engine.name()} ${width} ${locale}`);
  } finally { await browser.close(); }
}

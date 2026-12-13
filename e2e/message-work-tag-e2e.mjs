// BASE_URL=http://127.0.0.1:5173 node e2e/message-work-tag-e2e.mjs
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { conversation, conversationResponses, list, message, mockApi, prefix } from './conversation-fixture.mjs';

const base = process.env.BASE_URL ?? 'http://127.0.0.1:5173';
const kinds = ['instruction', 'follow_up', 'decision', 'answer', 'question', 'result'];
const labels = {
  'zh-CN': ['任务指令', '补充要求', '已确认', '回答', '执行者提问', '执行结果'],
  'en-US': ['Instructions', 'Addition', 'Confirmed', 'Answer', "Executor's question", 'Result'],
};
const longTitles = [
  '跨部门交付验收记录及上线前附件核对'.repeat(5),
  'InternationalDeliveryReadinessReviewAndCustomerApproval'.repeat(3),
];
const tasks = kinds.map((kind, i) => ({
  work_item_id: 'wi_label_' + kind, conversation_id: conversation.id, conversation_title: conversation.title,
  title: longTitles[i % 2] + ' ' + (i + 1), status: 'pending', executor: null,
  created_at: conversation.created_at, updated_at: conversation.updated_at, outstanding_inputs: 0, files: [],
}));
const messages = tasks.map((task, i) => ({
  ...message, id: 'msg_label_' + i, seq: i + 1, text: 'Review ' + (i + 1), attachments: [],
  source: ['question', 'result'].includes(kinds[i]) ? { kind: 'agent', token_id: 'tok_label', sender: { token_name: 'Review agent' } } : message.source,
  work: { work_item_id: task.work_item_id, kind: kinds[i], material_ids: [], run_id: null, round: i ? 12 : null },
}));
const routes = {
  ...conversationResponses({ ...conversation, last_seq: messages.length, message_count: messages.length }, messages, []),
  [prefix + '/work-items']: list(tasks),
};
for (const task of tasks) {
  const path = '/api/work-items/' + task.work_item_id;
  routes[path] = { work_item: task, instructions: [], questions: [], results: [], runs: [], materials: [], not_yet_incorporated_seqs: [], next_actions: [] };
  routes[path + '/traces'] = list([]);
}

async function checkTags(page, locale) {
  await mockApi(page, routes);
  await page.goto(base + '/#/c/' + conversation.id);
  for (const [i, task] of tasks.entries()) {
    const row = page.locator('#msg-' + messages[i].seq);
    // Match the real accessible name, including the entire title even when it is visually truncated.
    const tag = row.getByRole('button', { name: task.title });
    await tag.scrollIntoViewIfNeeded();
    assert.equal(await tag.locator('.work-tag-kind').innerText(), labels[locale][i]);
    const round = tag.locator('.work-tag-round');
    if (messages[i].work.round) assert.match(await round.innerText(), /12/);
    else assert.equal(await round.count(), 0);

    const box = await tag.evaluate(button => {
      const bounds = button.getBoundingClientRect();
      const stream = button.closest('.stream').getBoundingClientRect();
      const titleElement = button.querySelector('.work-tag-title');
      const title = titleElement.getBoundingClientRect();
      const rects = [];
      for (const el of button.querySelectorAll('.work-tag-kind, .work-tag-round')) {
        const range = document.createRange();
        range.selectNodeContents(el);
        rects.push(...Array.from(range.getClientRects()).filter(r => r.width > 0));
      }
      const centers = rects.map(r => (r.top + r.bottom) / 2);
      return {
        sameLine: centers.length > 0 && Math.max(...centers) - Math.min(...centers) <= 2,
        fit: bounds.left >= stream.left - 1 && bounds.right <= stream.right + 1 &&
          rects.every(r => r.left >= bounds.left - 1 && r.right <= bounds.right + 1),
        titleVisible: title.width > 0 && title.right <= bounds.right + 1,
        titleOnFirstLine: Math.abs((title.top + title.bottom) / 2 - centers[0]) <= 2,
        truncated: titleElement.scrollWidth > titleElement.clientWidth && getComputedStyle(titleElement).textOverflow === 'ellipsis',
        focusable: button.tabIndex >= 0,
      };
    });
    assert.ok(box.sameLine && box.fit && box.titleVisible && box.truncated && box.focusable, JSON.stringify({ kind: kinds[i], ...box }));

    if (page.viewportSize().width === 484 && kinds[i] === 'result') {
      assert.ok(box.titleOnFirstLine, 'the result title and round should share a line at 484px');
    }

    if (i % 2) await tag.press('Enter');
    else await tag.click();
    const panel = page.locator('.work-panel');
    await panel.getByRole('heading', { name: task.title, exact: true }).waitFor();
    await panel.getByRole('button', { name: locale === 'zh-CN' ? '关闭任务面板' : 'Close the task panel' }).click();
    await panel.waitFor({ state: 'hidden' });
  }
  for (const selector of ['html', '.stream']) {
    assert.ok(await page.locator(selector).evaluate(el => el.scrollWidth <= el.clientWidth + 1), selector + ' overflow');
  }
}

for (const engine of [chromium, webkit]) {
  const browser = await engine.launch();
  try {
    for (const width of [320, 484, 768, 1440]) {
      for (const locale of Object.keys(labels)) {
        const context = await browser.newContext({ viewport: { width, height: 844 }, locale, isMobile: width < 1000, hasTouch: width < 1000, reducedMotion: 'reduce', serviceWorkers: 'block' });
        try {
          const page = await context.newPage();
          page.setDefaultTimeout(5000);
          await checkTags(page, locale);
          console.log('PASS', engine.name(), width, locale);
        } finally {
          await context.close();
        }
      }
    }
  } finally {
    await browser.close();
  }
}

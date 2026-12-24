// A conversation archive from another device must clear both primary task surfaces.
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { mockApi, conversation, message } from './conversation-fixture.mjs';

const base = process.env.BASE_URL ?? 'http://127.0.0.1:5173';
for (const engine of [chromium, webkit]) {
  const browser = await engine.launch();
  try {
    const page = await browser.newPage({ locale: 'zh-CN', serviceWorkers: 'block' });
    page.setDefaultTimeout(5000);
    await page.addInitScript(() => {
      window.EventSource = class extends EventTarget {
        constructor() {
          super();
          window.emitChange = data => this.dispatchEvent(new MessageEvent('change', { data: JSON.stringify(data) }));
          queueMicrotask(() => this.onopen?.());
        }
        close() {}
      };
    });
    await mockApi(page);
    const task = {
      work_item_id: 'wi_arch', conversation_id: conversation.id, conversation_title: conversation.title,
      status: 'completed', title: '验收归档提醒', created_at: message.created_at, updated_at: message.created_at,
      latest_result_message_id: message.id, phase: { code: 'result_new', new_result: true, outstanding_inputs: 0 },
    };
    let archived = false;
    await page.route('**/api/work-items/continue', route => route.fulfill({ json: {
      sections: [{ key: 'new_results', items: archived ? [] : [task] }], attention: archived ? 0 : 1,
    } }));
    await page.route('**/api/conversations?*', route => route.fulfill({ json: {
      items: archived ? [] : [conversation], archived_count: Number(archived),
    } }));
    await page.goto(base + '/#/');
    const count = page.locator('.sidebar .tab-count');
    const row = page.locator('.return-view .work-item-row').filter({ hasText: task.title });
    await row.waitFor();
    assert.equal(await count.innerText(), '1');
    for (const action of ['archived', 'unarchived']) {
      archived = action === 'archived';
      await page.evaluate(data => window.emitChange(data), { kind: 'conversation', conversation_id: conversation.id, action });
      const state = archived ? 'detached' : 'visible';
      await row.waitFor({ state });
      await count.waitFor({ state });
    }
    assert.equal(await count.innerText(), '1');
    console.log('PASS', engine.name(), 'archive and restore refresh home and task badge');
  } finally { await browser.close(); }
}

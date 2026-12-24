import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { conversation, message, mockApi } from './conversation-fixture.mjs';
import { navigationAssets } from './iphone-navigation.mjs';
import { checkTaskDetail } from './task-detail-loading.mjs';

const base = process.env.BASE_URL ?? 'http://127.0.0.1:5173';
const task = {
  work_item_id: 'wi_first', title: '环境音确认', conversation_id: conversation.id,
  conversation_title: conversation.title, status: 'pending', created_at: message.created_at,
  updated_at: message.created_at, outstanding_inputs: 0, phase: { code: 'waiting_executor', outstanding_inputs: 0 },
};
for (const engine of [webkit, chromium]) {
  const browser = await engine.launch();
  try {
    for (const scenario of ['switch', 'early-close', 'chat-error', 'retry', 'mismatch', 'refresh', 'source', 'reply', 'cached-preview', 'timing']) {
      const page = await browser.newPage({
        viewport: { width: 390, height: 844 }, locale: 'zh-CN', hasTouch: true, serviceWorkers: 'block'
      });
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      await mockApi(page, {
        '/api/work-items/continue': { sections: [{ key: 'in_motion', items: [task] }], attention: 0 }
      });
      await page.goto(base + '/#/');
      const result = await page.evaluate(checkTaskDetail, {
        task, scenario, navigation: scenario === 'cached-preview' ? navigationAssets : undefined, ...(scenario === 'timing' ? { chatDelay: 3200, detailDelay: 650 } : {})
      });
      assert.deepEqual(errors, []);
      console.log('PASS', engine.name(), scenario, result);
      await page.close();
    }
  } finally { await browser.close(); }
}

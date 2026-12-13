// Regression: a slow task response must survive an unrelated conversation-list fetch on reload.
import assert from "node:assert/strict";
import { chromium, webkit } from "playwright";
import { conversation, message, mockApi } from "./conversation-fixture.mjs";

const base = process.env.BASE_URL ?? "http://127.0.0.1:5173";
for (const engine of [chromium, webkit]) {
  const browser = await engine.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, locale: "zh-CN", serviceWorkers: "block" });
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on("pageerror", e => errors.push(e.message));
    await mockApi(page);
    const task = {
      work_item_id: "wi_slow", title: "Slow task", status: "in_progress", conversation_id: conversation.id,
      conversation_title: conversation.title, created_at: message.created_at, updated_at: message.created_at,
      phase: { code: "executor_revoked", outstanding_inputs: 0 },
    };
    let release;
    const hold = new Promise(resolve => { release = resolve; });
    await page.route("**/api/work-items/continue", async route => {
      await hold;
      await route.fulfill({ json: { sections: [{ key: "needs_attention", items: [task] }], attention: 1 } });
    });
    const requested = page.waitForRequest("**/api/work-items/continue");
    await page.goto(base + "/#/");
    const row = page.locator('.sidebar .conv-item[href="#/c/' + conversation.id + '"]');
    await requested;
    await row.waitFor();
    release();
    await row.locator(".conv-work-pill").filter({hasText:"执行者已失去权限"}).waitFor();
    assert.deepEqual(errors, []);
    console.log("PASS", engine.name(), "delayed task status survives initial conversation load");
  } finally { await browser.close(); }
}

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
    await page.addInitScript(() => {
      window.EventSource = class extends EventTarget {
        constructor() {
          super();
          window.emitWork = () => this.dispatchEvent(new MessageEvent("change", { data: JSON.stringify({ kind: "work", action: "claimed" }) }));
          queueMicrotask(() => this.onopen?.());
        }
        close() {}
      };
    });
    await mockApi(page);
    const task = {
      work_item_id: "wi_slow", title: "Slow task", status: "in_progress", conversation_id: conversation.id,
      conversation_title: conversation.title, created_at: message.created_at, updated_at: message.created_at,
      phase: { code: "executor_revoked", outstanding_inputs: 0 },
    };
    let release;
    const hold = new Promise(resolve => { release = resolve; });
    let requests = 0, resolvedElsewhere = false;
    await page.route("**/api/work-items/continue", async route => {
      requests++;
      await hold;
      await route.fulfill({ json: resolvedElsewhere ? { sections: [], attention: 0 } : { sections: [{ key: "in_motion", items: [task] }], attention: 1 } });
    });
    const requested = page.waitForRequest("**/api/work-items/continue");
    await page.goto(base + "/#/");
    const row = page.locator('.sidebar .conv-item[href="#/c/' + conversation.id + '"]');
    await requested;
    await row.waitFor();
    await page.evaluate(() => {
      for (let i = 0; i < 8; i++) document.dispatchEvent(new Event("visibilitychange"));
    });
    await page.waitForTimeout(200);
    assert.equal(requests, 1, "one shared read for the sidebar and home");
    const trailing = page.waitForRequest("**/api/work-items/continue");
    release();
    await trailing;
    await row.locator(".conv-work-pill").filter({hasText:"执行者已失去权限"}).waitFor();
    await page.waitForTimeout(200);
    assert.equal(requests, 2, "one shared trailing refresh");
    // Switching lists during the SSE debounce window must not cancel the scheduled refresh.
    task.phase = { code: "running", claimed_at: message.created_at, outstanding_inputs: 0 };
    await page.evaluate(() => {
      window.emitWork();
      document.querySelector('.sidebar .list-tabs button[aria-label="任务"]').click();
    });
    await page.locator('.sidebar .work-list .work-item-row').filter({hasText:"已领取 · 进行中"}).waitFor({timeout:2000});
    assert.equal(requests, 3, "one scheduled refresh survives the tab switch");
    // The phone finished this work while the visible desktop was offline. No SSE or visibility event.
    await page.context().setOffline(true);
    resolvedElsewhere = true;
    const online = page.waitForRequest("**/api/work-items/continue", { timeout: 2500 });
    await page.context().setOffline(false);
    await online;
    await page.locator('.sidebar .work-list .work-item-row').waitFor({ state: 'detached' });
    assert.equal(requests, 4);
    assert.deepEqual(errors, []);
    console.log("PASS", engine.name(), "delayed task status survives initial conversation load");
  } finally { await browser.close(); }
}

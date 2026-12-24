// Simulated shared project with a person and an agent named 林默.
import assert from "node:assert/strict";
import { chromium, webkit } from "playwright";
import { mockApi, conversation, conversationResponses, prefix, list, message } from "./conversation-fixture.mjs";

const base = process.env.BASE_URL ?? "http://localhost:56123";
const button = (page, name) => page.getByRole("button", { name, exact: true });
const space = { id: 7, name: "研发协作组", role: "member", status: "active", members: [
  { user_id: 1, username: "mobile-reader" }, { user_id: 2, username: "林默" },
  { user_id: 3, username: "同事" }, { user_id: 4, username: "林默已离开", disabled: true },
] };
const agents = ["林默", "复核"].map((name, i) => ({
  name, token_id: "bot" + i, permissions: ["read", "execute_work"], has_access: true, owner_user_id: 3,
}));
const rows = [1, 2, 3].map(seq => ({ ...message, seq, id: "src" + seq, text: "依据" + seq, attachments: [] }));
rows[2].mentioned_members = [{ user_id: 1, username: "mobile-reader" }];
rows[2].mention_pending = true;
for (const [engine, width] of [[chromium, 1280], [webkit, 402], [webkit, 320]]) {
  const browser = await engine.launch();
  try {
    const p = await browser.newPage({ locale: "zh-CN", viewport: { width, height: 796 },
      isMobile: width < 500, hasTouch: width < 500, serviceWorkers: "block" });
    p.setDefaultTimeout(5000);
    const errors = [], attempts = [];
    p.on("pageerror", e => errors.push(e.message));
    await mockApi(p, { ...conversationResponses(conversation, rows, []),
      "/api/spaces": list([space]), "/api/spaces/7": space, [prefix + "/executors"]: { executors: agents },
    });
    await p.route(url => url.pathname === prefix + "/messages", route => {
      if (route.request().method() !== "POST") return route.fallback();
      const body = route.request().postDataJSON();
      attempts.push(body);
      if (attempts.length === 1) return route.fulfill({ status: 503, json: {} });
      return route.fulfill({ json: { ...message, seq: 4, id: "posted", text: body.text,
        client_message_id: body.client_message_id, attachments: [], source: { kind: "web", author_user_id: 1 } } });
    });
    // Receiving an ordinary message must not be necessary to retry a lost read receipt.
    let reads = 0;
    const receipt = "/api/messages/src3/mention-seen";
    await p.route(url => url.pathname === receipt, route => {
      assert.equal(route.request().method(), "POST");
      reads++;
      return route.fulfill({ status: reads === 1 ? 503 : 200, json: {} });
    });
    const recovered = p.waitForResponse(r => new URL(r.url()).pathname === receipt && r.ok());
    await p.goto(base + "/#/w/7/c/" + conversation.id);
    await recovered;
    assert.equal(reads, 2);
    const input = p.locator(".composer-box textarea");
    const menu = p.locator(".mention-menu");
    await input.focus();
    await input.evaluate(el => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(el, "粘贴 @林默");
      el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertFromPaste" }));
    });
    assert.equal(await menu.count(), 0);
    assert.equal(await p.locator(".member-notify").count(), 0);
    await input.fill("请复核@林默");
    await menu.getByText("成员 · 提醒").waitFor();
    await menu.getByText("同事的 AI · 派单").waitFor();
    assert.equal(await menu.getByRole("option").count(), 2);
    await input.press("ArrowDown");
    await input.press("Enter");
    await button(p, "取消派单").click();
    assert.equal(await p.locator(".member-notify").count(), 0);
    for (const n of [2, 1, 3]) {
      const row = p.locator("#msg-" + n);
      if (width < 500) await row.getByText("依据" + n).tap();
      else await row.hover();
      await button(row, "引用消息 #" + n).click();
    }
    if (width < 500) {
      assert.equal(await p.locator(".quote-chip").count(), 1);
      await button(p.locator(".quote-bar"), "另 2 条依据").tap();
    }
    await button(p, "移除引用 #1").click();
    await input.fill("请复核＠林默");
    await menu.locator(".member-option").click();
    assert.equal(await button(p, "取消派单").count(), 0);
    await button(p, "发送").click();
    await button(p, "重试原消息").waitFor();
    assert.equal(await input.inputValue(), "请复核");
    assert.equal(await p.locator(".quote-chip").count(), 2);
    assert.deepEqual(attempts[0].mention_user_ids, [2]);
    assert.deepEqual(attempts[0].mention_token_ids, []);
    assert.equal(attempts[0].reply_to_message_id, "src2");
    assert.deepEqual(attempts[0].reference_message_ids, ["src3"]);
    assert(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    await input.fill("新的草稿");
    await button(p, "重试原消息").click();
    await p.locator("#msg-4").waitFor();
    assert.deepEqual(attempts[1], attempts[0]);
    assert.equal(await p.locator(".quote-chip,.member-notify").count(), 0);
    assert.equal(await input.inputValue(), "新的草稿");
    assert.deepEqual(errors, []);
    console.log(engine.name(), width, "read retry, paste, same-name selection, removal, send retry and new draft passed");
  } finally {
    await browser.close();
  }
}

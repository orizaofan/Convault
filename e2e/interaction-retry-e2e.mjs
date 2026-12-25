// Run with BASE_URL pointing at a local preview. No real invitations, agents or accounts.
import assert from "node:assert/strict";
import { chromium, webkit } from "playwright";
import { mockApi, prefix, message, conversation, list } from "./conversation-fixture.mjs";

const base = process.env.BASE_URL || "http://127.0.0.1:5173";
const chat = base + "/#/c/" + conversation.id;
const task = {
  work_item_id: "wi_test", title: "复核", status: "in_progress", conversation_id: conversation.id,
  created_at: message.created_at, updated_at: message.created_at, phase: { code: "running" },
  executor: { name: "原执行者", token_id: "tok_first", has_webhook: true }, outstanding_inputs: 0,
};
const detail = {
  work_item: task, instructions: [], questions: [], results: [], materials: [], next_actions: [],
  not_yet_incorporated_seqs: [], runs: [],
};
const target = { token_id: "tok_second", name: "新校对员", presence: "connected", permissions: ["read", "execute_work"], has_access: true };
const quoted = {
  ...message, attachments: [], text: "资料",
  work: { work_item_id: task.work_item_id, kind: "result", material_ids: [], run_id: null },
};
const workRoutes = {
  [prefix + "/work-items"]: list([task]), [prefix + "/executors"]: { executors: [target] },
  "/api/work-items/wi_test/traces": list([]), "/api/work-items/wi_test": detail,
};

async function handoff(page, scenario) {
  await mockApi(page, workRoutes);
  await page.route("**" + prefix + "/messages?limit=*", r => r.fulfill({ json: list([quoted]) }));
  const calls = [];
  let current = task;
  await page.route("**/api/work-items/wi_test", r => r.fulfill({ json: { ...detail, work_item: current } }));
  await page.route("**/api/work-items/wi_test/*", r => {
    if (r.request().method() !== "POST") return r.fallback();
    const endpoint = r.request().url().split("/").pop();
    const body = r.request().postDataJSON();
    calls.push({ endpoint, body });
    if (endpoint === "inputs") {
      if (scenario === "input" && calls.length === 1) return r.abort("failed");
      return r.fulfill({ json: {} });
    }
    if (calls.length === 2) {
      if (scenario === "pending") current = { ...task, handoff_request: { to_token_id: target.token_id } };
      if (scenario === "lost") current = { ...task, executor: target };
      if (scenario === "conflict") current = { ...task, executor: { ...target, token_id: "tok_third" } };
      return r.fulfill({ status: 503, json: { detail: "交接服务忙" } });
    }
    return r.fulfill({ json: { switched_immediately: false } });
  });

  await page.goto(chat);
  await page.locator("#msg-1 .bubble").tap();
  await page.getByRole("button", { name: "消息 #1 的更多操作" }).click();
  await page.getByRole("menuitem", { name: "引用此消息" }).click();
  const editor = page.getByLabel("消息内容");
  const send = page.locator(".composer .send");
  await editor.fill("@");
  await page.getByRole("option", { name: /新校对员/ }).click();
  await page.locator(".assign-mode-toggle").click();
  await editor.fill("请新同事复核");
  await send.click();
  await page.locator(".dialog-confirm").click();
  await page.getByText(scenario === "input" ? /尚未收到派单回执/ : /补充已保存，交接未确认/).waitFor();
  if (scenario === "retry") {
    await page.reload();
    await page.locator(".assign-bar").waitFor();
    await page.locator(".assign-mode-toggle").waitFor();
  }
  await send.click();
  if (scenario === "conflict") {
    await page.getByText(/任务状态已变化/).waitFor();
    // The error banner can render before React restores the submitted text.
    await page.waitForFunction(() => document.querySelector(".composer-box textarea")?.value === "请新同事复核",
      undefined, { timeout: 3000 });
    assert.equal(await editor.inputValue(), "请新同事复核");
  } else {
    await page.getByText(scenario === "lost" ? /任务已改派给/ : /已发送补充并通知原设备交接/).waitFor();
    assert.equal(await editor.inputValue(), "");
  }
  const expected = scenario === "retry" ? ["inputs", "handoff-request", "handoff-request"]
    : scenario === "input" ? ["inputs", "inputs", "handoff-request"] : ["inputs", "handoff-request"];
  assert.deepEqual(calls.map(c => c.endpoint), expected);
  if (scenario === "input") assert.deepEqual(calls[0].body, calls[1].body);
  for (const call of calls.filter(c => c.endpoint === "handoff-request")) {
    assert.equal(call.body.executor_token_id, target.token_id);
  }
}

async function org(page) {
  await mockApi(page, {
    "/api/org-invites/A": { organization_id: 123, organization_name: "A 工作组", member_count: 2,
      max_members: 30, role: "member", expires_at: "2030-01-02T00:00:00Z" },
  });
  await page.route("**/api/org-invites/B", r => r.fulfill({ status: 503, json: { detail: "预览服务繁忙" } }));
  await page.goto(base + "/#/org-join/A");
  await page.getByText("A 工作组").waitFor();
  await page.evaluate(() => location.hash = "#/org-join/B");
  await page.getByText("预览服务繁忙").waitFor();
  assert.equal(await page.locator(".space-join-name").count(), 0);
  assert.equal(await page.getByRole("button", { name: "加入工作组织" }).count(), 0);
}

async function work(page, closed = false) {
  const item = closed ? { ...task, status: "completed", phase: { code: "delivered" } } : task;
  await mockApi(page, {
    ...workRoutes, [prefix + "/work-items"]: list([item]),
    "/api/work-items/wi_test": { ...detail, work_item: item },
  });
  const writes = [];
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  await page.route("**/api/work-items/wi_test/" + (closed ? "continue" : "inputs"), async r => {
    writes.push(r.request().postDataJSON());
    if (writes.length === 1) return r.abort("failed");
    await pending;
    return r.fulfill({ json: {} });
  });
  await page.goto(chat + "/w/wi_test");
  await page.getByRole("button", { name: closed ? "继续…" : "补充要求", exact: true }).click();
  const field = page.getByLabel(closed ? "后续要求" : "补充说明", { exact: true });
  await field.fill("第一条补充");
  await field.press("Control+Enter");
  await page.getByText(/未保存/).first().waitFor();
  await page.reload();
  await field.waitFor();
  const submit = page.locator(".work-actions button.primary");
  await submit.tap();
  await page.waitForFunction(() => document.querySelector(".work-actions button.primary")?.disabled);
  await field.fill("未发送的第二条补充");
  if (!closed) await page.getByText("记为已确认的决定").click();
  release();
  await page.waitForFunction(() => document.querySelector(".work-actions button.primary")?.disabled === false);
  assert.equal(writes.length, 2);
  assert.ok(writes[0].client_message_id);
  assert.deepEqual(writes[0], writes[1]);
  assert.equal(await field.inputValue(), "未发送的第二条补充");
  await page.reload();
  assert.equal(await field.inputValue(), "未发送的第二条补充");
  await submit.click();
  await field.waitFor({ state: "detached" });
  assert.notEqual(writes[2].client_message_id, writes[1].client_message_id);
  if (!closed) assert.equal(writes[2].kind, "decision");
}

async function changedStatus(page) {
  const closed = { ...task, status: "completed", phase: { code: "delivered" } };
  await mockApi(page, workRoutes);
  let current = closed;
  await page.route("**" + prefix + "/work-items*", r => r.fulfill({ json: list([current]) }));
  await page.route("**/api/work-items/wi_test", r => r.fulfill({ json: { ...detail, work_item: current } }));
  const writes = [];
  await page.route("**/api/work-items/wi_test/*", r => {
    if (r.request().method() !== "POST") return r.fallback();
    writes.push(r.request().url().split("/").pop());
    current = task;
    return r.abort("failed");
  });
  await page.goto(chat + "/w/wi_test");
  await page.getByRole("button", { name: "继续…", exact: true }).click();
  await page.getByLabel("后续要求", { exact: true }).fill("继续核对");
  const submit = page.locator(".work-actions button.primary");
  await submit.click();
  await page.getByText(/未保存/).first().waitFor();
  await page.reload();
  await page.getByLabel("补充说明", { exact: true }).waitFor();
  await submit.click();
  await page.getByText(/请核对已提交的内容/).waitFor();
  assert.deepEqual(writes, ["continue"]);
}

async function otherTab(page) {
  // A newer draft written in a second tab must survive the first tab's acknowledgement.
  const other = await page.context().newPage();
  const unknown = { ...task, phase: { code: "future_phase" } };
  for (const tab of [page, other]) {
    await mockApi(tab, {
      ...workRoutes, [prefix + "/work-items"]: list([unknown]),
      "/api/work-items/wi_test": { ...detail, work_item: unknown },
    });
  }
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  await page.route("**/api/work-items/wi_test/inputs", async r => {
    await pending;
    return r.fulfill({ json: {} });
  });
  const url = chat + "/w/wi_test";
  await page.goto(url);
  await page.getByRole("button", { name: "补充要求", exact: true }).click();
  const field = tab => tab.getByLabel("补充说明", { exact: true });
  await field(page).fill("先提交的要求");
  const posted = page.waitForRequest(r => r.method() === "POST" && r.url().endsWith("/inputs"));
  await page.locator(".work-actions button.primary").click();
  await posted;
  await other.goto(url);
  await field(other).fill("另一个标签页的草稿");
  release();
  await field(page).waitFor({ state: "detached" });
  await other.reload();
  assert.equal(await field(other).inputValue(), "另一个标签页的草稿");
  await other.close();
}

async function create(page) {
  await mockApi(page);
  const writes = [];
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  await page.route("**/api/conversations", async r => {
    if (r.request().method() !== "POST") return r.fallback();
    writes.push(r.request().postDataJSON());
    if (writes.length < 3) return r.abort("failed");
    await pending;
    return r.fulfill({ json: conversation });
  });
  await page.goto(base + "/#/new");
  const title = page.getByLabel("新会话名称");
  await title.fill("test");
  const submit = page.locator(".new-page-body .btn.primary");
  for (let i = 0; i < 2; i++) {
    await submit.click();
    await page.getByText(/创建失败/).waitFor();
  }
  assert.ok(writes[0].client_request_id);
  assert.deepEqual(writes[0], writes[1]);
  await page.getByText("设为私密会话").click();
  const posted = page.waitForRequest(r => r.method() === "POST" && r.url().endsWith("/api/conversations"));
  await submit.click();
  assert.equal(await title.isDisabled(), true);
  assert.equal(await page.locator(".new-conv-toggle input:enabled").count(), 0);
  const third = (await posted).postDataJSON();
  assert.notEqual(third.client_request_id, writes[1].client_request_id);
  assert.equal(third.private, true);
  await page.getByRole("link", { name: "离开页面" }).click();
  await page.waitForURL(base + "/#/");
  const response = page.waitForResponse(r => r.request().method() === "POST");
  release();
  await (await response).finished();
  await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  assert.equal(page.url(), base + "/#/");
}

for (const engine of [chromium, webkit]) {
  const browser = await engine.launch();
  try {
    const checks = { org, create, work, otherTab, changedStatus, continuation: page => work(page, true) };
    for (const scenario of ["retry", "lost", "pending", "input", "conflict"]) checks[scenario] = page => handoff(page, scenario);
    for (const [name, check] of Object.entries(checks)) {
      const context = await browser.newContext({
        viewport: { width: engine === webkit ? 402 : 1280, height: 874 },
        hasTouch: true, locale: "zh-CN", serviceWorkers: "block",
      });
      context.setDefaultTimeout(12000);
      const page = await context.newPage();
      try {
        await check(page);
        console.log("PASS", engine.name(), name);
      } catch (e) {
        console.error("FAIL", engine.name(), name, e);
        process.exitCode = 1;
      } finally {
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }
}

// Disposable local database only. Simulate an executor over the real MCP interface.
import assert from "node:assert/strict";
import { chromium, webkit } from "playwright";

const { BASE_URL: base, ADMIN_PASSWORD, PHONE_WIDTH, SHOTS } = process.env;
assert(ADMIN_PASSWORD && ["127.0.0.1", "localhost"].includes(new URL(base).hostname));
const stewardMode = process.env.TEST_COLLECTION_STEWARD === "1";
const width = Number(PHONE_WIDTH || 1280), phone = width < 600;
const browser = await (phone ? webkit : chromium).launch();
const p = await browser.newPage({ locale: "zh-CN", isMobile: phone, hasTouch: phone, serviceWorkers: "block",
  viewport: { width, height: phone ? 720 : 850 } });
p.setDefaultTimeout(6500);
const errors = [], created = [];
p.on("pageerror", e => errors.push(e.message));
let csrf, executor, configured;
const btn = (name, root = p) => root.getByRole("button", { name, exact: true });
async function api(path, data, method = data ? "POST" : "GET") {
  const r = await p.request.fetch(base + "/api/" + path, { method, data, headers: { "X-CSRF-Token": csrf } });
  assert(r.ok(), path + " " + r.status());
  return r.status() !== 204 && r.json();
}
async function tool(name, args) {
  const r = await fetch(base + "/mcp", { method: "POST", headers: { "Content-Type": "application/json",
    Accept: "application/json, text/event-stream", Authorization: "Bearer " + executor.token },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
  const res = (await r.json()).result;
  assert(!res.isError, name);
  return res.structuredContent;
}
async function menu(seq, label) {
  const row = p.locator("#msg-" + seq);
  if (phone) await row.locator(".bubble").first().tap();
  else await row.hover();
  await btn("消息 #" + seq + " 的更多操作", row).click();
  await p.getByRole("menuitem", { name: label, exact: true }).click();
}
async function layout(name) {
  await p.waitForTimeout(300); // let the modal finish entering before checking the viewport
  if (SHOTS) await p.screenshot({ path: SHOTS + "/" + name + width + ".png" });
  assert(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1 &&
    Array.from(document.querySelectorAll(".collect-review,.collect-bar,.result-item")).every(el => el.scrollWidth <= el.clientWidth + 1)));
}
try {
  await p.goto(base);
  await p.locator('input[autocomplete="username"]').fill("admin");
  await p.getByLabel("密码").fill(ADMIN_PASSWORD);
  await btn("登录").click();
  await p.locator(".sidebar").waitFor();
  csrf = (await p.context().cookies(base)).find(c => c.name.includes("cv_csrf")).value;
  const key = Date.now().toString(36);
  const label = process.env.SAMPLE_LABEL || key;
  for (const title of ["随手记录", "财务核对", "月报整理"]) {
    created.push((await api("conversations", {title})).id);
  }
  const [a,b,third] = created;
  const c = stewardMode ? b : third;
  const existing = stewardMode ? 1 : 0;
  const path = id => "conversations/" + id + "/messages";
  const files = [];
  for (const filename of ["私密记录.txt", "核对表" + label + ".txt"]) {
    const f = await api("conversations/" + a + "/uploads?filename=" + encodeURIComponent(filename), Buffer.from(filename));
    files.push(f.id);
  }
  await api(path(a), { text: "隐私备注", attachment_ids: files });
  const adjust = await api(path(b), { text: "扣除两笔跨月款 " + label });
  executor = await api("tokens", { name: "整理助手", conversation_ids: [c],
    permissions: ["read","append_messages","upload_attachments","execute_work"] });
  if (stewardMode) {
    const current = await api("steward");
    assert(!current.executor_token_id && !current.preferences && current.paused, "use a fresh, disposable database");
    await api("steward", {executor_token_id: executor.id, conversation_ids:[c], paused:true, preferences:"简洁分段"}, "PUT");
    configured = true;
  }
  const submit = () => btn(stewardMode ? "交给管家" : "开始整理");
  await p.goto(base + "/#/search?q=" + encodeURIComponent("核对表" + label));
  await btn("选材料").click();
  await p.locator(".collect-check").first().click();
  await layout("search");
  await p.locator(".search-input").fill("跨月款 " + label);
  await p.locator(".result-item").filter({hasText:"扣除两笔"}).locator(".collect-check").click();
  await p.reload();
  let archiveReads = 0;
  p.on("request", r => {
    const url = new URL(r.url());
    if (url.pathname === "/api/conversations" && url.searchParams.get("archived") === "include") archiveReads++;
  });
  await btn("已选 2 条材料").click();
  const d = p.locator(".collect-review");
  const selects = d.locator("select");
  if (!stewardMode) {
    await selects.first().selectOption(c);
    await selects.last().selectOption(executor.id);
    await d.locator("textarea").fill("请整理成月报");
  } else {
    await submit().waitFor();
    assert.equal(await d.locator("textarea").inputValue(), "");
    assert.equal(await selects.first().inputValue(),c);
    assert(!await selects.first().isVisible());
  }
  await d.locator("h2").click();
  await layout("review");
  assert.doesNotMatch(await d.innerText(), /私密记录|隐私备注/);
  await api("messages/" + adjust.id, {text:"扣除三笔跨月款", base_revision:0}, "PATCH");
  await submit().click();
  await d.getByText("扣除三笔跨月款").first().waitFor();
  await d.getByRole("alert").waitFor();
  assert.equal((await api(path(c))).items.length,existing);
  let attempts=0;
  await p.route("**/api/collections", async route=>{
    if (++attempts > 1) return route.continue();
    const r = await route.fetch();
    assert(r.ok());
    return route.abort("connectionreset");
  });
  await submit().click();
  await p.waitForFunction(() => document.querySelector(".collect-review [role=alert]")?.textContent?.includes("网络"));
  await submit().click();
  await d.waitFor({state:"detached"});
  const [card,task,...extra] = (await api(path(c))).items.slice(existing);
  assert.equal(extra.length,0);
  assert.equal(attempts,2);
  assert.equal(card.attachments.length,1);
  assert.doesNotMatch(card.text,/私密记录|隐私备注/);
  const claimed = await tool("claim_work_item",{ work_item_id:task.work.work_item_id,idempotency_key:key+"-claim" });
  assert.match(JSON.stringify(claimed.context.materials),/扣除三笔/);
  if(stewardMode) {
    assert.equal(claimed.context.steward_guidance.preferences, "简洁分段");
    assert.doesNotMatch(task.text,/简洁分段/);
  }
  const file = claimed.context.materials.find(m=>m.type==="attachment");
  assert.equal(file.inline_text,"核对表"+label+".txt");
  await tool("submit_work_result",{run_id:claimed.run_id,summary:"本月已剔除三笔跨月款",
    read_attachment_ids:[file.attachment_id],idempotency_key:key+"-result"});
  await p.locator("#msg-" + (3 + existing)).waitFor();
  await menu(3 + existing,"基于此稿继续整理");
  await p.goto(base+"/#/c/"+a);
  await api(path(a),{text:"又收到一笔冲销"});
  await menu(2,"加入材料");
  await btn("前稿 + 1 条").click();
  if (!stewardMode) await selects.last().selectOption(executor.id);
  await submit().waitFor();
  await layout("follow");
  assert.equal(await selects.first().inputValue(),c);
  await submit().click();
  await d.waitFor({state:"detached"});
  const out=(await api(path(c))).items.slice(existing);
  assert.equal(out.length,5);
  assert.equal(out[3].forward.previous,true);
  assert.deepEqual(out[3].forward.entries.map(e=>e.text),["本月已剔除三笔跨月款","又收到一笔冲销"]);
  assert.equal(await p.locator(".collect-bar").count(),0);
  const second = await tool("claim_work_item", {work_item_id:out[4].work.work_item_id,idempotency_key:key+"-next"});
  assert.match(second.context.instructions[0].text,/更新稿/);
  assert.match(JSON.stringify(second.context.materials),/本月已剔除三笔跨月款/);
  if (stewardMode) assert.equal(second.context.steward_guidance.preferences, "简洁分段");
  const full = "更新稿：剔除三笔跨月款，另列一笔冲销。\n\n" + "这段仅在完整稿中出现。".repeat(35);
  await tool("submit_work_result", { run_id:second.run_id,summary:full,changes:"新增一笔冲销。",
    idempotency_key:key+"-updated"});
  const updated = p.locator("#msg-"+(6+existing));
  await updated.getByText("新增一笔冲销。").waitFor();
  assert.equal(await updated.getByText(/更新稿：剔除三笔/).count(),0);
  await layout("changes");
  await btn("查看完整稿",updated).click();
  await updated.getByText(/更新稿：剔除三笔/).first().waitFor();
  await btn("收起",updated).click();
  await updated.getByText("新增一笔冲销。").waitFor();
  const saved=(await api(path(c))).items.slice(existing);
  assert.equal(saved[2].text,"本月已剔除三笔跨月款");
  assert.notEqual(saved[2].work.work_item_id,saved[5].work.work_item_id);
  assert.equal(saved[5].work.kind,"result");
  assert.equal(saved[5].text,full);
  assert.equal(saved[3].forward.entries[0].source_message_id,saved[2].id);
  // A legacy executor returning an old figure without a file receipt must not put it in the preview.
  const items = [{message_id:saved[5].id},{message_id:card.id,attachment_id:file.attachment_id}];
  const preview = await api("collections/preview",{items});
  const viewers = await api("conversations/"+c+"/visibility");
  await api("collections",{items,previous:true,target_conversation_id:c,client_id:key+"-legacy",
    snapshot:preview.snapshot,viewer_ids:viewers.agents.map(a=>a.token_id),executor_token_id:executor.id});
  const lastTask = (await api(path(c))).items.at(-1);
  const old = await tool("claim_work_item",{work_item_id:lastTask.work.work_item_id,idempotency_key:key+"-old"});
  const provisional = await tool("submit_work_result",{run_id:old.run_id,summary:"旧金额 3164 元",
    idempotency_key:key+"-provisional"});
  const row = p.locator("#msg-"+provisional.seq);
  await btn("查看暂稿",row).waitFor();
  assert.match(await row.innerText(),/未确认读到正文/);
  assert((await row.innerText()).includes(file.original_name));
  assert.doesNotMatch(await row.innerText(),/3164|私密记录|以下仅为/);
  await row.evaluate(el => el.scrollIntoView({block:"center",behavior:"instant"}));
  await layout("unconfirmed");
  await btn("查看暂稿",row).click();
  await row.getByText(/旧金额 3164/).first().waitFor();
  assert.deepEqual(errors,[]);
  if (stewardMode) assert.equal(archiveReads,0);
  console.log(width,stewardMode ? "Steward without typing" : "manual","search, isolated file, revised source, lost receipt, MCP, previous draft and additions passed");
} catch(e) {
  if(SHOTS) await p.screenshot({path:SHOTS+"/error"+width+".png"});
  throw e;
} finally {
  try {
    if(configured) await api("steward",{paused:true}, "PUT");
    if(executor) await api("tokens/"+executor.id,null,"DELETE");
    for(const id of created) await api("conversations/"+id,null,"DELETE");
  } finally { await browser.close(); }
}

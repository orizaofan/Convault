// Answering an executor's question in the conversation (2026-11-14), in English, synthetic data:
// - three ways in (the question message, the task strip, the task inspector) bind the same single composer;
//   the inspector has no second answer form;
// - a file uploaded while answering goes with the answer (no separate message first);
// - a question replaced while you type is refused on send (409): text, files and sources kept, offer to
//   rebind to the newer question; an old question reads answered / replaced;
// - drafts are never overwritten: a message being written is set aside and comes back after the answer; an
//   older unsent answer from the task panel is brought in, or (meeting typed text) used / appended / kept;
// - a failed submission (network) keeps everything; the retry sends one answer, not two.
// Executors are scripts calling the MCP tools (simulated). Synthetic data; cleans up.
//   BASE_URL=... ADMIN_PASSWORD=... [SHOTS_DIR=...] node answer-e2e.mjs
import { chromium } from "playwright";
import crypto from "node:crypto";

const BASE = process.env.BASE_URL ?? "http://127.0.0.1:8080";
const PASSWORD = process.env.ADMIN_PASSWORD;
const SHOTS = process.env.SHOTS_DIR;
const STAMP = "Q" + crypto.randomBytes(3).toString("hex").toUpperCase();
let step = 0;
const ok = (msg) => console.log(`✓ ${++step}. ${msg}`);
function assert(c, msg) {
  if (!c) throw new Error(`ASSERTION FAILED: ${msg}`);
}
const shot = async (p, name) => SHOTS && p.screenshot({ path: `${SHOTS}/${name}.png` });
const key = () => "k-" + crypto.randomBytes(8).toString("hex");
let rpc = 0;
async function mcp(token, name, args = {}) {
  const r = await fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpc, method: "tools/call", params: { name, arguments: args } }),
  });
  const res = (await r.json()).result;
  if (res.isError) throw new Error(`${name}: ${res.content.map((c) => c.text).join(" ")}`);
  return res.structuredContent;
}

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: "en-US" });
const page = await context.newPage();
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
await page.goto(BASE);
await page.locator('input[autocomplete="username"]').fill(process.env.ADMIN_USERNAME ?? "admin");
await page.getByLabel("Password").fill(PASSWORD);
await page.getByRole("button", { name: "Sign in" }).click();
await page.locator(".sidebar").waitFor();
const csrf = async () => (await context.cookies(BASE)).find((x) => /cv_csrf/.test(x.name))?.value ?? "";
const json = async (method, path, data) => {
  const r = await page.request.fetch(`${BASE}${path}`, { method, data, headers: { "X-CSRF-Token": await csrf() } });
  if (!r.ok()) throw new Error(`${method} ${path}: ${r.status()} ${await r.text()}`);
  return r.json();
};
const EXECUTOR = ["read", "append_messages", "upload_attachments", "execute_work"];
const cleanup = { convs: [], tokens: [] };
try {
  const t = await json("POST", "/api/tokens", { name: `Agent ${STAMP} (simulated)`, conversation_ids: [], permissions: EXECUTOR, expires_in_days: 1 });
  cleanup.tokens.push(t.id);
  const conv = await json("POST", "/api/conversations", { title: `Answers ${STAMP}` });
  cleanup.convs.push(conv.id);
  const note = await json("POST", `/api/conversations/${conv.id}/messages`, { text: `Context note ${STAMP}` });
  const task = async (title) => (await json("POST", `/api/conversations/${conv.id}/work-items`, { title: `${title} ${STAMP}`, instructions: "Do it.", material_ids: [], executor_token_id: t.id })).work_item.work_item_id;
  const ask = async (wid, q) => {
    const c = await mcp(t.token, "claim_work_item", { work_item_id: wid, idempotency_key: key() });
    await mcp(t.token, "request_user_input", { run_id: c.run_id, question: q, idempotency_key: key() });
  };
  const box = page.getByLabel("Message", { exact: true });
  const bar = page.locator(".reply-bar");
  const answers = async (wid) => (await json("GET", `/api/conversations/${conv.id}/messages`)).items.filter((m) => m.work?.work_item_id === wid && m.work.kind === "answer");

  // ------------------------------------------------------------ 1. three ways in, one composer
  const w1 = await task("Audience");
  await ask(w1, `Internal review or public release? ${STAMP}`);
  await page.goto(`${BASE}/#/c/${conv.id}`);
  await page.getByRole("button", { name: "Reply to this question" }).click();
  await bar.getByText("Internal review or public release?").waitFor();
  assert(await page.evaluate(() => document.activeElement?.getAttribute("aria-label") === "Message"), "the main composer has focus");
  await bar.getByRole("button", { name: "Cancel reply (the draft is kept)" }).click();
  // the task strip
  await page.locator(".work-strip .work-card", { hasText: `Audience ${STAMP}` }).click();
  await bar.waitFor();
  await bar.getByRole("button", { name: "Cancel reply (the draft is kept)" }).click();
  // the inspector: status, question and one action; no second answer box
  await page.goto(`${BASE}/#/c/${conv.id}/w/${w1}`);
  const panel = page.locator(".work-panel");
  await panel.getByRole("button", { name: "Answer in conversation" }).waitFor();
  assert(!(await panel.locator("textarea").count()), "the inspector has no answer form");
  await shot(page, "answer-1-inspector");
  await panel.getByRole("button", { name: "Answer in conversation" }).click();
  await bar.waitFor();
  assert((await page.locator("textarea").count()) === 1, "one composer on the page");
  ok("question message, task strip and inspector all bind the same main composer; the inspector has no answer form");

  // ------------------------------------------------------------ 2. a file uploaded in the answer flow
  await box.fill(`Internal review only ${STAMP}`);
  await page.locator('input[type="file"]').first().setInputFiles({ name: "audience.txt", mimeType: "text/plain", buffer: Buffer.from("internal reviewers: 5\n") });
  await page.locator(".pending.done", { hasText: "audience.txt" }).waitFor();
  await shot(page, "answer-2-with-file");
  await page.getByRole("button", { name: "Send answer" }).click();
  await bar.waitFor({ state: "detached" });
  const a1 = await answers(w1);
  assert(a1.length === 1 && a1[0].attachments.map((x) => x.original_name).join() === "audience.txt", `one answer carrying the file: ${JSON.stringify(a1.map((m) => m.attachments.map((x) => x.original_name)))}`);
  const c1 = await mcp(t.token, "claim_work_item", { work_item_id: w1, idempotency_key: key() });
  const mats = (await mcp(t.token, "get_work_item", { work_item_id: w1 })).materials;
  assert(mats.some((m) => m.type === "attachment" && m.original_name === "audience.txt"), "the executor gets the file as material");
  await page.locator(".question-state", { hasText: "Answered" }).first().waitFor();
  ok("a file uploaded while answering is attached to the answer itself and reaches the executor; the question reads Answered");

  // ------------------------------------------------------------ 3. replaced while typing: refused, kept, rebind
  await mcp(t.token, "request_user_input", { run_id: c1.run_id, question: `Which date? ${STAMP}`, idempotency_key: key() });
  await page.reload();
  await page.getByRole("button", { name: "Reply to this question" }).click();
  await box.fill(`Friday ${STAMP}`);
  // Meanwhile the executor gets its answer elsewhere and asks a newer question.
  await json("POST", `/api/work-items/${w1}/inputs`, { kind: "answer", text: "answered on another device" });
  const c2 = await mcp(t.token, "claim_work_item", { work_item_id: w1, idempotency_key: key() });
  await mcp(t.token, "request_user_input", { run_id: c2.run_id, question: `Which time zone? ${STAMP}`, idempotency_key: key() });
  const before = (await answers(w1)).length;
  await page.getByRole("button", { name: "Send answer" }).click();
  await bar.getByText(/newer question|already been answered/).waitFor();
  assert((await box.inputValue()) === `Friday ${STAMP}` && (await answers(w1)).length === before, "refused: nothing saved, the text is kept");
  await shot(page, "answer-3-superseded");
  await bar.getByRole("button", { name: /Reply to question #\d+ instead/ }).click();
  await bar.getByText("Which time zone?").waitFor();
  assert((await box.inputValue()) === `Friday ${STAMP}`, "rechecking the replacement keeps the draft");
  assert((await answers(w1)).length === before, "switching questions never submits the old draft");
  await box.fill(`UTC+8 ${STAMP}`);
  await page.getByRole("button", { name: "Send answer" }).click();
  await bar.waitFor({ state: "detached" });
  assert((await answers(w1)).filter((m) => m.text === `UTC+8 ${STAMP}`).length === 1, "the rebound answer is saved once");
  await page.locator(".question-state", { hasText: /Replaced by a newer question|Answered/ }).first().waitFor();
  ok("a question replaced while typing: refused with the text kept, rebound to the newer question in one click, saved once");

  // ------------------------------------------------------------ 4. drafts are never overwritten
  const w2 = await task("Draft conflict");
  await ask(w2, `Colour scheme? ${STAMP}`);
  const panelKey = `convault.draft.u${(await json("GET","/api/auth/me")).user_id}.task:${w2}`;
  const setPanelDraft = (text) => page.evaluate(([k, t]) => localStorage.setItem(k, JSON.stringify({ at: Date.now(), v: { text: t, decision: false } })), [panelKey, text]);
  await setPanelDraft(`Blue, from the panel ${STAMP}`);
  await page.reload();
  // (a) A message being written is set aside, the old panel answer comes in, nothing is lost.
  await box.fill(`An unrelated message ${STAMP}`);
  await page.locator(".msg", { hasText: `Colour scheme? ${STAMP}` }).getByRole("button", { name: "Reply to this question" }).click();
  await bar.getByText(/The message you were writing has been set aside/).waitFor();
  assert((await box.inputValue()) === `Blue, from the panel ${STAMP}`, "the old panel answer is brought in");
  // (b) An answer already typed meets an old panel draft: a choice, never an overwrite.
  await box.fill(`Green, typed here ${STAMP}`);
  await setPanelDraft(`Red, older ${STAMP}`);
  await page.locator(".msg", { hasText: `Colour scheme? ${STAMP}` }).getByRole("button", { name: "Reply to this question" }).click();
  await bar.getByText("There is an unsent answer from the task panel:").waitFor();
  assert((await box.inputValue()) === `Green, typed here ${STAMP}`, "the typed answer is not overwritten");
  await bar.getByRole("button", { name: "Append it" }).click();
  const merged = await box.inputValue();
  assert(merged.startsWith(`Green, typed here ${STAMP}`) && merged.endsWith(`Red, older ${STAMP}`), `appended: ${merged}`);
  assert(!(await page.evaluate(k => localStorage.getItem(k), panelKey)), "the panel draft is consumed once used");
  ok("drafts are never overwritten: a message being written is set aside; an older panel answer is brought in, or (meeting typed text) appended on request");

  // ------------------------------------------------------------ 5. failure keeps everything; the retry sends once
  // (a) Nothing reaches the server: kept, nothing saved.
  await page.route("**/api/work-items/*/inputs", (route) => route.abort("connectionreset"));
  await page.getByRole("button", { name: "Send answer" }).click();
  await page.getByText(/Answer unconfirmed/).waitFor();
  assert((await box.inputValue()) === merged && (await bar.count()) && (await answers(w2)).length === 0, "failed: text and binding kept, nothing saved");
  await page.unroute("**/api/work-items/*/inputs");
  // (b) The server saves it but the response is lost: the retry (same key) returns that answer, no second one.
  let lostOnce = false;
  await page.route("**/api/work-items/*/inputs", async (route) => {
    if (lostOnce) return route.continue();
    lostOnce = true;
    await route.fetch(); // reaches the server and is saved
    await route.abort("connectionreset"); // the page never hears back
  });
  await page.getByRole("button", { name: "Send answer" }).click();
  await page.getByText(/Answer unconfirmed/).waitFor();
  assert((await answers(w2)).length === 1 && (await box.inputValue()) === merged, "saved on the server; the page still holds the text");
  await page.getByRole("button", { name: "Send answer" }).click();
  await bar.waitFor({ state: "detached" });
  await page.unroute("**/api/work-items/*/inputs");
  assert((await answers(w2)).length === 1, "the retry replayed the saved answer: still exactly one");
  assert((await box.inputValue()) === `An unrelated message ${STAMP}`, "the set-aside message is back in the composer");
  ok("a failed submission keeps text and binding; after a lost response the retry returns the saved answer, never a second one; the set-aside message comes back");

  assert(!errors.length, `no page errors: ${errors.join("; ")}`);
  console.log(`ALL ${step} CHECKS PASSED`);
} finally {
  for (const id of cleanup.convs) await json("DELETE", `/api/conversations/${id}`).catch(() => {});
  for (const id of cleanup.tokens) await json("DELETE", `/api/tokens/${id}`).catch(() => {});
  console.log(`cleanup: deleted ${cleanup.convs.length} test conversation(s), revoked ${cleanup.tokens.length} temporary token(s)`);
  await browser.close();
}

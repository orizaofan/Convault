// Unsent work survives a reload (QA report 2026-11-14), in English, with synthetic data:
// - the composer's draft comes back after a reload; sending clears it for good;
// - an uploaded, unsent file comes back ready to send; an upload cut off by the reload is listed with
//   "Choose again", and choosing the same file finishes it;
// - an answer written in the conversation (bound to its question) and the message picked as its source
//   come back after a reload; sending delivers one answer and clears both;
// - an executor revoked mid-attempt reads "Executor access ended" at once (its lease still runs), with
//   "Change executor";
// - signing out leaves no draft in the browser.
// Executors are scripts calling the MCP tools. Synthetic data; cleans up.
//   BASE_URL=... ADMIN_PASSWORD=... [SHOTS_DIR=...] node drafts-e2e.mjs
import { chromium } from "playwright";
import crypto from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const BASE = process.env.BASE_URL ?? "http://127.0.0.1:8080";
const PASSWORD = process.env.ADMIN_PASSWORD;
const SHOTS = process.env.SHOTS_DIR;
const STAMP = "D" + crypto.randomBytes(3).toString("hex").toUpperCase();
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
  if (r.status !== 200) return { status: r.status };
  const res = (await r.json()).result;
  if (res.isError) throw new Error(`${name}: ${res.content.map((c) => c.text).join(" ")}`);
  return res.structuredContent;
}

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1360, height: 880 }, locale: "en-US" });
const page = await context.newPage();
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
await page.goto(BASE);
await page.getByLabel("Username").fill(process.env.ADMIN_USERNAME ?? "admin");
await page.getByLabel("Password").fill(PASSWORD);
await page.getByRole("button", { name: "Sign in" }).click();
await page.locator(".sidebar").waitFor();
const csrf = async () => (await context.cookies(BASE)).find((x) => x.name === "__Host-cv_csrf" || x.name === "cv_csrf")?.value ?? "";
const json = async (method, path, data) => {
  const r = await page.request.fetch(`${BASE}${path}`, { method, data, headers: { "X-CSRF-Token": await csrf() } });
  if (!r.ok()) throw new Error(`${method} ${path}: ${r.status()} ${await r.text()}`);
  return r.json();
};
const stored = () => page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith("convault.draft.")));

const EXECUTOR = ["read", "append_messages", "upload_attachments", "execute_work"];
const cleanup = { convs: [], tokens: [] };
const uploadDir = await mkdtemp(join(tmpdir(), "convault-upload-"));
try {
  const conv = await json("POST", "/api/conversations", { title: `Drafts ${STAMP}` });
  cleanup.convs.push(conv.id);
  const note = await json("POST", `/api/conversations/${conv.id}/messages`, { text: `Source figures ${STAMP}` });

  // ------------------------------------------------------------ 1. the composer
  await page.goto(`${BASE}/#/c/${conv.id}`);
  const box = page.getByLabel("Message", { exact: true });
  const long = `Unsent draft ${STAMP}\n` + "a long paragraph of unsent work. ".repeat(300);
  await box.fill(long);
  await page.reload();
  await box.waitFor();
  assert((await box.inputValue()) === long, "the draft is back after a reload");
  assert(await page.getByRole("button", { name: "Send" }).isEnabled(), "and can be sent");
  await page.getByRole("button", { name: "Send" }).click();
  await page.locator(".msg[id]", { hasText: `Unsent draft ${STAMP}` }).waitFor();
  await page.reload();
  await box.waitFor();
  assert((await box.inputValue()) === "", "sent: nothing comes back");
  ok("composer: a 10 kB draft survives a reload; once sent it is gone");

  // ------------------------------------------------------------ 2. uploads
  const fileInput = page.locator('input[type="file"]').first();
  await box.fill(`With files ${STAMP}`);
  await fileInput.setInputFiles({ name: "done.txt", mimeType: "text/plain", buffer: Buffer.from(`uploaded ${STAMP}\n`) });
  await page.locator(".pending.done", { hasText: "done.txt" }).waitFor();
  // The next upload cannot reach the server: the reload cuts it off.
  const cut = { name: "cut.txt", mimeType: "text/plain", buffer: Buffer.from(`interrupted ${STAMP}\n`.repeat(50)) };
  // Re-select the same file. Two in-memory payloads get different lastModified timestamps.
  const originalFile = join(uploadDir, cut.name);
  await writeFile(originalFile, cut.buffer);
  await page.route("**/api/upload-sessions/*/chunks/*", (route) => route.abort("connectionreset"));
  await fileInput.setInputFiles(originalFile);
  await page.locator(".pending", { hasText: "cut.txt" }).waitFor();
  await page.waitForTimeout(600);
  await page.reload();
  await box.waitFor();
  await page.unroute("**/api/upload-sessions/*/chunks/*");
  const done = page.locator(".pending.done", { hasText: "done.txt" });
  await done.waitFor();
  const cutRow = page.locator(".pending", { hasText: "cut.txt" });
  await cutRow.getByText(/reloaded before this finished uploading/).waitFor();
  await cutRow.getByRole("button", { name: "Choose again" }).waitFor();
  await page.getByText("An attachment did not finish uploading; choose it again or remove it").waitFor();
  assert((await box.inputValue()) === `With files ${STAMP}`, "the text with them is back too");
  await shot(page, "drafts-1-uploads-restored");
  await fileInput.setInputFiles(originalFile);
  await page.locator(".pending.done", { hasText: "cut.txt" }).waitFor();
  assert((await page.locator(".pending", { hasText: "cut.txt" }).count()) === 1, "the re-chosen file replaces its entry");
  await page.getByRole("button", { name: "Send" }).click();
  // The optimistic bubble has no id. Only a committed message can be verified via GET.
  const sent = page.locator(".msg[id]", { hasText: `With files ${STAMP}` });
  await sent.waitFor();
  const items = (await json("GET", `/api/conversations/${conv.id}/messages`)).items;
  const m = items.find((x) => x.text === `With files ${STAMP}`);
  assert(m && m.attachments.map((a) => a.original_name).sort().join() === "cut.txt,done.txt", `both files sent: ${JSON.stringify(m?.attachments.map((a) => a.original_name))}`);
  await page.reload();
  await box.waitFor();
  assert(!(await page.locator(".pending").count()), "sent: the queue is empty after a reload");
  ok("uploads: an uploaded file comes back ready to send; a cut-off one says Choose again and finishes when chosen; both are sent");

  // ------------------------------------------------------------ 3. a task answer and its material
  const tok = async (name) => {
    const t = await json("POST", "/api/tokens", { name: `${name} ${STAMP} (temporary)`, conversation_ids: [], permissions: EXECUTOR, expires_in_days: 1 });
    cleanup.tokens.push(t.id);
    return t;
  };
  const a = await tok("Agent A");
  const wid = (await json("POST", `/api/conversations/${conv.id}/work-items`, { title: `Summary ${STAMP}`, instructions: "Summarise the figures.", material_ids: [], executor_token_id: a.id })).work_item.work_item_id;
  const c1 = await mcp(a.token, "claim_work_item", { work_item_id: wid, idempotency_key: key() });
  await mcp(a.token, "request_user_input", { run_id: c1.run_id, question: "Which quarter?", idempotency_key: key() });
  // Answers are written in the conversation's composer, bound to the question (2026-11-14).
  await page.goto(`${BASE}/#/c/${conv.id}`);
  const panel = page.locator(".work-panel");
  await page.getByRole("button", { name: "Reply to this question" }).click();
  const bar = page.locator(".reply-bar");
  await bar.getByText(/Replying to .* · question #/).waitFor();
  await box.fill(`Q3, see the figures ${STAMP}`);
  const src = page.locator(`#msg-${note.seq}`);
  await src.hover();
  await src.getByRole("button", { name: `More actions for message #${note.seq}` }).click();
  await page.getByRole("menuitem", { name: "Add to a task…" }).click();
  await bar.getByRole("button", { name: `Remove material #${note.seq}` }).waitFor();
  assert(!(await panel.count()), "adding a source while answering opens nothing else");
  await page.reload();
  await box.waitFor();
  assert((await box.inputValue()) === `Q3, see the figures ${STAMP}`, "the answer is back");
  await bar.getByText(/Replying to .* · question #/).waitFor();
  assert((await bar.innerText()).includes(`Source figures ${STAMP}`), "the question binding and the picked source are back");
  await shot(page, "drafts-2-task-restored");
  await page.getByRole("button", { name: "Send answer" }).click();
  await page.locator(".msg[id]", { hasText: `Q3, see the figures ${STAMP}` }).waitFor();
  await bar.waitFor({ state: "detached" });
  const c2 = await mcp(a.token, "claim_work_item", { work_item_id: wid, idempotency_key: key() });
  const got = c2.context.instructions.filter((i) => i.kind === "answer");
  assert(got.length === 1 && got[0].text === `Q3, see the figures ${STAMP}`, "the executor receives the one answer");
  const ans = (await json("GET", `/api/conversations/${conv.id}/messages`)).items.find((x) => x.text === `Q3, see the figures ${STAMP}`);
  assert(ans?.work?.material_ids?.includes(note.id), `the source went with it: ${JSON.stringify(ans?.work)}`);
  await page.reload();
  await box.waitFor();
  assert((await box.inputValue()) === "" && !(await bar.count()), "sent: the text, the binding and the sources do not come back");
  ok("answer in the conversation: the text, the question binding and the picked source survive a reload; sent once, then cleared");

  // ------------------------------------------------------------ 4. revoked executor mid-attempt
  await mcp(a.token, "report_work_progress", { run_id: c2.run_id, note: "halfway", lease_seconds: 600 });
  await page.goto(`${BASE}/#/c/${conv.id}/w/${wid}`);
  await panel.locator(".work-title-row .work-status", { hasText: "In progress" }).waitFor();
  await json("DELETE", `/api/tokens/${a.id}`);
  assert((await mcp(a.token, "report_work_progress", { run_id: c2.run_id })).status === 401, "revoked: refused");
  await page.reload();
  await panel.locator(".work-title-row .work-status", { hasText: "Executor access ended" }).waitFor();
  await panel.locator(".progress-trigger").click();
  const pt = await panel.innerText();
  assert(/Access for .* was revoked or has expired, so it cannot continue/.test(pt) && !/is working on it|In progress/.test(pt.split("\n").slice(0, 6).join(" ")), pt.slice(0, 600));
  await panel.getByRole("button", { name: /Change executor/ }).first().waitFor();
  await shot(page, "drafts-3-revoked");
  ok("an executor revoked mid-attempt reads Executor access ended at once (lease not expired), with Change executor");

  // ------------------------------------------------------------ 5. signing out
  await page.goto(`${BASE}/#/c/${conv.id}`);
  await box.fill(`left behind ${STAMP}`);
  assert((await stored()).length >= 1, "a draft is stored");
  await page.getByRole("button", { name: /^Account:/ }).click();
  await page.getByRole("menuitem", { name: /Sign out/ }).click();
  const dlg = page.getByRole("alertdialog");
  if (await dlg.count()) await dlg.getByRole("button", { name: /Sign out anyway/ }).click();
  await page.getByRole("button", { name: "Sign in" }).waitFor();
  assert((await stored()).length === 0, `signed out: no drafts left (${await stored()})`);
  await page.getByLabel("Username").fill(process.env.ADMIN_USERNAME ?? "admin");
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.locator(".sidebar").waitFor();
  await page.goto(`${BASE}/#/c/${conv.id}`);
  await box.waitFor();
  assert((await box.inputValue()) === "", "signed in again in the same tab: the draft is not back");
  ok("signing out removes every stored draft, also from the open tab");
  assert(!errors.length, `no page errors: ${errors.join("; ")}`);
  console.log(`ALL ${step} CHECKS PASSED`);
} finally {
  await rm(uploadDir, { recursive: true, force: true });
  for (const id of cleanup.convs) await json("DELETE", `/api/conversations/${id}`).catch(() => {});
  for (const id of cleanup.tokens) await json("DELETE", `/api/tokens/${id}`).catch(() => {});
  console.log(`cleanup: deleted ${cleanup.convs.length} test conversation(s), revoked ${cleanup.tokens.length} temporary token(s)`);
  await browser.close();
}

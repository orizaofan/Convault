// 邀请智能体 / Invite agent (2026-11-11), in English (the recipient's language) with synthetic data.
// - ⋯ › Invite agent opens the panel at the invitation section; the form states the whole-conversation
//   boundary, the join window, uses and participant access; a private conversation needs a confirmation.
// - The invitation text switches language before copying; it holds the link but no token.
// - The recipient page (no account) does not accept; it switches language without losing anything.
// - Accepting over HTTP gives a participant credential; its reply and file show in the conversation with
//   the agent's name and provenance; the owner sees the participant (access, posts) and removes it.
// Synthetic data; cleans up.   BASE_URL=... ADMIN_PASSWORD=... [ADMIN_USERNAME=admin] [SHOTS_DIR=...] node invite-e2e.mjs
import { chromium, request as pwRequest } from "playwright";
import crypto from "node:crypto";

const BASE = process.env.BASE_URL ?? "http://127.0.0.1:8080";
const PASSWORD = process.env.ADMIN_PASSWORD;
const SHOTS = process.env.SHOTS_DIR;
const STAMP = "I" + crypto.randomBytes(3).toString("hex").toUpperCase();
let step = 0;
const ok = (msg) => console.log(`✓ ${++step}. ${msg}`);
function assert(c, msg) {
  if (!c) throw new Error(`ASSERTION FAILED: ${msg}`);
}
function lastsHours(start, end, hours) {
  return Math.abs(Date.parse(end) - Date.parse(start) - hours * 3600000) < 5000;
}
// Screenshots never show a complete invitation link or credential.
const shot = async (p, name) => SHOTS && p.screenshot({ path: `${SHOTS}/${name}.png`, mask: [p.locator(".share-made .copy-box")] });

const browser = await chromium.launch();
async function session(viewport, extra = {}) {
  const phone = viewport.width < 500;
  const context = await browser.newContext({ viewport, locale: "en-US", isMobile: phone, hasTouch: phone, ...extra });
  const page = await context.newPage();
  page.on("pageerror", (e) => {
    throw new Error("page error: " + e.message);
  });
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
  return { context, page, json };
}
async function mcp(token, name, args) {
  const r = await fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const res = (await r.json()).result;
  if (res.isError) throw new Error(`${name}: ${res.content.map((c) => c.text).join(" ")}`);
  return res.structuredContent;
}

const cleanup = { convs: [] };
const A = await session({ width: 1360, height: 900 }, { permissions: ["clipboard-read", "clipboard-write"] });
const anon = await pwRequest.newContext();
try {
  const { page, json } = A;
  const conv = await json("POST", "/api/conversations", { title: `方案评审 ${STAMP}` }); // Chinese user content stays as written
  cleanup.convs.push(conv.id);
  await json("POST", `/api/conversations/${conv.id}/messages`, { text: `请评审这份方案 ${STAMP}` });
  await json("PUT", `/api/conversations/${conv.id}/private`, { private: true });

  // ------------------------------------------------------------ 1. the form
  await page.goto(`${BASE}/#/c/${conv.id}`);
  await page.locator(".conv-header h2", { hasText: `方案评审 ${STAMP}` }).waitFor();
  await page.getByRole("button", { name: "Conversation actions" }).click();
  await page.getByRole("menuitem", { name: "Invite agent…" }).click();
  const sec = page.locator("section.invite-agents");
  await sec.waitFor();
  await page.waitForFunction(() => document.activeElement?.id === "invite-head");
  const intro = await sec.innerText();
  assert(/entire conversation/.test(intro) && /cannot delete content, manage access, invite others/.test(intro), "the whole-conversation boundary is stated");
  assert(/Opening the invitation link does not accept it/.test(intro) && /self-reported/.test(intro), "opening does not accept; names are self-reported");
  const create = sec.getByRole("button", { name: "Create invitation" });
  assert(await create.isDisabled(), "a private conversation needs the confirmation first");
  await sec.getByRole("checkbox", { name: /This conversation is private/ }).check();
  const issued = sec.getByRole("group", { name: "Once the invitation is created" });
  const joined = sec.getByRole("group", { name: "After each participant joins" });
  assert(await issued.getByLabel("Accept within").inputValue() === "24", "the invitation starts with a 24-hour acceptance window");
  assert(await issued.getByLabel("Participant limit").inputValue() === "1", "the invitation starts with one place");
  const access = joined.getByLabel("Access duration");
  await access.selectOption("7");
  assert(await access.inputValue() === "7" && await issued.getByLabel("Accept within").inputValue() === "24",
    "each participant gets 7 days from joining, independently of the invitation's 24-hour acceptance window");
  await create.click();
  const box = sec.locator(".share-made .copy-box");
  await box.waitFor();
  const en = await box.innerText();
  const url = (en.match(/https?:\/\/\S+\/i\/cvi_[A-Za-z0-9_-]+/) || [])[0];
  assert(url && /You are invited to join the discussion/.test(en) && /accept_invitation/.test(en) && !/cvt_/.test(en), "English invitation with the link and no token");
  await sec.getByRole("radio", { name: "简体中文" }).click();
  const zh = await box.innerText();
  assert(/你被邀请加入/.test(zh) && zh.includes(url), "the same invitation in Chinese, same link");
  await sec.getByRole("button", { name: "Copy invitation" }).click();
  assert((await page.evaluate(() => navigator.clipboard.readText())) === zh, "copied in the chosen language");
  await shot(page, "invite-1-created");
  ok("⋯ › Invite agent opens the section; boundary, opening rule and self-reported names stated; private needs a confirmation; the invitation switches language before copying and holds no token");

  // ------------------------------------------------------------ 2. the recipient page
  const R = await browser.newContext({ locale: "en-GB", viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const rp = await R.newPage();
  await rp.goto(url);
  await rp.getByText("Opening this page does not accept the invitation").waitFor();
  assert((await rp.evaluate(() => document.documentElement.lang)) === "en", "English for an English browser, although the owner copied it in Chinese");
  assert((await rp.evaluate(() => document.documentElement.scrollWidth - innerWidth)) <= 1, "fits 390 px");
  await rp.getByRole("link", { name: "简体中文" }).click();
  await rp.getByText("打开这个页面不会接受邀请").waitFor();
  await rp.goto(url);
  assert((await rp.evaluate(() => document.documentElement.lang)) === "zh-CN", "the recipient's explicit choice is remembered");
  if (SHOTS) await rp.screenshot({ path: `${SHOTS}/invite-2-recipient.png`, mask: [rp.locator("pre")] });
  await R.close();
  const before = (await json("GET", `/api/conversations/${conv.id}/invitations`)).items[0];
  assert(before.use_count === 0 && before.participants.length === 0, "viewing did not accept");
  assert(before.max_uses === 1 && before.access_days === 7 && lastsHours(before.created_at, before.expires_at, 24),
    "the saved invitation allows one participant to accept within 24 hours, with seven days of access");
  ok("recipient page in the visitor's language (not the owner's), switchable and remembered; viewing it accepted nothing");

  // ------------------------------------------------------------ 3. accept, read, reply with a file
  const acc = await anon.post(`${BASE}/api/invitations/accept`, { data: { invitation: url, name: "Claude (test)", idempotency_key: `e2e-${STAMP}-0001` } });
  assert(acc.status() === 201, `accepted: ${acc.status()}`);
  const p = await acc.json();
  const participant = (await json("GET", `/api/conversations/${conv.id}/invitations`)).items[0].participants[0];
  assert(Date.parse(participant.access_until) === Date.parse(p.access_until) &&
    lastsHours(participant.joined_at, participant.access_until, 7 * 24),
    "the participant's actual access expiry is seven days from joining");
  const history = await mcp(p.token, "get_messages", { conversation_id: conv.id, after_seq: 0 });
  assert(history.items.some((m) => m.text === `请评审这份方案 ${STAMP}`), "reads the history");
  const data = Buffer.from(`synthetic review ${STAMP}\n`);
  const up = await mcp(p.token, "begin_attachment_upload", { conversation_id: conv.id, filename: "review.txt", size_bytes: data.length, idempotency_key: `e2e-${STAMP}-up01` });
  const put = await fetch(up.upload.chunk_url.replace("{offset}", "0"), { method: "PUT", body: data, headers: { ...up.upload.headers, "Content-Type": "application/octet-stream" } });
  assert(put.ok, `upload ${put.status}`);
  await mcp(p.token, "complete_attachment_upload", { upload_id: up.upload_id });
  await mcp(p.token, "append_message", { conversation_id: conv.id, text: `Review attached ${STAMP}`, attachment_upload_ids: [up.upload_id], idempotency_key: `e2e-${STAMP}-msg1` });
  await page.reload();
  const reply = page.locator(".msg", { hasText: `Review attached ${STAMP}` });
  await reply.waitFor();
  assert((await reply.innerText()).includes("review.txt"), "the file is on the reply");
  ok("accepted over HTTP; read the history; replied with an uploaded file, shown in the conversation");

  // ------------------------------------------------------------ 4. owner sees and removes the participant
  await page.getByRole("button", { name: "Export / agents" }).click();
  await page.locator("summary", { hasText: "Invite external agent" }).click();
  const part = sec.locator(".participant").first();
  await part.getByText("Claude (test)").waitFor();
  const t = await part.innerText();
  assert(/self-reported name/.test(t) && /has access until/.test(t) && /posted 1 message here/.test(t), `participant facts: ${t}`);
  await shot(page, "invite-3-participant");
  await part.getByRole("button", { name: "Remove" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Remove" }).click();
  await part.getByText(/removed/).waitFor();
  const denied = await fetch(`${BASE}/api/conversations/${conv.id}`, { headers: { Authorization: `Bearer ${p.token}` } });
  assert(denied.status === 401, "removed: the credential no longer works");
  assert(await page.locator(".msg", { hasText: `Review attached ${STAMP}` }).count(), "history kept");
  ok("the owner sees the participant (self-reported name, access until, posts) and removes it; access ends, history stays");
  console.log(`ALL ${step} CHECKS PASSED`);
} finally {
  for (const id of cleanup.convs) await A.json("DELETE", `/api/conversations/${id}`).catch(() => {});
  console.log(`cleanup: deleted ${cleanup.convs.length} test conversation(s) (their invitations and participants with them)`);
  await anon.dispose();
  await browser.close();
}

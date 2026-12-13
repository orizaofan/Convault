// Deletion UI test against a running deployment, using only conversations it creates itself.
//   BASE_URL=https://convault.example ADMIN_PASSWORD=... node delete-e2e.mjs
// Run inside mcr.microsoft.com/playwright:v1.62.1-noble (see README).
import { appDialog, conversationAction } from "./ui-helpers.mjs";
import { chromium } from "playwright";
import crypto from "node:crypto";

const BASE = process.env.BASE_URL ?? "http://127.0.0.1:8080";
const PASSWORD = process.env.ADMIN_PASSWORD;
const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
let step = 0;
const ok = (msg) => console.log(`✓ ${++step}. ${msg}`);
function assert(c, msg) {
  if (!c) throw new Error(`ASSERTION FAILED: ${msg}`);
}

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAKAAAABkCAIAAACO1KzYAAABIklEQVR4nO3TwQmDABBFwRjSj/ZkAYKFpIP0lAqsxQ48JIrwmLkvfHjsMC7bg67n3QO4lsBxAscJHCdwnMBxAscJHCdwnMBxAscJHCdwnMBxAscJHCdwnMBxAse9/jn+zutZOzg2fd6/HfrgOIHjBI4TOE7gOIHjBI4TOE7gOIHjBI4TOE7gOIHjBI4TOE7gOIHjBI4TOE7gOIHjBI4TOE7gOIHjBI4TOE7gOIHjBI4TOE7gOIHjBI4TOE7gOIHjBI4TOE7gOIHjBI4TOE7gOIHjBI4TOE7gOIHjBI4TOE7gOIHjBI4TOE7gOIHjBI4TOG4Yl+3uDVzIB8cJHCdwnMBxAscJHCdwnMBxAscJHCdwnMBxAscJHCdwnMBxAscJHLcDgscGwSQPFLcAAAAASUVORK5CYII=",
  "base64",
);
const files = [
  { name: "合同.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n") },
  { name: "照片.png", mimeType: "image/png", buffer: png },
  { name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("same\n") },
  { name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("same\n") },
];

const browser = await chromium.launch();
const page = await (await browser.newContext({ viewport: { width: 1400, height: 900 }, locale: "zh-CN" })).newPage();
page.on("pageerror", (e) => console.error("page error:", e.message));
const dialogs = [];
let answer = "dismiss";
// Confirmations are the app's own dialog: record its text (and an error it shows) and answer it.
async function respond() {
  const r = await appDialog(page, answer);
  dialogs.push({ type: "confirm", message: r.text });
  if (r.error) dialogs.push({ type: "alert", message: r.error });
}
const api = async (path) => (await page.request.get(`${BASE}${path}`)).json();

async function newConversation(title) {
  await page.getByRole("button", { name: "新建会话" }).click();
  await page.getByPlaceholder(/会话名称，如/).fill(title);
  await page.getByRole("button", { name: "创建" }).click();
  await page.locator(".conv-header h2", { hasText: title }).waitFor();
  return page.url().split("#/c/")[1];
}

try {
  await page.goto(BASE);
  await page.locator('input[autocomplete="username"]').fill(process.env.ADMIN_USERNAME ?? "admin");
  await page.getByLabel("密码").fill(PASSWORD);
  await page.getByRole("button", { name: "登录" }).click();
  await page.locator(".empty-main h2, .return-head h2").first().waitFor(); // the welcome page, or 继续工作 when tasks are open
  const stamp = new Date().toISOString().slice(5, 19);
  const keepTitle = `删除测试-保留 ${stamp}`;
  const keepId = await newConversation(keepTitle);
  const title = `删除测试 ${stamp}`;
  const convId = await newConversation(title);

  await page.locator('input[type="file"]').setInputFiles(files);
  await page.locator(".pending.done").nth(3).waitFor({ timeout: 15000 });
  await page.locator("textarea").fill("这段文字必须保留");
  await page.getByRole("button", { name: "发送" }).click();
  await page.locator(".file-card", { hasText: "合同.pdf" }).waitFor();
  await page.locator(".thumb img").first().waitFor();
  ok(`created disposable “${title}” with pdf, png and two same-name notes.txt`);

  // Cancel: nothing changes.
  answer = "dismiss";
  await page.locator(".file-card", { hasText: "合同.pdf" }).getByRole("button", { name: /删除文件/ }).click();
  await respond();
  assert(dialogs.at(-1).message.includes("合同.pdf"), "confirmation names the file");
  await page.waitForTimeout(500);
  assert((await page.locator(".file-card", { hasText: "合同.pdf" }).count()) === 1, "file still shown after cancel");
  let msgs = (await api(`/api/conversations/${convId}/messages`)).items;
  assert(msgs[0].attachments.length === 4, "server unchanged after cancel");
  ok(`cancel keeps the file (dialog: “${dialogs.at(-1).message.split("\n")[0]}”)`);

  // A rejected request is shown as a failure, and the file stays.
  await page.route("**/api/attachments/*", (r) =>
    r.request().method() === "DELETE" ? r.fulfill({ status: 500, contentType: "application/json", body: '{"detail":"模拟服务器错误"}' }) : r.continue(),
  );
  answer = "accept";
  await page.locator(".file-card", { hasText: "合同.pdf" }).getByRole("button", { name: /删除文件/ }).click();
  await respond();
  assert(dialogs.at(-1).type === "alert" && dialogs.at(-1).message.includes("删除附件失败"), "failure alert shown");
  assert((await page.locator(".file-card", { hasText: "合同.pdf" }).count()) === 1, "file still shown after server error");
  await page.unroute("**/api/attachments/*");
  ok("server error → visible failure, file not removed from the UI");

  // Delete the PDF: text and the other three attachments stay.
  const pdf = msgs[0].attachments.find((a) => a.original_name === "合同.pdf");
  await page.locator(".file-card", { hasText: "合同.pdf" }).getByRole("button", { name: /删除文件/ }).click();
  await respond();
  await page.locator(".file-card", { hasText: "合同.pdf" }).waitFor({ state: "detached" });
  assert(await page.locator(".msg-text", { hasText: "这段文字必须保留" }).isVisible(), "text kept");
  assert((await page.locator(".file-card", { hasText: "notes.txt" }).count()) === 2, "both notes.txt kept");
  assert((await page.locator(".thumb img").count()) === 1, "image kept");
  assert((await page.request.get(`${BASE}/api/attachments/${pdf.id}/content`)).status() === 404, "deleted pdf not downloadable");
  ok("deleted the PDF; text, image and both same-name notes.txt remain; PDF download → 404");

  // Delete one of the two same-name files; the other keeps its bytes.
  await page.locator(".file-card", { hasText: "notes.txt" }).first().getByRole("button", { name: /删除文件/ }).click();
  await respond();
  await page.locator(".file-card", { hasText: "notes.txt" }).nth(1).waitFor({ state: "detached" });
  msgs = (await api(`/api/conversations/${convId}/messages`)).items;
  const leftNote = msgs[0].attachments.find((a) => a.original_name === "notes.txt");
  const body = await (await page.request.get(`${BASE}/api/attachments/${leftNote.id}/content`)).body();
  assert(sha(body) === sha(files[2].buffer), "remaining notes.txt intact");
  ok("deleted one notes.txt; the other same-name file is still downloadable with identical bytes");

  // Image: delete via the viewer, then the last file via its card → placeholder.
  await page.locator(".thumb").first().click();
  await page.locator(".viewer").getByRole("button", { name: /^删除这个(版本|文件)$/ }).click();
  await respond();
  await page.locator(".viewer").waitFor({ state: "detached" });
  await page.locator(".file-card", { hasText: "notes.txt" }).getByRole("button", { name: /删除文件/ }).click();
  await respond();
  await page.locator(".file-card").waitFor({ state: "detached" });
  assert(await page.locator(".msg-deleted", { hasText: "已删除 4 个附件" }).isVisible(), "deleted count shown with remaining text");
  ok("image deleted from the viewer; message shows its text plus “已删除 4 个附件”");

  // An attachment-only message becomes the placeholder.
  await page.locator('input[type="file"]').setInputFiles([{ name: "单独.bin", mimeType: "", buffer: crypto.randomBytes(100) }]);
  await page.locator(".pending.done").waitFor();
  await page.getByRole("button", { name: "发送" }).click();
  await page.locator(".file-card", { hasText: "单独.bin" }).getByRole("button", { name: /删除文件/ }).click();
  await respond();
  await page.locator(".msg-deleted", { hasText: /^附件已删除$/ }).waitFor();
  ok("attachment-only message → “附件已删除” placeholder");

  // Conversation deletion: cancel first, then confirm.
  const conv = await api(`/api/conversations/${convId}`);
  answer = "dismiss";
  await conversationAction(page, "删除会话");
  await respond();
  const confirmText = dialogs.at(-1).message;
  assert(confirmText.includes(title) && confirmText.includes(`${conv.message_count} 条消息`) && confirmText.includes(`${conv.attachment_count} 个附件`), `confirmation shows title and counts: ${confirmText}`);
  assert((await page.request.get(`${BASE}/api/conversations/${convId}`)).status() === 200, "still exists after cancel");
  ok(`conversation delete cancelled; dialog showed title, ${conv.message_count} 条消息, ${conv.attachment_count} 个附件`);

  // Other tests can add conversations to this instance. Check the actual sidebar neighbour.
  const ids = await page.locator('.sidebar a.conv-item[href^="#/c/"]').evaluateAll(as => as.map(a => a.hash.split('/')[2]));
  const i = ids.indexOf(convId);
  assert(i >= 0, "the deleted conversation is present in the sidebar");
  const neighbour = ids[i+1] ?? ids[i-1];
  answer = "accept";
  await conversationAction(page, "删除会话");
  await respond();
  await page.waitForURL(`**/#/c/${neighbour}`);
  assert((await page.locator(".sidebar").getByText(title, { exact: true }).count()) === 0, "removed from sidebar");
  assert((await page.request.get(`${BASE}/api/conversations/${convId}`)).status() === 404, "conversation gone on the server");
  ok("conversation deleted → removed from sidebar, neighbour opened, API 404");

  // Only delete the other fixture, never the neighbour selected by the UI.
  await page.goto(BASE + "/#/c/" + keepId);
  await page.locator(".conv-header h2", { hasText: keepTitle }).waitFor();
  await conversationAction(page, "删除会话");
  await respond();
  await page.waitForTimeout(800);
  assert((await page.request.get(`${BASE}/api/conversations/${keepId}`)).status() === 404, "second disposable conversation deleted");
  ok(`second disposable conversation deleted; now showing “${(await page.locator(".conv-header h2, .empty-main h2, .return-head h2").first().innerText()).trim()}”`);

  console.log(`ALL ${step} CHECKS PASSED`);
} finally {
  await browser.close();
}

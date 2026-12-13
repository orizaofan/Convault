// Reading text files in the viewer (2026-11-14), in Chinese, synthetic data:
// - a .txt opens from its name in the message, the file drawer, 资料库 and a search result: same viewer;
// - mixed Chinese/English as written; an empty file says so; a large file is cut at the limit with the
//   original offered; GB18030 is recognised and the encoding can be changed;
// - HTML with a script and an event handler is shown as text: nothing runs, no dialog opens;
// - a binary file named .txt is not offered as text; a deleted original says it is gone;
// - find (Enter steps through matches), Esc clears then closes, focus returns to what opened it;
// - 390 px and the dark theme; with the server down (an HTML error page, no response) a plain message and 重试.
//   BASE_URL=... ADMIN_PASSWORD=... [SHOTS_DIR=...] node text-preview-e2e.mjs
import { chromium } from "playwright";
import crypto from "node:crypto";

const BASE = process.env.BASE_URL ?? "http://127.0.0.1:8080";
const PASSWORD = process.env.ADMIN_PASSWORD;
const SHOTS = process.env.SHOTS_DIR;
const STAMP = "T" + crypto.randomBytes(3).toString("hex").toUpperCase();
let step = 0;
const ok = (msg) => console.log(`✓ ${++step}. ${msg}`);
function assert(c, msg) {
  if (!c) throw new Error(`ASSERTION FAILED: ${msg}`);
}
const shot = async (p, name) => SHOTS && p.screenshot({ path: `${SHOTS}/${name}.png` });
// "简体中文 GB18030" in GB18030 (bytes written out so no encoder library is needed).
const GB = Buffer.from([0xbc, 0xf2, 0xcc, 0xe5, 0xd6, 0xd0, 0xce, 0xc4, 0x20, 0x47, 0x42, 0x31, 0x38, 0x30, 0x33, 0x30, 0x0a]);

const browser = await chromium.launch();
async function session(locale, viewport, scheme = "light") {
  const context = await browser.newContext({ viewport, locale, colorScheme: scheme, isMobile: viewport.width < 500, hasTouch: viewport.width < 500 });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("dialog", (d) => {
    errors.push("a dialog opened: " + d.message());
    d.dismiss();
  });
  await page.goto(BASE);
  await page.locator('input[autocomplete="username"]').fill(process.env.ADMIN_USERNAME ?? "admin");
  await page.getByLabel(locale.startsWith("zh") ? "密码" : "Password").fill(PASSWORD);
  await page.getByRole("button", { name: locale.startsWith("zh") ? "登录" : "Sign in" }).click();
  await page.locator(".sidebar").waitFor();
  const csrf = async () => (await context.cookies(BASE)).find((x) => /cv_csrf/.test(x.name))?.value ?? "";
  const json = async (method, path, data) => {
    const r = await page.request.fetch(`${BASE}${path}`, { method, data, headers: { "X-CSRF-Token": await csrf() } });
    if (!r.ok()) throw new Error(`${method} ${path}: ${r.status()} ${await r.text()}`);
    return r.json();
  };
  const upload = async (cid, name, body) =>
    (await page.request.fetch(`${BASE}/api/conversations/${cid}/uploads?filename=${encodeURIComponent(name)}`, { method: "POST", data: body, headers: { "X-CSRF-Token": await csrf(), "Content-Type": "application/octet-stream" } })).json();
  return { context, page, json, upload, errors };
}

const S = await session("zh-CN", { width: 1440, height: 900 });
const cleanup = [];
try {
  const { page, json, upload } = S;
  const conv = await json("POST", "/api/conversations", { title: `文本预览 ${STAMP}` });
  cleanup.push(conv.id);
  const files = {
    "notes.txt": Buffer.from(`中英混排 mixed text ${STAMP}\n第二行 second line\n结尾 end\n`),
    "empty.txt": Buffer.alloc(0),
    "big.log": Buffer.from(Array.from({ length: 30000 }, (_, i) => `第 ${i + 1} 行 line ${i + 1}`).join("\n")),
    "gbk.txt": GB,
    "page.html": Buffer.from(`<p onclick="alert(1)">点我</p>\n<script>alert("must not run ${STAMP}")</script>\n<img src=x onerror="alert(2)">\n`),
    "fake.txt": Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64)]),
  };
  const ids = {};
  for (const [name, body] of Object.entries(files)) ids[name] = (await upload(conv.id, name, body)).id;
  await json("POST", `/api/conversations/${conv.id}/messages`, { text: `资料 ${STAMP}`, attachment_ids: Object.values(ids) });
  const viewer = page.locator(".viewer");
  const text = page.locator(".text-preview-scroll");

  // ------------------------------------------------------------ 1. from the message, mixed text, find, Esc, focus
  await page.goto(`${BASE}/#/c/${conv.id}`);
  const opener = page.getByRole("button", { name: "预览 notes.txt" }).first();
  await opener.click();
  await text.waitFor();
  assert((await text.innerText()).includes(`中英混排 mixed text ${STAMP}`), "mixed text as written");
  const find = page.getByLabel("在文件中查找");
  await find.fill("line");
  await page.getByText("第 1 处，共 1 行").waitFor();
  await find.press("Escape");
  assert((await find.inputValue()) === "" && (await viewer.count()), "first Esc clears the search");
  await find.press("Escape");
  await viewer.waitFor({ state: "detached" });
  assert(await opener.evaluate((el) => el === document.activeElement), "focus returns to the file name");
  ok("from the message: mixed Chinese/English as written; find counts; Esc clears, then closes; focus returns");

  // ------------------------------------------------------------ 2. inert HTML, empty, large, GB18030, binary, deleted
  await page.getByRole("button", { name: "预览 page.html" }).first().click();
  await text.waitFor();
  const sandbox = viewer.locator("iframe.sandbox-frame");
  assert((await sandbox.getAttribute("sandbox")) === "", "HTML preview grants no sandbox exceptions");
  await viewer.getByRole("button", { name: "原文", exact: true }).click();
  await sandbox.waitFor({ state: "detached" });
  const shown = await text.innerText();
  assert(shown.includes(`<script>alert("must not run ${STAMP}")</script>`) && shown.includes('onerror="alert(2)"'), "the source is shown as text");
  assert(!(await viewer.locator("script, img, [onclick]").count()), "no element is created from the file");
  await shot(page, "text-1-html-inert");
  await page.getByRole("button", { name: "关闭预览" }).click();
  await page.getByRole("button", { name: "预览 empty.txt" }).first().click();
  await page.getByText("这是一个空文件（0 字节）。").waitFor();
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "预览 big.log" }).first().click();
  await text.waitFor();
  await page.getByText(/只显示了前 .*（最多 10,?000 行），完整内容请下载原文件。/).waitFor();
  assert((await text.locator("li").count()) <= 10000, "at most 10,000 lines rendered");
  assert(await viewer.locator(".text-preview-cut a[download]").count(), "the full original is offered");
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "预览 gbk.txt" }).first().click();
  await page.getByText(/内容不是有效的 UTF-8，已按 GB18030 显示/).waitFor();
  assert((await text.innerText()).includes("简体中文 GB18030"), "GB18030 decoded");
  await page.getByLabel("文字编码").selectOption("utf-8");
  await page.getByText(/部分字符无法用 UTF-8 识别/).waitFor();
  await page.keyboard.press("Escape");
  assert(!(await page.getByRole("button", { name: "预览 fake.txt" }).count()), "a binary file named .txt is not offered as text");
  ok("HTML with scripts and handlers is inert text; empty file said; 30k-line file cut at the limit with the original offered; GB18030 recognised, encoding switchable; binary .txt not offered");

  // ------------------------------------------------------------ 3. the drawer, 资料库, a search result
  await page.getByRole("button", { name: /^文件/ }).first().click();
  await page.locator(".side-panel").getByRole("button", { name: "预览 notes.txt" }).click();
  await text.waitFor();
  await page.keyboard.press("Escape");
  await page.goto(`${BASE}/#/library`);
  await page.getByLabel("按文件名筛选").fill("notes");
  await page.locator(".library-row", { hasText: "notes.txt" }).first().getByRole("button", { name: "预览 notes.txt" }).click();
  await text.waitFor();
  await shot(page, "text-2-library");
  await page.keyboard.press("Escape");
  await page.goto(`${BASE}/#/search?q=${encodeURIComponent("notes.txt")}`);
  const res = page.locator(".result-item", { hasText: "notes.txt" }).first();
  await res.getByRole("button", { name: "预览" }).click();
  await text.waitFor();
  await page.keyboard.press("Escape");
  ok("the same viewer opens from the file drawer, 资料库 and a search result");

  // ------------------------------------------------------------ 4. deleted original; 390 px and dark
  await page.goto(`${BASE}/#/c/${conv.id}`);
  await page.getByRole("button", { name: "预览 notes.txt" }).first().waitFor();
  await json("DELETE", `/api/attachments/${ids["notes.txt"]}`);
  await page.getByRole("button", { name: "预览 notes.txt" }).first().click();
  await page.getByText(/找不到这个文件|原文件已不在存储中|无法打开/).first().waitFor();
  await page.keyboard.press("Escape");
  const P = await session("en-US", { width: 390, height: 844 }, "dark");
  await P.page.goto(`${BASE}/#/c/${conv.id}`);
  await P.page.getByRole("button", { name: "Preview page.html" }).first().click();
  await P.page.locator(".text-preview-scroll").waitFor();
  const wide = await P.page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  assert(wide <= 1, `390 px: no horizontal page overflow (${wide}px)`);
  assert(await P.page.getByRole("button", { name: "Close preview" }).isVisible(), "the close button stays visible");
  await shot(P.page, "text-3-phone-dark");
  await P.context.close();
  ok("a deleted original says so; at 390 px in the dark theme the viewer fits and its close button is visible");

  // ------------------------------------------------------------ 5. the server is down (QA, 2026-11-15)
  // While the host was down the CDN answered with its own HTML error page; the viewer showed the JSON parser's
  // exception. It now says what happened and offers a retry. First an HTML 522, then no response, then the API.
  let outage = 1;
  await page.route("**/api/attachments/*/revisions", (r) =>
    outage === 1
      ? r.fulfill({ status: 522, contentType: "text/html", body: "<!DOCTYPE html><html><head><title>522: Connection timed out</title></head><body>Error 522</body></html>" })
      : outage === 2
        ? r.abort("connectionrefused")
        : r.continue(),
  );
  await page.goto(`${BASE}/#/c/${conv.id}`);
  await page.getByRole("button", { name: "预览 page.html" }).first().click();
  const msg = viewer.getByRole("alert");
  await msg.getByText("服务器暂时没有正常响应（HTTP 522），请稍后重试。").waitFor();
  assert(!/JSON|token|Unexpected|Unrecognized/i.test(await msg.innerText()), `no parser exception: ${await msg.innerText()}`);
  await shot(page, "text-4-server-down");
  outage = 2;
  await msg.getByRole("button", { name: "重试" }).click();
  await msg.getByText("无法连接到服务器，请检查网络后重试。").waitFor();
  outage = 3;
  await msg.getByRole("button", { name: "重试" }).click();
  await text.waitFor();
  await viewer.getByRole("button", { name: "原文", exact: true }).click();
  await sandbox.waitFor({ state: "detached" });
  assert((await text.innerText()).includes(`must not run ${STAMP}`) && !(await msg.count()), "the retry opens the file");
  await page.unroute("**/api/attachments/*/revisions");
  await page.keyboard.press("Escape");
  ok("server down: the CDN's HTML 522 and no response each give a plain message with 重试; the retry opens the file");

  assert(!S.errors.length && !P.errors.length, `no page errors or dialogs: ${[...S.errors, ...P.errors].join("; ")}`);
  console.log(`ALL ${step} CHECKS PASSED`);
} finally {
  for (const id of cleanup) await S.json("DELETE", `/api/conversations/${id}`).catch(() => {});
  console.log(`cleanup: deleted ${cleanup.length} test conversation(s)`);
  await browser.close();
}

import assert from "node:assert/strict";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

// The popup page and service worker of the real extension against a local stand-in for Convault.
// Closing the page stands for Chrome closing the popup. SHOTS=<dir> also writes screenshots.
const extension = fileURLToPath(new URL("../extensions/chrome-clipper", import.meta.url));
const shots = process.env.SHOTS;
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
let firstStarted = false, resume;
const unblock = new Promise(resolve => { resume = resolve; });
const names = ["产品方案讨论", "竞品调研", "周报整理", "Mac 客户端交互", "读书笔记", "官网设计", "多智能体协作", "旅行计划"];
const all = Array.from({ length: 130 }, (_, i) => ({ id: "c" + i, title: names[i] || `旧会话 ${i}` }));
const server = { status: 0, detail: "", slow: 0, broken: /^$/, creates: [], uploads: [], clips: [] };
const http = createServer(async (req, res) => {
  const body = [];
  for await (const chunk of req) body.push(chunk);
  const url = new URL(req.url, "http://localhost");
  const json = (code, data) => res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(data));
  const input = () => JSON.parse(Buffer.concat(body).toString());
  if (url.pathname === "/api/conversations") {
    if (server.status === 401) return json(401, { detail: "Authentication required" });
    if (url.searchParams.get("q") === "竞品") {
      firstStarted = true;
      await unblock;
    }
    const found = all.filter((c) => c.title.includes(url.searchParams.get("q") || ""));
    const start = Number(url.searchParams.get("cursor") || 0);
    return json(200, { items: found.slice(start, start + 50), next_cursor: found[start + 50] ? String(start + 50) : null });
  }
  if (url.pathname.endsWith("/upload")) {
    await new Promise((resolve) => setTimeout(resolve, server.slow));
    server.uploads.push(decodeURIComponent(url.pathname.split("/")[4]) + "/" + url.searchParams.get("filename"));
    return json(201, { attachment_id: "a" + server.uploads.length });
  }
  if (url.pathname.startsWith("/api/clip/")) {
    if (server.status) return json(server.status, { detail: server.detail });
    if (url.pathname.endsWith("/conversations")) {
      server.creates.push(input());
      return json(201, { id: "new" });
    }
    server.clips.push(input());
    return json(201, { conversation_id: server.clips.at(-1).conversation_id || "new" });
  }
  if (url.pathname.startsWith("/img")) {
    if (server.broken.test(url.pathname)) return res.writeHead(404).end();
    return res.writeHead(200, { "content-type": "image/png" }).end(png);
  }
  const text = "界面应当在你需要时出现，在你不需要时安静退后，让注意力留在内容上。".repeat(3);
  res.writeHead(200, { "content-type": "text/html;charset=utf-8" }).end(`<title>好的交互为什么让人感觉不到</title>
    <article>${[1, 2, 3, 4, 5].map((i) => `<p id="p${i}">第${i}段。${text}</p><img src="/img${i}.png" width="600" height="300">`).join("")}
    <a href="/other">另一篇值得读的文章</a></article>`);
});
const context = await chromium.launchPersistentContext("", {
  channel: "chromium", headless: true, deviceScaleFactor: 2,
  args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
});
context.setDefaultTimeout(6000);
try {
  await new Promise((resolve) => http.listen(0, "127.0.0.1", resolve));
  const origin = "http://127.0.0.1:" + http.address().port;
  const worker = context.serviceWorkers()[0] || await context.waitForEvent("serviceworker");
  const base = `chrome-extension://${new URL(worker.url()).host}/`;
  const page = await context.newPage();
  await page.goto(origin + "/post");
  const tabOf = (path) => worker.evaluate(async (url) => {
    const { id, windowId, title } = (await chrome.tabs.query({})).find((t) => t.url === url);
    return { id, windowId, url, title };
  }, origin + path);
  const post = await tabOf("/post");
  const until = async (check) => {
    for (let i = 0; i < 150; i++) {
      if (await check()) return;
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    assert.fail("Timeout: " + check);
  };
  async function open(tab = post, colorScheme = "light") {
    const popup = await context.newPage();
    popup.on("pageerror", (err) => assert.fail(err));
    await popup.setViewportSize({ width: 376, height: 600 });
    await popup.emulateMedia({ colorScheme });
    await popup.addInitScript((target) => { if (globalThis.chrome?.tabs) chrome.tabs.query = async () => [target]; }, tab);
    await popup.goto(base + "popup.html");
    return popup;
  }
  const snap = async (popup, name) => {
    if (!shots) return;
    await popup.waitForTimeout(600);
    await popup.screenshot({ path: `${shots}/${name}.png` });
  };
  const ready = (popup) => popup.locator("#conv-name:not(.loading)").waitFor();
  const done = (popup) => popup.locator("#clip-done").waitFor();

  let popup = await open();
  await popup.getByText("先连接 Convault").waitFor();
  await snap(popup, "setup");
  await popup.close();
  await worker.evaluate((serverUrl) => chrome.storage.local.set({ serverUrl, token: "t" }), origin);

  // Whatever was typed survives an accidental close.
  popup = await open();
  await ready(popup);
  assert.equal(await popup.locator("#conv-name").innerText(), "产品方案讨论");
  await snap(popup, "article");
  await popup.locator(".note-panel summary").click();
  await popup.locator("#clip-note").fill("回头写进周报");
  await popup.locator("#conv-button").click();
  // Closing in the empty query's debounce window must not lose the unfiltered list.
  const filter = popup.locator("#conv-filter");
  await filter.evaluate((input) => {
    for (const value of ["周", ""]) {
      input.value = value;
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  await popup.locator("#conv-button").click();
  await popup.locator("#conv-list .option", { hasText: "周报整理" }).waitFor();
  await popup.locator("#conv-filter").fill("竞品");
  await until(() => firstStarted);
  await snap(popup, "search");
  await popup.locator("#conv-filter").fill("周报");
  await popup.keyboard.press("Enter"); // Before the results are back: must pick from them, not from the old list.
  resume();
  await popup.locator("#conv-name", { hasText: "周报整理" }).waitFor();
  await popup.close();
  popup = await open();
  await ready(popup);
  await until(async () => await popup.locator("#clip-note").inputValue() === "回头写进周报");
  assert.equal(await popup.locator("#conv-name").innerText(), "周报整理");

  // Closing in the middle of an upload does not stop the save.
  server.slow = 500;
  await popup.locator("#btn-clip").click();
  await popup.getByText(/正在保存图片 [2-5]\/5/).waitFor();
  await snap(popup, "saving");
  await popup.close();
  await until(() => server.clips.length === 1);
  server.slow = 0;
  assert.equal(server.clips[0].note, "回头写进周报");
  assert.equal(server.clips[0].conversation_id, "c2");
  assert.equal(server.clips[0].attachment_ids.length, 5);
  popup = await open();
  await done(popup);
  assert.match(await popup.locator("#clip-done").innerText(), /已保存到「周报整理」/);
  assert(await popup.locator("#btn-clip").isHidden());
  await snap(popup, "done");
  await popup.close();
  popup = await open();
  await popup.getByText(/存过这一页，在「周报整理」/).waitFor();
  assert.equal(await popup.locator("#clip-note").inputValue(), "");
  await popup.close();

  // Only the images that failed are sent again, to the same conversation.
  server.broken = /img[23]/;
  popup = await open();
  await ready(popup);
  await popup.locator("#conv-button").click();
  await popup.locator("#conv-filter").fill("交互随想");
  await popup.getByText("没有找到同名会话").waitFor();
  await popup.getByText("新建会话「交互随想」").click();
  await popup.locator("#btn-clip").click();
  await popup.getByText(/2 张图片没存上/).waitFor();
  assert.equal(server.creates.at(-1).title, "交互随想");
  await snap(popup, "partial");
  await popup.getByRole("button", { name: "补传图片" }).click();
  await popup.getByText(/原网页可能不允许读取/).waitFor();
  assert.equal(server.clips.length, 2);
  server.broken = /^$/;
  const before = server.uploads.length;
  await popup.getByRole("button", { name: "补传图片" }).click();
  await until(() => server.clips.length === 3);
  await until(async () => await popup.locator("#clip-status").isHidden());
  assert.deepEqual(server.uploads.slice(before), ["new/img2.png", "new/img3.png"]);
  assert.equal(server.clips[2].conversation_id, "new");
  assert.equal(server.clips[2].markdown, "补传 2 张图片。");
  await popup.close();

  // Failures say what to do. An edited retry keeps the request that may have created a conversation.
  Object.assign(server, { status: 403, detail: "this token does not have the 'create_conversations' permission" });
  popup = await open();
  await ready(popup);
  await popup.locator("#conv-button").click();
  await popup.getByText("新建会话（用页面标题）").click();
  await popup.locator("#btn-clip").click();
  await popup.getByText(/这个令牌不能新建会话/).waitFor();
  assert(await popup.getByRole("button", { name: "去设置" }).isVisible());
  assert.equal(await popup.locator("#btn-clip").innerText(), "重试");
  await snap(popup, "error");
  const failedPass = await popup.evaluate(async () => (await listJobs())[0].pass.id);
  await popup.locator(".note-panel summary").click();
  await popup.locator("#clip-note").fill("改过的备注");
  assert.equal(await popup.locator("#btn-clip").innerText(), "剪藏到 Convault");
  Object.assign(server, { status: 500, detail: "" });
  await popup.locator("#btn-clip").click();
  await popup.getByText(/服务器暂时出错/).waitFor();
  assert.equal(await popup.evaluate(async () => (await listJobs())[0].pass.convRequest), failedPass);
  await popup.close();
  assert.equal(await worker.evaluate(() => chrome.action.getBadgeText({})), "!");

  // The failure is offered on other pages too.
  const second = await context.newPage();
  await second.goto(origin + "/second");
  popup = await open(await tabOf("/second"));
  await popup.getByText(/没存上/).waitFor();
  await snap(popup, "unfinished");
  server.status = 0;
  await worker.evaluate(() => chrome.storage.local.set({ token: "better" }));
  await popup.close();
  popup = await open(await tabOf("/second"));
  await popup.locator("#unfinished-retry").click();
  await until(() => server.clips.length === 4);
  await popup.locator("#unfinished").waitFor({ state: "hidden" });
  assert.equal(server.clips[3].note, "改过的备注");
  await until(async () => await worker.evaluate(() => chrome.action.getBadgeText({})) === "");
  await popup.close();
  await second.close();

  // A link saves the link that was clicked.
  await worker.evaluate(async ([linkUrl, tab]) => {
    chrome.action.openPopup = async () => { throw Error("no window"); };
    await openClip({ menuItemId: "convault-clip-link", linkUrl, frameId: 0 }, tab);
  }, [origin + "/other", post]);
  assert.equal(await worker.evaluate((tabId) => chrome.action.getBadgeText({ tabId }), post.id), "•");
  popup = await open();
  await ready(popup);
  await until(async () => await popup.locator("#clip-title").inputValue() === "另一篇值得读的文章");
  await snap(popup, "link");
  await popup.locator("#btn-clip").click();
  await done(popup);
  assert.equal(server.clips.at(-1).url, origin + "/other");
  assert.equal(server.clips.at(-1).markdown, "");
  await popup.close();

  // Images inside a selection are kept.
  await page.evaluate(() => {
    const range = document.createRange();
    range.setStart(document.querySelector("#p1"), 0);
    range.setEndAfter(document.querySelector("#p3"));
    getSelection().addRange(range);
  });
  popup = await open(post, "dark");
  await ready(popup);
  await popup.locator('.seg .active[data-mode="selection"]').waitFor();
  await snap(popup, "selection-dark");
  await popup.locator("#btn-clip").click();
  await done(popup);
  assert.equal(server.clips.at(-1).markdown, "");
  assert.match(server.clips.at(-1).selection, /第3段/);
  assert.equal(server.clips.at(-1).attachment_ids.length, 2);

  // Every conversation can be reached by scrolling or searching.
  await popup.locator("#clip-again").click();
  await popup.locator("#conv-button").click();
  for (const count of [101, 131]) {
    await popup.locator("#conv-list").evaluate((el) => { el.scrollTop = el.scrollHeight; });
    await until(async () => await popup.locator(".option").count() === count);
  }
  await popup.locator("#conv-filter").fill("旧会话 129");
  await until(async () => await popup.locator(".option").count() === 2);
  await popup.keyboard.press("Enter");
  assert.equal(await popup.locator("#conv-select").inputValue(), "c129");
  await popup.close();

  server.status = 401;
  popup = await open();
  await popup.locator('.seg .active[data-mode="selection"]').waitFor();
  await popup.getByText(/访问令牌已失效/).waitFor();
  await popup.close();
  if (shots) {
    const settings = await context.newPage();
    await settings.setViewportSize({ width: 800, height: 620 });
    await settings.goto(base + "settings.html");
    await settings.locator("details").first().waitFor();
    await settings.screenshot({ path: shots + "/settings.png" });
  }
  assert.deepEqual(await worker.evaluate(async () => Object.keys(await chrome.storage.session.get(null)).filter((k) => k.startsWith("form-"))), []);
  console.log("Popup: drafts, background save, image retry, failures, links, selection images and conversation search passed");
} finally {
  await context.close();
  http.close();
}

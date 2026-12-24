import { checkVideo } from "./clip-video-check.mjs";
import { checkScreenshot } from "./clip-screenshot-check.mjs";
import { createServer } from "node:http";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";

const source = fileURLToPath(new URL("../extensions/chrome-clipper", import.meta.url));
// openPopup() does not simulate a toolbar gesture. Only the disposable test
// profile gets capture permission for the positive case. Ship activeTab only.
const testCapture = process.argv.includes("--capture");
const extension = testCapture ? mkdtempSync(join(tmpdir(), "clipper-capture-")) : source;
if (testCapture) {
  cpSync(source, extension, {recursive:true});
  const path = join(extension, "manifest.json");
  const manifest = JSON.parse(readFileSync(path, "utf8"));
  manifest.host_permissions = ["<all_urls>"];
  writeFileSync(path, JSON.stringify(manifest));
}
const context = await chromium.launchPersistentContext("", {
  channel: "chromium", headless: true,
  args: ["--host-resolver-rules=MAP *.twimg.com ~NOTFOUND", `--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
});
context.setDefaultTimeout(6000);
const card = (handle, id, text, extra = "") => `
  <article data-testid="tweet">
    <div data-testid="User-Name"><a href="/${handle}">${handle.toUpperCase()}</a>
      <span>@${handle}</span><a href="/${handle}/status/${id}?s=20"><time datetime="2026-11-01T08:00:00Z">1h</time></a>
    </div>
    <img src="https://pbs.twimg.com/profile_images/avatar.png">
    <div data-testid="tweetText">${text}</div>${extra}
    <div role="group"><button data-testid="reply">Reply</button><button data-testid="like">12</button></div>
  </article>`;
const photo = name => `<div data-testid="tweetPhoto"><img alt="${name}" src="https://pbs.twimg.com/media/${name}?format=jpg&name=small"></div>`;
const quote = `<div role="link" tabindex="0"><div data-testid="User-Name"><a href="/eve">Eve</a><span>@eve</span></div>
  <a href="/eve/status/75"><time datetime="2026-10-29T12:00:00Z">3d</time></a>
  <div data-testid="tweetText">Quoted content</div>${photo("quoted")}</div>`;
const main = card("ada", "101", 'Hello <img alt="🌏"><br><a href="https://example.org/a">more…</a>', photo("main") + quote);
const other = card("tom", "200", "Other reply".repeat(40), photo("unrelated"));
const content = `<main>${card("ada", "100", "Previous")}${main}${card("ada", "102", "Next")}${other}${card("ada", "103", "Unrelated")}</main>`;
const clips = [], uploads = [], downloads = [];
const shots = {files: [], failUpload: false, failWrite: false};
const server = createServer(async (req, res) => {
  const body = [];
  for await (const chunk of req) body.push(chunk);
  assert.equal(req.headers.authorization, "Bearer test-token");
  res.setHeader("content-type","application/json");
  if (req.url.includes("/upload?")) {
    if (req.headers["content-type"] === "image/png") {
      if (shots.failUpload) return res.writeHead(403).end("upload denied");
      shots.files.push(Buffer.concat(body));
    }
    uploads.push(req.url);
    res.end(JSON.stringify({attachment_id: "attachment_" + uploads.length}));
  } else if (req.url === "/api/clip/conversations") {
    res.end(JSON.stringify({id: "conv_new"}));
  } else if (req.url === "/api/clip/content") {
    if (shots.failWrite) return res.writeHead(503).end("retry");
    clips.push(JSON.parse(Buffer.concat(body).toString()));
    res.end(JSON.stringify({conversation_id: "conv_1"}));
  } else {
    res.end(JSON.stringify({items: [{id: "conv_1", title: "Reading"}]}));
  }
});
try {
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const worker = context.serviceWorkers()[0] || await context.waitForEvent("serviceworker");

  await context.route("**/*", async route => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.protocol === "chrome-extension:" || url.hostname === "127.0.0.1") return route.continue();
    if (req.isNavigationRequest()) {
      return route.fulfill({contentType: "text/html", body: "<!doctype html><meta charset=utf-8>" + content});
    }
    if (url.hostname === "pbs.twimg.com") {
      if (req.resourceType() === "fetch") downloads.push(url.href);
      if (url.pathname.endsWith("missing") || (url.pathname.endsWith("quoted") && url.searchParams.get("name") === "orig")) {
        return route.fulfill({status: 404});
      }
      return route.fulfill({contentType: "image/jpeg", body: "image",headers: {"access-control-allow-origin": "https://x.com", "access-control-allow-credentials":"true"}});
    }
    return route.abort();
  });
  const page = context.pages()[0];
  await page.goto("https://x.com/home");
  const button = page.locator(".convault-x-clip");
  await button.nth(4).waitFor();
  assert.equal(await button.count(), 5);

  // Native action popups are Chromium targets outside Playwright's normal page list.
  const cdp = await context.newCDPSession(page);
  let seq = 0;
  async function until(check) {
    for (let i = 0; i < 200; i++) {
      const result = await check();
      if (result) return result;
      await page.waitForTimeout(40);
    }
    throw new Error(`Timeout waiting for ${check}`);
  }
  async function popupTarget() {
    const {targetInfos} = await cdp.send("Target.getTargets");
    return targetInfos.find(t => t.url.endsWith("/popup.html"));
  }
  async function open(index) {
    if (index == null || index === "setup") await worker.evaluate(() => chrome.action.openPopup());
    else await button.nth(index).click();
    const {targetId} = await until(popupTarget);
    const {sessionId} = await cdp.send("Target.attachToTarget", {targetId});
    await cdp.send("Target.sendMessageToTarget", {sessionId, message: JSON.stringify({
      id: ++seq, method: "Network.enable",
    })});
    // Prevent the extension's CORS fallback from reaching a live CDN.
    await cdp.send("Target.sendMessageToTarget", {sessionId, message: JSON.stringify({
      id: ++seq, method: "Network.setBlockedURLs", params: {urls: ["*://pbs.twimg.com/*"]},
    })});
    async function evaluate(expression) {
      const id = ++seq;
      const response = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(expression)), 5000);
        function listen(event) {
          const message = JSON.parse(event.message);
          if (event.sessionId !== sessionId || message.id !== id) return;
          cdp.off("Target.receivedMessageFromTarget", listen);
          clearTimeout(timer);
          if (message.result?.exceptionDetails) reject(new Error(message.result.exceptionDetails.exception.description));
          else resolve(message.result?.result.value);
        }
        cdp.on("Target.receivedMessageFromTarget", listen);
      });
      const message = JSON.stringify({id, method:"Runtime.evaluate", params:{expression, returnByValue:true}});
      await cdp.send("Target.sendMessageToTarget", {sessionId, message});
      return response;
    }
    if (index === "setup") return { evaluate };
    await until(() => evaluate('document.querySelector("#btn-clip:enabled") && document.querySelector("#conv-select").value === "conv_1"'));
    return {
      evaluate,
      async save() {
        await evaluate('document.querySelector("#btn-clip").click()');
        await until(() => evaluate('!document.querySelector("#btn-clip").disabled'));
        assert.equal(await evaluate('document.querySelector("#clip-done").classList.contains("hidden")'), false,
          await evaluate("document.body.innerText"));
        return clips.at(-1);
      },
      async close() {
        await cdp.send("Target.closeTarget", {targetId});
        await until(async () => !await popupTarget());
      },
    };
  }
  const firstRun = await open("setup");
  await until(() => firstRun.evaluate('document.body?.innerText.includes("先连接 Convault")'));
  assert.equal(await firstRun.evaluate('document.querySelectorAll("#cfg-token,#cfg-url,#client").length'), 0);
  const settingTab = context.waitForEvent("page");
  await firstRun.evaluate('document.querySelector("#open-settings").click()');
  const settings = await settingTab;
  await settings.locator("#cfg-url").waitFor();
  assert(await settings.locator("#client").isHidden());
  await settings.locator("#cfg-url").fill(`http://127.0.0.1:${server.address().port}`);
  await settings.locator("#cfg-token").fill("test-token");
  await settings.locator("#btn-save-cfg").click();
  await settings.getByText("已保存。回到网页即可剪藏。").waitFor();
  assert.equal(await settings.locator("#cfg-token").inputValue(),"");
  await settings.locator("#cfg-url").fill("https://example.org");
  await settings.locator("#btn-save-cfg").click();
  await settings.getByText("请填写此服务器的访问令牌。").waitFor();
  await settings.close();
  await page.bringToFront();
  let popup = await open(1);
  assert.match(await popup.evaluate("document.body.innerText"), /Hello 🌏/);
  assert.equal(await popup.evaluate('document.querySelector("#x-thread").classList.contains("hidden")'), true);
  assert.equal(await popup.evaluate('document.querySelector(".note-panel").open'), false);
  await popup.evaluate('document.querySelector(".note-panel summary").click(); document.querySelector("#x-prompts button").click()');
  assert(await popup.evaluate('document.querySelector("#btn-clip").getBoundingClientRect().bottom <= innerHeight'));
  assert.equal(clips.length, 0);
  const first = await popup.save();
  assert.equal(first.url, "https://x.com/ada/status/101");
  assert.equal(first.author, "ADA @ada");
  assert.equal(first.site_name, "X");
  assert.match(first.markdown, /2026-11-01T08:00:00Z/);
  assert.match(first.markdown, /Hello 🌏\n\[more…\]\(https:\/\/example\.org\/a\)/);
  assert.match(first.markdown, /> Eve @eve.+eve\/status\/75/);
  assert.match(first.markdown, /> Quoted content/);
  assert.doesNotMatch(first.markdown, /Other reply|Previous|Next|avatar|Unrelated|Reply/);
  assert.match(first.note, /总结要点/);
  assert.deepEqual(first.attachment_ids, ["attachment_1", "attachment_2"]);
  assert(downloads.some(s => s.includes("main?format=jpg&name=orig")));
  assert(downloads.some(s => s.includes("quoted?format=jpg&name=small")));
  await popup.close();

  popup = await open();
  assert.equal(await popup.evaluate('document.querySelector(".seg .active").dataset.mode'), "bookmark");
  assert.match(await popup.evaluate("document.body.innerText"), /先打开单条帖子/);
  await popup.close();
  await page.evaluate(() => history.pushState({}, "", "/ada/status/101/photo/1"));
  popup = await open();
  assert.equal(await popup.evaluate('document.querySelectorAll("#x-list input").length'), 3);
  assert.equal(await popup.evaluate('document.querySelectorAll("#x-list input:checked").length'), 1);
  await popup.evaluate('document.querySelectorAll("#x-list input").forEach(box => box.click()); document.querySelector("#clip-images").click()');
  const thread = await popup.save();
  assert.match(thread.markdown, /Previous[\s\S]+Hello[\s\S]+Next/);
  assert.doesNotMatch(thread.markdown, /Other reply|Unrelated/);
  assert.deepEqual(thread.attachment_ids, []);
  await popup.close();

  await page.evaluate(() => getSelection().selectAllChildren(document.querySelector('[data-testid="tweetText"]')));
  popup = await open();
  const selected = await popup.save();
  assert.equal(selected.selection, "Previous");
  assert.equal(selected.markdown, "");
  assert.equal(selected.url, "https://x.com/ada/status/100");
  await popup.close();

  const dynamic = card("new", "777", "Truncated", '<button data-testid="tweet-text-show-more-link">Show more</button><video></video>');
  await page.locator("main").evaluate((el, html) => el.insertAdjacentHTML("beforeend", html), dynamic);
  popup = await open(5);
  assert.match(await popup.evaluate("document.body.innerText"), /未展开/);
  assert.match((await popup.save()).markdown, /视频请在原帖中查看/);
  await popup.close();
  assert.equal(await button.count(), 6);
  assert.equal(uploads.length, 2);
  await page.evaluate(() => {
    getSelection().removeAllRanges();
    history.pushState({}, "", "/missing/status/999");
  });
  popup = await open();
  assert.match(await popup.evaluate("document.body.innerText"), /未找到对应帖子/);
  const missing = await popup.save();
  assert.equal(missing.url, "https://x.com/missing/status/999");
  assert.equal(missing.markdown, "");
  assert.deepEqual(missing.attachment_ids, []);
  await popup.close();
  await page.goto("https://twitter.com/ada/status/101");
  await button.nth(1).waitFor();
  await page.locator("main").evaluate((el, html) => el.insertAdjacentHTML("beforeend", html),
    card("pic", "778", "", photo("missing") + photo("missing")));
  popup = await open(5);
  const imageOnly = await popup.save();
  assert.equal(imageOnly.url, "https://x.com/pic/status/778");
  assert.match(imageOnly.markdown, /media\/missing/);
  assert.match(await popup.evaluate("document.body.innerText"), /成功上传 0\/1/);
  await popup.close();
  await checkVideo({page, context, card, open, clips, worker});
  await page.goto("https://ordinary.test/story");
  assert.equal(await button.count(), 0);
  popup = await open();
  assert.match(await popup.evaluate("document.body.innerText"), /整页正文/);
  await popup.close();
  await checkScreenshot({page, open, until, clips, uploads, shots, worker, testCapture});
  console.log("X extension: native popup, feed, detail, quotes, images, thread, selection, dynamic posts and generic pages passed");
} finally {
  await context.close();
  if (testCapture) rmSync(extension,{recursive:true,force:true});
  server.close();
}

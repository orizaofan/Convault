import assert from "node:assert/strict";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

// A disposable browser and local OAuth stand-in exercise Chrome's actual
// launchWebAuthFlow window lifecycle. No Google account or user profile involved.
const extension = fileURLToPath(new URL("../extensions/chrome-clipper", import.meta.url));
const requests = [];
const server = createServer((req, res) => {
  const url = new URL(req.url, "http://localhost");
  if (url.pathname !== "/consent") return res.writeHead(404).end();
  const params = url.searchParams;
  const callback = new URL(params.get("redirect_uri"));
  assert.equal(callback.host, extensionId + ".chromiumapp.org");
  assert.equal(callback.pathname, "/drive");
  assert.equal(params.get("scope"), "https://www.googleapis.com/auth/drive.file");
  assert.equal(params.get("response_type"), "token");
  requests.push(params.get("state"));
  if (requests.length === 1) {
    res.writeHead(200, {"Content-Type":"text/html"}).end("<title>Test consent</title>Waiting for cancellation");
  } else {
    callback.hash = new URLSearchParams({
      scope:params.get("scope"), state:params.get("state"), access_token:"local-test-only", expires_in:"3600",
    });
    res.writeHead(302, { Location:callback.href }).end();
  }
});
let extensionId;
const ctx = await chromium.launchPersistentContext("", {
  headless:true, channel:"chromium",
  args:[`--disable-extensions-except=${extension}`,`--load-extension=${extension}`],
});
ctx.setDefaultTimeout(8000);
try {
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = "http://127.0.0.1:" + server.address().port;
  const worker = ctx.serviceWorkers()[0] || await ctx.waitForEvent("serviceworker");
  extensionId = new URL(worker.url()).host;
  async function newSettings() {
    const page = await ctx.newPage();
    await page.goto(`chrome-extension://${extensionId}/settings.html#drive`);
    await page.locator("#client").fill("test.apps.googleusercontent.com");
    await page.evaluate(base => {
      const launch = chrome.identity.launchWebAuthFlow.bind(chrome.identity);
      window.flowCount = 0;
      window.launchTest = url => launch({url,interactive:true});
      chrome.identity.launchWebAuthFlow = ({url}) => {
        window.flowCount++;
        return window.launchTest(base + "/consent" + new URL(url).search);
      };
      window.fetch = async (url, init) => {
        if (new URL(url).pathname !== "/drive/v3/about" || init.headers.Authorization !== "Bearer local-test-only") {
          throw Error("unexpected request");
        }
        return Response.json({user:{permissionId:"abc",emailAddress:"connected@example.com"}});
      };
    },origin);
    return page;
  }
  const first = await newSettings();
  const second = await newSettings();
  const opened = ctx.waitForEvent("page");
  await first.locator("#connect").click();
  const auth = await opened;
  await auth.waitForURL(origin + "/consent**");
  assert(await first.locator("#connect").isDisabled());
  await second.locator("#connect").click();
  await second.getByText(/已有 Google 授权窗口/).waitFor();
  assert.equal(await second.evaluate(()=>window.flowCount),0);
  assert.equal(requests.length,1);
  await auth.close();
  await first.getByText(/授权窗口已关闭/).waitFor();
  await second.locator("#connect").click();
  await second.getByText("connected@example.com").waitFor();
  await first.getByText("connected@example.com").waitFor();
  assert.equal(requests.length,2);
  assert.notEqual(requests[0],requests[1]);
  await second.evaluate(() => {
    chrome.identity.launchWebAuthFlow = async () => { throw Error("Only one web auth flow is allowed at a time."); };
  });
  await second.locator("#connect").click();
  await second.getByText(/已有 Google 授权窗口/).waitFor();
  assert(await second.locator("#connect").isEnabled());
  assert(await first.getByText("connected@example.com").isVisible());
  console.log("Native authorization window: cross-tab lock, cancellation, retry, callback and busy error passed");
} finally {
  await ctx.close();
  server.close();
}

// Run against a disposable local instance with two existing members of a test project.
// Creates a new conversation. BASE_URL, BOARD_TEST_SPACE_ID, ADMIN_PASSWORD,
// BOARD_MEMBER and BOARD_MEMBER_PASSWORD are required.
// Set BOARD_OBSERVER and BOARD_OBSERVER_PASSWORD for the three-window chat timing test.
import assert from "node:assert/strict";
import {chromium, webkit} from "playwright";

const { BASE_URL: base, BOARD_TEST_SPACE_ID: sid, ADMIN_PASSWORD, BOARD_MEMBER, BOARD_MEMBER_PASSWORD } = process.env;
assert(base && sid && ADMIN_PASSWORD && BOARD_MEMBER && BOARD_MEMBER_PASSWORD);
assert(["localhost", "127.0.0.1", "[::1]"].includes(new URL(base).hostname));
const browsers = [], errors = [];
const button = (p, name) => p.getByRole("button", {name, exact:true});
const saved = p => p.getByText("已保存", {exact:true}).waitFor();
const canvas = p => p.locator(".drawing-stage canvas").last();

async function login(engine, username, password, width) {
  const browser = await engine.launch();
  browsers.push(browser);
  const p = await browser.newPage({
    viewport:{width, height:860}, locale:"zh-CN", isMobile:width<500, hasTouch:width<500, serviceWorkers:"block",
  });
  p.setDefaultTimeout(12000);
  p.on("pageerror", e => errors.push(e.message));
  p.on("websocket", socket => {
    if (!socket.url().includes("/board/live")) return;
    const frames = p.framesReceived = [];
    socket.on("framereceived", ({payload}) => {
      const frame = JSON.parse(payload);
      if (frame.type !== "preview") frames.push(frame);
    });
  });
  await p.goto(base);
  await p.locator('input[autocomplete="username"]').fill(username);
  await p.getByLabel("密码").fill(password);
  await button(p,"登录").click();
  await p.locator(".sidebar").waitFor();
  return p;
}

async function open(p, url) {
  await p.goto(url);
  await canvas(p).waitFor();
  await saved(p);
  if (await button(p,"稍后阅读").count()) await button(p,"稍后阅读").click();
}

async function draw(p, tool, x1, y1, x2, y2, observer) {
  const box = await canvas(p).boundingBox();
  await p.locator('label:has([data-testid="toolbar-'+tool+'"])').first().click();
  await p.mouse.move(box.x+x1, box.y+y1);
  await p.mouse.down();
  await p.mouse.move(box.x+x2, box.y+y2, {steps:12});
  if (observer) await observer.locator(".drawing-previews polyline").waitFor({state:"attached"});
  await p.mouse.up();
  await p.waitForTimeout(250);
}

async function reloadShapes(p) {
  await p.reload();
  await saved(p);
  const ready = p.framesReceived.find(f => f.type === "ready");
  return ready.changes.filter(r => r.value).map(r => r.value.type).sort();
}

async function chatDuringDrawing(a,b,url,csrf) {
  const c = await login(chromium,process.env.BOARD_OBSERVER,process.env.BOARD_OBSERVER_PASSWORD,1310);
  const chat = url.replace(/\/boards$/, "");
  await c.goto(chat);
  await c.getByLabel("消息内容").waitFor();
  if (await button(c,"稍后阅读").count()) await button(c,"稍后阅读").click();
  const path = base+"/api/conversations/"+chat.split("/").at(-1)+"/messages";
  await c.evaluate(()=>{
    window.rendered = {};
    const observer = new MutationObserver(()=>{
      for (const el of document.querySelectorAll(".msg-text")) {
        const text = el.innerText.trim();
        if (text.startsWith("live-chat-")) window.rendered[text] ??= Date.now();
      }
    });
    observer.observe(document.body,{childList:true,subtree:true,characterData:true});
  });
  for (let k=0;k<3;k++) {
    const starts = {}, latency = [];
    async function post() {
      for (let i=0;i<20;i++) {
        const text = "live-chat-"+k+"-"+i;
        starts[text] = Date.now();
        const response = await a.request.post(path,{
          data:{text}, headers:{"X-CSRF-Token":csrf,"X-Convault-Space":sid},
        });
        assert(response.ok());
        latency.push(Date.now()-starts[text]);
        await a.waitForTimeout(50);
      }
    }
    async function paint(p,kind,x,y) {
      for (let j=0;j<4;j++) await draw(p,kind,x+j*12,y+k*19,x+j*12+75,y+63+k*19);
    }
    await Promise.all([paint(a,"rectangle",325,250),paint(b,"ellipse",99,241),post()]);
    await c.waitForFunction(n=>Object.keys(window.rendered).length>=n,(k+1)*20,{timeout:4500});
    const times = await c.evaluate(()=>window.rendered);
    const render = Object.keys(starts).map(text=>times[text]-starts[text]);
    assert(render.every(n=>n>=0));
    console.log("round",k+1,"first",render[0],"render p95",render.sort((x,y)=>x-y)[18],
      "max",Math.max(...render),"POST p95",latency.sort((x,y)=>x-y)[18]);
    await saved(a);
    await saved(b);
    await c.waitForTimeout(400);
  }
  assert.equal((await reloadShapes(a)).length,24);
  assert.equal(await c.locator(".msg-text").count(),60);
}

try {
  const a = await login(chromium, process.env.ADMIN_USERNAME || "admin", ADMIN_PASSWORD, 1310);
  const csrf = (await a.context().cookies(base)).find(c=>c.name.includes("cv_csrf")).value;
  const b = await login(webkit, BOARD_MEMBER, BOARD_MEMBER_PASSWORD, 402);
  async function newBoard(title) {
    const response = await a.request.post(base+"/api/conversations", {
      data:{title}, headers:{"X-CSRF-Token":csrf, "X-Convault-Space":sid},
    });
    assert(response.ok(), "Create test conversation");
    const url = base+"/#/w/"+sid+"/c/"+(await response.json()).id+"/boards";
    await Promise.all([open(a,url),open(b,url)]);
    await button(a,"2 人在线").waitFor();
    return url;
  }
  if (process.env.BOARD_OBSERVER) {
    assert(process.env.BOARD_OBSERVER_PASSWORD);
    await chatDuringDrawing(a,b,await newBoard("画图与聊天测试"),csrf);
    assert.deepEqual(errors,[]);
    console.log("Three-window test passed: 24 shapes and 60 messages.");
  }
  await newBoard("共绘回归测试");
  await draw(a,"rectangle",285,238,468,330,b);
  await b.locator('button[aria-label="适应画布"]:enabled').waitFor();
  await draw(b,"ellipse",115,462,241,532);
  await saved(b);
  await button(a,"撤销我的操作").click();
  await a.waitForTimeout(250);
  assert.deepEqual(await reloadShapes(b),["ellipse"]);
  await button(a,"重做我的操作").click();
  await a.waitForTimeout(250);
  await saved(a);

  // Concurrent inserts at the same layer should never be interpreted as conflicting edits.
  await a.context().setOffline(true);
  await a.getByText("正在连接白板…").waitFor();
  await draw(a,"diamond",545,215,646,298);
  await a.getByText("离线 · 1 项未同步").waitFor();
  await draw(b,"rectangle",94,197,249,246);
  await saved(b);
  await a.context().setOffline(false);
  await saved(a);
  await a.waitForTimeout(450);
  for (const p of [a,b]) {
    assert.equal(await p.locator(".drawing-conflict").count(),0);
    assert.deepEqual(await reloadShapes(p),["diamond","ellipse","rectangle","rectangle"]);
  }
  // A completed gesture must survive unmount even if the socket is still offline.
  await a.context().setOffline(true);
  await a.getByText("正在连接白板…").waitFor();
  await draw(a,"rectangle",335,425,490,499);
  await a.getByText("离线 · 1 项未同步").waitFor();
  await button(a,"返回对话").click();
  await a.locator(".drawing-stage").waitFor({state:"detached"});
  await a.context().setOffline(false);
  await a.locator(".conv-view-switch").getByText("白板").click();
  await saved(a);
  assert.deepEqual(await reloadShapes(b),["diamond","ellipse","rectangle","rectangle","rectangle"]);
  assert.deepEqual(errors,[]);
  console.log("Live board passed: preview, two authors, personal undo/redo, concurrent offline edits, reload, switching.");
} finally {
  await Promise.all(browsers.map(b=>b.close()));
}

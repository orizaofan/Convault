// Disposable local instance only. Changes the test admin's Steward. Scripted executor, real MCP and web UI.
import assert from "node:assert/strict";
import { chromium, webkit } from "playwright";

const { BASE_URL: base, ADMIN_PASSWORD, SHOTS } = process.env;
assert(ADMIN_PASSWORD && ["127.0.0.1", "localhost"].includes(new URL(base).hostname));
const width = Number(process.env.PHONE_WIDTH || 390), phone = width < 600;
const browser = await (phone && process.env.ENGINE !== "chromium" ? webkit : chromium).launch();
const page = await browser.newPage({isMobile:phone, hasTouch:phone, locale:"zh-CN",
  serviceWorkers:"block", viewport:{width,height:phone?740:850}, colorScheme:process.env.DARK?"dark":"light"});
const errors = [];
page.on("pageerror", e=>errors.push(e.message));
page.setDefaultTimeout(7000);
let csrf, executor;
async function api(path,data,method="POST") {
  const res=await page.request.fetch(base+"/api/"+path,{method,data,headers:{"X-CSRF-Token":csrf}});
  assert(res.ok(),path+" "+res.status());
  return res.json();
}
async function tool(name,args) {
  const r=await fetch(base+"/mcp",{method:"POST",headers:{"Content-Type":"application/json",
    Accept:"application/json, text/event-stream",Authorization:"Bearer "+executor.token},
    body:JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/call",params:{name,arguments:args}})});
  const res=(await r.json()).result;
  assert(!res.isError,name);
  return res.structuredContent;
}
async function layout(name) {
  await page.waitForTimeout(220);
  if (SHOTS) await page.screenshot({path:SHOTS+"/"+name+"-"+width+".png"});
  assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1 &&
    [...document.querySelectorAll(".correction-note,.correction-finding,summary")].every(e=>e.scrollWidth<=e.clientWidth+1)),name);
}
try {
  await page.goto(base);
  await page.locator('input[autocomplete="username"]').fill("admin");
  await page.getByLabel("密码").fill(ADMIN_PASSWORD);
  await page.getByRole("button",{name:"登录",exact:true}).click();
  await page.locator(".sidebar").waitFor({state:"attached"});
  csrf=(await page.context().cookies(base)).find(c=>c.name.endsWith("cv_csrf")).value;
  const stamp=Date.now().toString(36);
  const cid=(await api("conversations",{title:"周一排班"})).id;
  const path="conversations/"+cid+"/messages";
  const src=await api(path,{text:"384 单，每人最多处理 48 单。"});
  const reply=text=>api(path,{text,reply_to_message_id:src.id});
  await reply("内部测算 · 至少需要 8 人。");
  await reply("汇报摘要 · 现有 8 人刚好覆盖。");
  await reply("客户通知 · 周一照常服务。");
  executor=await api("tokens",{name:"管家 "+stamp,conversation_ids:[cid],
    permissions:["read","append_messages","upload_attachments","execute_work"]});
  await api("steward",{executor_token_id:executor.id,conversation_ids:[cid],actions:{propose:true},paused:false},"PUT");
  if (process.env.STALE_UI) {
    await page.route(`**/api/conversations/${cid}/messages?*`, async route => {
      const res=await route.fetch();
      await route.fulfill({response:res,headers:{...res.headers(),"x-convault-ui":"/assets/index-newer.js"}});
    });
  }
  await page.goto(base+"/#/c/"+cid);
  const row=page.locator("#msg-1");
  if(phone) await row.locator(".bubble").first().tap(); else await row.hover();
  await row.locator(".quote-btn").click();
  await page.locator(".composer textarea").fill("确认了，是 385 单，其他口径不变。");
  const optIn=page.getByRole("checkbox",{name:"核对关联影响"});
  assert.equal(await optIn.isChecked(),false);
  await optIn.check();
  if (process.env.STALE_UI) {
    await page.locator(".update-toast").waitFor();
    await layout("update");
    const banner=await page.locator(".update-toast").boundingBox();
    const send=await page.locator(".composer .send").boundingBox();
    assert(banner && send && (send.y+send.height<=banner.y || banner.y+banner.height<=send.y ||
      send.x+send.width<=banner.x || banner.x+banner.width<=send.x));
    await page.unroute(`**/api/conversations/${cid}/messages?*`);
  }
  await page.getByRole("button",{name:"发送",exact:true}).click();
  const note=page.locator(".correction-note");
  await page.getByText("待管家核对",{exact:true}).waitFor();
  const key=(await tool("list_my_work",{})).steward[0].correction_reviews[0];
  const data=await tool("steward_review_correction",key);
  assert.equal(data.targets.length,3);
  const findings=[
    {seq:2,status:"changed",original:"至少需要 8 人。",reason:"8 人最多处理 384 单。",draft:"至少需要 9 人。"},
    {seq:3,status:"changed",original:"现有 8 人刚好覆盖。",reason:"现有安排还差 1 单。",draft:"还差 1 单，处理方式待定。"},
    {seq:4,status:"unchanged",reason:"只写了服务时间。"}];
  assert((await tool("steward_review_correction",{...key,findings,impact:"8 人还差 1 单，至少需要 9 人。"})).saved);
  await note.getByText(/2 份建议修改/).waitFor();
  assert.equal(await note.locator("details[open]").count(),0);
  assert(!((await note.locator("summary").innerText()).includes("可保留")));
  await note.getByText("8 人还差 1 单，至少需要 9 人。").waitFor();
  await layout("folded");
  await note.locator("summary").click();
  await note.getByText("至少需要 9 人。",{exact:true}).scrollIntoViewIfNeeded();
  await note.locator(".correction-finding").last().scrollIntoViewIfNeeded();
  await layout("open");
  const sourceLink=note.getByRole("button",{name:"查看原文 #2"});
  assert.equal(await sourceLink.innerText(),"原文 #2");
  if(phone) {
    for(const el of [sourceLink,note.locator("summary")]) {
      const box=await el.boundingBox();
      assert(box && box.width>=44 && box.height>=44);
    }
  }
  if (phone) await page.setViewportSize({width,height:520});
  for (let i=0;i<(phone ? 2 : 1);i++) {
    await sourceLink.scrollIntoViewIfNeeded();
    if (i) assert.ok(await page.locator("#msg-2.highlight").count(), "repeat while highlight is active");
    await sourceLink.click();
    await page.waitForFunction(() => {
      const source=document.querySelector("#msg-2.highlight .bubble")?.getBoundingClientRect();
      return source && source.top>=48 && source.bottom<=document.querySelector(".composer").getBoundingClientRect().top;
    });
  }
  if (phone) await page.setViewportSize({width,height:740});
  await api(path,{reply_to_message_id:key.message_id,text:"再更正一下，386 单。需要重新确认对外排班。"});
  const previous=page.locator("#msg-5 .correction-history");
  await previous.locator("summary").waitFor();
  assert.equal(await previous.locator("details[open]").count(),0);
  await previous.locator("summary").click();
  await previous.getByText("8 人还差 1 单，至少需要 9 人。",{exact:true}).waitFor();
  const second=(await tool("list_my_work",{})).steward[0].correction_reviews[0];
  assert.notEqual(second.check_id,key.check_id);
  assert.equal((await tool("steward_review_correction",second)).previous.seq,5);
  await tool("steward_review_correction",{...second,findings:findings.map(f=>f.seq===3
    ? {seq:3,status:"uncertain",reason:"增派人手还需批准。"} : f),
    decision:"对外确认排班前，增派一人还是调整分配？"});
  await page.locator("#msg-6 .correction-decision").waitFor();
  await previous.waitFor({state:"detached"});
  assert.equal(await note.count(),1);
  await note.scrollIntoViewIfNeeded();
  await layout("decision");
  await note.locator("summary").click();
  await note.getByText("待确认",{exact:true}).scrollIntoViewIfNeeded();
  await note.getByText("可以保留",{exact:true}).waitFor();
  await layout("approval");
  await reply("撤回更正");
  await note.waitFor({state:"detached"});
  await page.reload();
  await page.locator("#msg-7").waitFor();
  assert.equal(await note.count(),0);
  if (phone) {
    const draft=page.locator("#msg-4");
    await draft.locator(".msg-text").tap();
    await draft.getByRole("button",{name:"消息 #4 的更多操作",exact:true}).tap();
    await page.getByRole("menuitem",{name:"编辑文字",exact:true}).tap();
    await draft.locator(".msg-edit textarea").fill("客户通知 · 正常服务。");
    await draft.locator(".msg-edit").getByRole("button",{name:"保存",exact:true}).tap();
    await draft.locator(".msg-edit").waitFor({state:"detached"});
    await page.waitForFunction(()=>getComputedStyle(document.querySelector("#msg-4 .msg-actions")).opacity==="0");
  }
  assert.deepEqual(errors,[]);
  console.log("PASS", browser.browserType().name(),width);
} catch(e) {
  if (SHOTS) await page.screenshot({path:SHOTS+"/error-"+width+".png"});
  throw e;
} finally {await browser.close();}

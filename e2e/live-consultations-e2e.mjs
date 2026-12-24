// Run only against an isolated local instance. Real requests and database, scripted MCP executor.
import assert from "node:assert/strict";
import { chromium, webkit } from "playwright";
const { BASE_URL: base, ADMIN_PASSWORD, SHOTS } = process.env;
assert(ADMIN_PASSWORD && ["127.0.0.1", "localhost"].includes(new URL(base).hostname));
const width = Number(process.env.PHONE_WIDTH || 390), phone = width < 600;
const stress = process.env.LONG_POST === "1";
const browser = await (phone && process.env.ENGINE !== "chromium" ? webkit : chromium).launch();
const config = { colorScheme:process.env.DARK === "1" ? "dark" : "light",locale:"zh-CN", isMobile:phone, hasTouch:phone, serviceWorkers:"block", viewport:{width,height:phone?740:850} };
const owner = await browser.newPage(config);
const dialog = owner.locator("dialog.consultations");
const panel = dialog.locator(".consult-sheet[open]");
const button = (name, page = dialog) => page.getByRole("button",{name,exact:true});
const errors = [];
const pages = [owner, await browser.newPage(config), await browser.newPage(config)];
if (!stress) pages.push(await browser.newPage(config));
for (const page of pages) {
  page.setDefaultTimeout(6500);
  page.on("pageerror", e => errors.push(e.message));
}
async function layout(name,page=owner) {
  await page.waitForTimeout(230);
  if (SHOTS) await page.screenshot({path:SHOTS+"/"+name+"-"+width+".png", fullPage:page!==owner});
  assert(await page.evaluate(() => document.documentElement.scrollWidth<=innerWidth+1 &&
    [...document.querySelectorAll(".consultations,.consult-body,.consult-sheet[open],.consult-selection")].every(e=>e.scrollWidth<=e.clientWidth+1)),name);
}
let csrf,executor;
async function create(path,data) {
  const res=await owner.request.post(base+"/api/"+path,{data,headers:{"X-CSRF-Token":csrf}});
  assert(res.ok(),path+" "+res.status());return res.json();
}
async function tool(name,args) {
  const r=await fetch(base+"/mcp",{method:"POST",headers:{"Content-Type":"application/json",
    Accept:"application/json, text/event-stream",Authorization:"Bearer "+executor.token},
    body:JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/call",params:{name,arguments:args}})});
  const res=(await r.json()).result;
  assert(!res.isError,name);return res.structuredContent;
}
try {
  await owner.goto(base);
  await owner.locator('input[autocomplete="username"]').fill("admin");
  await owner.getByLabel("密码").fill(ADMIN_PASSWORD);
  await button("登录",owner).click();
  await owner.locator(".sidebar").waitFor({state:"attached"});
  csrf=(await owner.context().cookies(base)).find(c=>c.name.endsWith("cv_csrf")).value;
  const key=Date.now().toString(36);
  const cid=(await create("conversations",{title:"内部工作坊 "+key})).id;
  const body="方案 A　分享 50 分钟，讨论 30 分钟\n方案 B　分享 35 分钟，讨论 45 分钟\n\n两种安排都包含 10 分钟休息。";
  const attachment_ids=[];
  if (stress) {
    const picture=await owner.request.post(base+"/api/conversations/"+cid+"/uploads?filename=private.png",{
      headers:{"X-CSRF-Token":csrf,"Content-Type":"image/png"},
      data:Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=","base64")
    });
    assert.equal(picture.status(),201);
    attachment_ids.push((await picture.json()).id);
  }
  await create("conversations/"+cid+"/messages",{text:body,attachment_ids});
  executor=await create("tokens",{name:"对照助手 "+key,conversation_ids:[cid],
    permissions:["read","append_messages","upload_attachments","execute_work"]});
  await owner.goto(base+"/#/c/"+cid);
  const row=owner.locator("#msg-1");
  if(phone) await row.locator(".bubble").first().tap(); else await row.hover();
  await row.locator(".msg-actions .menu-btn").click();
  await owner.getByRole("menuitem",{name:"征询意见…",exact:true}).click();
  assert.equal(await dialog.getByLabel("帖子正文").inputValue(),body);
  await dialog.getByLabel("征询问题").fill("90 分钟的分享会，留多久讨论？");
  const copy=dialog.getByLabel("帖子正文");
  const postBody=stress ? body+"\n"+"LongText".repeat(700) : body;
  if (stress) {
    // Short edits must not collapse and remeasure both fields on every input.
    const question=dialog.getByLabel("征询问题");
    await question.focus();
    const probe=await dialog.evaluateHandle(el=>{
      let writes=0;
      const observer=new MutationObserver(records=>{ writes+=records.length; });
      const selector=CSS.supports("field-sizing: content") ? "textarea" : ".consult-copy";
      el.querySelectorAll(selector).forEach(field=>observer.observe(field,{attributeFilter:["style"]}));
      return ()=>{ observer.disconnect(); return writes; };
    });
    for (const text of ["请","补","充"]) await owner.keyboard.insertText(text);
    assert((await question.inputValue()).includes("请补充"));
    assert.equal(await probe.evaluate(finish=>finish()),0,"no redundant draft resizing");
    await probe.dispose();
    await question.fill("排版测试 "+"W".repeat(74));
    await copy.fill("长".repeat(8001));
    assert(await button("预览").isDisabled());
    const expanded=await copy.evaluate(el=>new Promise(resolve=>requestAnimationFrame(()=>resolve(el.clientHeight))));
    await copy.fill("甲乙");
    await owner.waitForFunction(height=>document.querySelector(".consult-copy").clientHeight<height,expanded);
    await copy.evaluate(el=>el.setSelectionRange(1,1));
    await owner.keyboard.insertText("中");
    assert.equal(await copy.inputValue(),"甲中乙");
    assert(await copy.evaluate(el=>document.activeElement===el && el.selectionStart===2 && el.selectionEnd===2));
    await copy.fill(postBody);
    await owner.setViewportSize({width,height:360});
    await layout("short");
    assert(await copy.evaluate(el=>{
      const frame=el.parentElement.getBoundingClientRect(), end=el.getBoundingClientRect().bottom;
      return end>frame.top+24 && end<=frame.bottom+1;
    }),"end of draft is visible in a short viewport");
    // WebKit can report equal scrollWidth and clientWidth even when it clips the last word.
    if (browser.browserType()===webkit) assert(await copy.evaluate(el=>{
      el.setSelectionRange(el.value.length,el.value.length);
      getSelection().modify("move","backward","lineboundary");
      const lastLine=el.value.slice(el.selectionStart);
      el.setSelectionRange(el.value.length,el.value.length);
      const ctx=document.createElement("canvas").getContext("2d"), style=getComputedStyle(el);
      ctx.font=style.fontSize+" "+style.fontFamily;
      ctx.textRendering=style.textRendering;
      return lastLine.length>0 && ctx.measureText(lastLine).width<=el.clientWidth+2;
    }),"final line fits across the editor");
    assert(await button("预览").evaluate(el=>el.getBoundingClientRect().top>=0));
    assert(await dialog.locator(".consult-settings").evaluate(el=>el.getBoundingClientRect().bottom<=innerHeight));
    await owner.setViewportSize(config.viewport);
    await dialog.getByLabel("private.png").check();
  }
  await dialog.locator(".consult-settings").click();
  await button("发群收多份").click();
  await button("关闭",panel).click();
  await layout("draft");
  await button("预览").click();await layout("preview");
  await button("返回修改").click();
  assert.equal(await copy.inputValue(),postBody);
  if (stress) assert(await dialog.getByLabel("private.png").isChecked());
  assert((await dialog.locator(".consult-settings").innerText()).includes("收多份"));
  await button("预览").click();
  await button("生成链接").click();
  const link=await dialog.getByLabel("征询链接").inputValue();
  await button("关闭").click();
  const texts=["第一次来的朋友需要背景，倾向方案 A。","倾向 B，想多聊实际问题。"];
  if(stress) texts[0]+="W".repeat(1100);
  else texts.push("建议先征集问题，再决定案例分享的时长。");
  for (const [idx,page] of pages.slice(1).entries()) {
    await page.goto(link);
    if (stress) {
      await page.getByRole("link",{name:"EN"}).click();
      await page.getByRole("button",{name:"Submit feedback"}).waitFor();
      await page.getByRole("link",{name:"中文"}).click();
      await page.locator("article img").evaluate(e=>e.decode());
      assert(!(await page.content()).includes("private.png"));
      await page.setViewportSize({width,height:360});
    }
    const contents=await page.locator("body").innerText();
    assert(!contents.includes("内部工作坊")&&!texts.some(t=>contents.includes(t)));
    await page.locator("textarea").fill(texts[idx]);await layout("visitor",page);
    await button("提交建议",page).click();
    await page.getByText("已收到你的意见").waitFor();
    if(stress) await page.setViewportSize(config.viewport);
    if (!stress && idx === 0) {
      await openList();
      await button("请 AI 分析").waitFor();
    }
    if (stress && idx === 0) {
      await openList();
      await button("请 AI 分析").click();
      await button("确认发送").waitFor();
    }
    if (!stress && idx === 1) {
      // No manual refresh: the single-reply action must become a comparison.
      await button("请 AI 对照").waitFor({timeout:12000});
    }
  }
  async function openList(){
    await button("会话操作",owner).click();
    await owner.getByRole("menuitem",{name:"征询帖",exact:true}).click();
    await dialog.locator(".consult-post").first().click();
  }
  if (stress) {
    // Closing the sheet after the transition from one to many retains the original choice.
    await button("新增 1 条未选，查看",panel).waitFor({timeout:12000});
    await button("关闭",panel).click();
    const checks = dialog.getByRole("checkbox");
    assert.deepEqual(await checks.evaluateAll(inputs=>inputs.map(i=>i.checked)),[true,false]);
    await button("取消").click();
  }
  else {
    // Reply #3 arrived while already looking at the first two.
    await button("请 AI 对照").click();
    await dialog.getByRole("checkbox",{name:/意见 #3/}).waitFor();
    await button("取消").click();
  }
  await dialog.getByText(texts[1]).waitFor();await layout("feedback");
  assert.equal(await dialog.getByRole("checkbox").count(),0);
  await button("查看原帖").click();
  assert.equal(await dialog.locator(".consult-body > .consult-text").innerText(),postBody);
  await button("收起原帖").click();
  await button("收集中").click();
  await button("刷新").click();
  await panel.waitFor({state:"hidden"});
  await button("请 AI 对照").click();
  await dialog.getByRole("checkbox").last().check();
  await button("取消").click();
  assert.equal(await dialog.getByRole("checkbox").count(),0);
  await button("请 AI 对照").click();
  assert(await button("下一步").isDisabled());
  await dialog.getByRole("checkbox").first().check();
  await button("下一步 · 1").click();
  await button("确认发送").waitFor();await layout("compare");
  assert(!(await panel.innerText()).includes(texts[1]));
  assert((await panel.innerText()).includes(texts[0]));
  await button("关闭",panel).click();
  assert(await dialog.getByRole("checkbox").first().isChecked());
  if (stress) {
    await dialog.getByRole("checkbox").last().check();
    await button("下一步 · 2").click();
    assert((await panel.innerText()).includes(texts[1]));
    await owner.setViewportSize({width:740,height:320});
    await layout("landscape");
    assert(await button("确认发送").evaluate(el=>el.getBoundingClientRect().bottom<=innerHeight-8));
    await button("关闭",panel).click();
    await owner.setViewportSize(config.viewport);
    await dialog.getByRole("checkbox").last().uncheck();
  }
  if (!stress) await dialog.getByRole("checkbox").last().check();
  await button(stress ? "下一步 · 1" : "下一步 · 2").click();
  if (!stress) {
    assert((await panel.innerText()).includes(texts[2]));
    assert(!(await panel.innerText()).includes(texts[1]));
    await layout("selected");
    // A response during confirmation must be discoverable without broadening consent.
    const late = "只在确认时出现的新意见";
    await pages[1].goto(link);
    await pages[1].locator("textarea").fill(late);
    await button("提交建议",pages[1]).click();
    await pages[1].getByText("已收到你的意见").waitFor();
    const viewNew = button("新增 1 条未选，查看",panel);
    await viewNew.waitFor({timeout:12000});
    assert(!(await panel.innerText()).includes(late));
    await layout("new");
    await viewNew.click();
    const checks = dialog.getByRole("checkbox");
    await checks.nth(3).waitFor();
    await dialog.locator(".consult-reply").nth(3).getByText("新增",{exact:true}).waitFor();
    await layout("located");
    assert.deepEqual(await checks.evaluateAll(inputs=>inputs.map(i=>i.checked)),[true,false,true,false]);
    await button("下一步 · 2").click();
    await button("确认发送").waitFor();
    assert(!(await panel.innerText()).includes(late));
  }
  let originalId;
  if (process.env.DROP_RECEIPT === "1") {
    await owner.route("**/consultations/*/compare",async route=>{
      const first=await route.fetch();
      assert.equal(first.status(),201);
      originalId=(await first.json()).work_item.work_item_id;
      await route.abort("failed");
    },{times:1});
    await button("确认发送").click();
    await dialog.getByRole("alert").waitFor();
  }
  const response=owner.waitForResponse(r=>r.url().endsWith("/compare"));
  await button("确认发送").click();
  const saved=await response;assert.equal(saved.status(),201);
  const wid=(await saved.json()).work_item.work_item_id;
  if (originalId) assert.equal(wid,originalId);
  const claim=await tool("claim_work_item",{work_item_id:wid,idempotency_key:key+"-claim"});
  const expected=texts.map((text,i)=>({number:i+1,text})).filter(r=>r.number!==2);
  assert.deepEqual(claim.context.instructions[0].consultation.opinions,expected);
  assert(!JSON.stringify(claim).includes(texts[1]));
  const summary=stress ? "意见 #1 重视背景讲解，倾向 A。请发起人决定。"
    : "意见 #1 倾向多讲背景，#3 建议先收集问题再分配时间。请发起人决定。";
  await tool("submit_work_result",{run_id:claim.run_id,lease_token:claim.lease_token,summary,idempotency_key:key+"-finish"});
  await owner.locator("#msg-3").getByText(summary,{exact:false}).first().waitFor({state:"attached",timeout:12000});
  await owner.keyboard.press("Escape");
  await openList();
  await button("收集中").click();
  await button("结束收集，保留阅读").click();
  await button("结束收集").click();
  await button("已结束").waitFor();
  await pages[1].goto(link);await pages[1].getByText("本轮征询已结束。").waitFor();
  await button("已结束").click();await button("撤销链接").click();await button("撤销链接").click();
  await dialog.getByText(/已撤销/).waitFor();
  assert.equal((await pages[1].goto(link)).status(),410);
  await button("征询帖").click();
  await button("新建征询帖").click();
  await dialog.getByLabel("征询问题").fill("还有哪些地方需要调整？");
  await button("预览").click();await button("生成链接").click();
  const single=await dialog.getByLabel("征询链接").inputValue();
  assert.notEqual(single,link);
  const a=pages[1],b=pages[2];
  await Promise.all([a.goto(single),b.goto(single)]);
  await a.locator("textarea").fill("优先保留现场讨论。");
  await b.locator("textarea").fill("这条应提示已收满。");
  await button("提交建议",a).click();
  await a.getByText("已收到你的意见").waitFor();
  await button("提交建议",b).click();
  await b.getByText("本轮征询已结束").waitFor();
  await button("查看征询帖").click();
  await dialog.locator(".consult-post").first().click();
  await dialog.getByText("优先保留现场讨论。").waitFor();
  assert.equal(await dialog.locator(".consult-reply").count(),1);
  await button("请 AI 分析").click();
  await panel.getByText(/优先保留现场讨论/).waitFor();
  await owner.keyboard.press("Escape");
  await panel.waitFor({state:"hidden"});
  // An update notification used to intercept taps on the mobile selection toolbar.
  if (phone && stress) await owner.route("**/consultations?offset=*",async route=>{
    const response=await route.fetch();
    await route.fulfill({response,headers:{...response.headers(),"x-convault-ui":"/assets/index-newer.js"}});
  },{times:1});
  await button("征询帖").click();
  await button("关闭").click();
  if (phone && stress) await owner.locator(".update-toast").waitFor();
  if(phone) await row.locator(".bubble").first().tap(); else await row.hover();
  await row.locator(".msg-actions .menu-btn").click();
  await owner.getByRole("menuitem",{name:"多选消息…",exact:true}).click();
  await owner.locator("#msg-3 .bubble").first().click();
  await button("分享所选…",owner).click();
  await button("改为征询意见…",owner).click();
  const selection=await dialog.getByLabel("帖子正文").inputValue();
  assert.equal(selection,body+"\n\n"+summary);
  await button("返回").click();
  assert.deepEqual(errors,[]);console.log("PASS",width,browser.browserType().name());
} catch(e) {
  if(SHOTS) for(const [i,page] of pages.entries())await page.screenshot({path:SHOTS+"/failure-"+width+"-"+i+".png"}).catch(()=>{});
  throw e;
} finally {await browser.close()}

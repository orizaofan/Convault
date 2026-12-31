// Real isolated-backend transitions, scripted MCP executors (not model agents).
// No reload to make state changes appear. Carbon reviews the assertions and raw results.
import { chromium, webkit } from 'playwright';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
const BASE=process.env.BASE_URL ?? 'http://127.0.0.1:18809';
const browser=await ({chromium,webkit}[process.env.BROWSER ?? 'chromium']).launch();
// Keep WebKit's service worker from bypassing the synthetic phase routes below.
const ctx=await browser.newContext({viewport:{width:1440,height:950},locale:"zh-CN",serviceWorkers:'block'});
const page=await ctx.newPage();
const errors=[]; page.on('pageerror',e=>errors.push(e.message));
await page.goto(BASE);
await page.locator('input[autocomplete="username"]').fill(process.env.ADMIN_USERNAME ?? "admin");
await page.getByLabel('密码').fill(process.env.ADMIN_PASSWORD);
await page.getByRole('button',{name:'登录',exact:true}).click();
await page.locator('.sidebar').waitFor();
const api=async(method,path,data)=>{
 const csrf=(await ctx.cookies(BASE)).find(c=>c.name==='cv_csrf')?.value;
 const r=await page.request.fetch(BASE+path,{method,data,headers:{'X-CSRF-Token':csrf}});
 assert(r.ok(),`${method} ${path}: ${r.status()} ${await r.text()}`); return r.json();
};

// Explicitly MOCKED phase payloads: verifies the actual React surfaces, not backend phase generation.
let cid,wid;const tokens=[];
try {
 cid=(await api('POST','/api/conversations',{title:'Phase matrix QA '+crypto.randomUUID().slice(0,8)})).id;
 const t=await api('POST','/api/tokens',{name:'Phase matrix scripted fixture',conversation_ids:[cid],permissions:['read','execute_work'],expires_in_days:1});tokens.push(t.id);
 wid=(await api('POST',`/api/conversations/${cid}/work-items`,{title:'Phase matrix',instructions:'Synthetic mocked phase matrix.',material_ids:[],executor_token_id:t.id})).work_item.work_item_id;
 const original=await api('GET',`/api/work-items/${wid}`);
 const phases=[
  ['needs_answer','waiting_for_user','doubt','等你回答'],['executor_revoked','in_progress','alert','执行者已失去权限'],['executor_unavailable','pending','alert','执行者不可用'],['stalled','in_progress','alert','可能已中断'],['failed','failed','alert','失败'],['unassigned','pending','alert','未指定执行者'],['waiting_capability','pending','alert','缺少能力'],['waiting_executor','pending','alert','执行端未连接'],['additions_pending','completed','doubt','补充待处理'],['result_new','completed','notify','新结果'],['running','in_progress','orbit','进行中'],['waiting_capacity','pending','eclipse','排队中'],['waiting_claim','pending','eclipse','待领取'],['delivered','completed','idle','已交付'],['cancelled','cancelled','idle','已取消']
 ];
 let n=0,current=original.work_item,hold=false,release,held,omit=false,detailHold=false,holdGlobal=false;
 const detailReleases=[],globalReleases=[];let extras=[];
 const payload=()=>({sections:[{key:'in_motion',items:omit?[]:[current,...extras]}],attention:0});
 await page.route('**/api/work-items/continue',async route=>{
  const body=payload();
  if(holdGlobal)await new Promise(r=>globalReleases.push(r));
  if(hold){hold=false;held=true;await new Promise(r=>{release=r})}
  await route.fulfill({json:body});
 });
 await page.route(`**/api/conversations/${cid}/work-items`,route=>route.fulfill({json:{items:[current,...extras]}}));
 await page.route(`**/api/work-items/${wid}`,async route=>{
  if(detailHold)await new Promise(r=>detailReleases.push(r));
  await route.fulfill({json:{...original,work_item:current}});
 });
 const header='.conv-header .conv-avatar svg.character',row=`.sidebar a[href="#/c/${cid}"] svg.character`,detail='.work-title-row svg.character';
 const setPhase=([code,status,state,label])=>{current={...original.work_item,status,updated_at:new Date(Date.now()+ ++n*1000).toISOString(),outstanding_inputs:code==='additions_pending'?1:0,phase:{code,new_result:code==='result_new',outstanding_inputs:code==='additions_pending'?1:0}};return {code,state,label}};
 setPhase(phases[0]);await page.evaluate(h=>{location.hash=h},`/c/${cid}/w/${wid}`);
 const tick=()=>page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
 const check=async(state,label)=>{
  await page.waitForFunction(({sels,state})=>sels.every(s=>document.querySelector(s)?.dataset.state===state),{sels:[header,row,detail],state},{timeout:20000});
  // Consecutive phases can share the same icon. Wait for the actual status text too.
  await page.locator('.work-title-row .work-status').filter({hasText:label}).waitFor({timeout:10000});
 };
 for(const p of phases){const {code,state,label}=setPhase(p);await tick();await check(state,label);
  await page.getByRole('button',{name:'关闭任务面板',exact:true}).click();
  const strip=page.locator('.work-strip svg.character');
  if(['pending','in_progress','waiting_for_user'].includes(p[1]) || code==='additions_pending') await page.locator(`.work-strip svg[data-state="${state}"]`).waitFor();
  else assert.equal(await strip.count(),0,'finished task without additions has no strip');
  await page.locator('.work-toggle').click();
  const back = page.getByRole('button',{name:'返回任务列表',exact:true});
  const cancelled = page.locator('.work-panel details > summary', {hasText:'已取消的任务'});
  await back.or(page.locator('.work-row:visible').first()).or(cancelled).first().waitFor();
  if(await back.isVisible()) await back.click();
  if(code==='cancelled') await cancelled.click();
  await page.locator(`.work-row svg[data-state="${state}"]`).waitFor();
  await page.locator('.work-row',{hasText:'Phase matrix'}).click();await check(state,label);
  if(code.startsWith('waiting_')&&(code==='waiting_claim'||code==='waiting_capacity'))assert.equal(await page.locator(`.sidebar a[href="#/c/${cid}"] .conv-work-pill .task-orbit path`).count(),0);
  await page.locator('.sidebar .list-tabs').getByRole('button',{name:'任务',exact:true}).click();
  await page.locator(`.sidebar .work-item-row[href="#/c/${cid}/w/${wid}"] svg[data-state="${state}"]`).waitFor();
  const taskRow=page.locator(`.sidebar .work-item-row[href="#/c/${cid}/w/${wid}"]`);
  const mark=taskRow.locator('.task-progress');
  if(code==='delivered') {
    assert.equal(await mark.getAttribute('data-symbol'),'check');
    assert.equal(await taskRow.locator('.row-unread').count(),0,'read history has no unread dot');
  }
  if(code==='result_new' || code==='additions_pending') await mark.waitFor();
  await page.locator('.sidebar .list-tabs').getByRole('button',{name:'会话',exact:true}).click();
  await page.getByRole('button',{name:'返回任务列表',exact:true}).click();
  if(code==='cancelled') await cancelled.click();
  await page.locator(`.work-row svg[data-state="${state}"]`).waitFor();
  await page.locator('.work-row',{hasText:'Phase matrix'}).click();
  await check(state,label);
  console.log('[MOCKED] PASS',code,'=>',state,'header/sidebar/detail/visible strip/panel list/sidebar task list');
 }
 setPhase(phases[10]);extras=[{...current,work_item_id:'wi_same_mock'}];await tick();await check('orbit','进行中');
 extras=[{...extras[0],executor:{...current.executor,token_id:'different-executor'}}];await tick();
 await page.waitForFunction(({header,row})=>[header,row].every(s=>document.querySelector(s)?.dataset.state==='binary'),{header,row});
 extras=[{...extras[0],status:'cancelled',phase:{code:'cancelled',new_result:false,outstanding_inputs:0}}];await tick();await check('orbit','进行中');
 console.log('[MOCKED] PASS parallel expression counts distinct executors, not tasks');
 // A previous global-list response arrives after a detail has observed a question.
 setPhase(phases[10]);await tick();await check('orbit','进行中');
 hold=true;await tick();await page.waitForFunction(()=>true);while(!held)await new Promise(r=>setTimeout(r,10));
 setPhase(phases[0]);await tick();await check('doubt','等你回答');release();
 await page.waitForTimeout(1200);await check('doubt','等你回答');console.log('[MOCKED] PASS older response cannot revert newer question');
 // Keep Round 1 on screen while the summary announces Round 2; only displayed Round 2 may be marked seen.
 const seenIds=[];
 await page.route(`**/api/work-items/${wid}/seen`,async route=>{
  seenIds.push(route.request().postDataJSON().result_message_id);
  current={...current,phase:{...current.phase,code:'delivered',new_result:false}};
  await route.fulfill({json:{work_item_id:wid,phase:current.phase}});
 });
 original.latest_result={seq:1,message_id:'msg-mock-r1',kind:'result',text:'Mock Round 1',created_at:new Date().toISOString(),by:{kind:'token',token_id:t.id,token_name:'Fixture'},files:[],round:1};
 original.results=[original.latest_result];setPhase(phases[13]);current.latest_result_message_id='msg-mock-r1';await tick();await check('idle','已交付');
 await page.getByText('Mock Round 1',{exact:true}).first().waitFor();
 detailHold=true;setPhase(phases[9]);current.latest_result_message_id='msg-mock-r2';
 await tick();await check('notify','新结果');assert.deepEqual(seenIds,[],'old rendered result must not be marked as the new round');
 original.latest_result={...original.latest_result,seq:2,message_id:'msg-mock-r2',text:'Mock Round 2',round:2};original.results.push(original.latest_result);
 detailHold=false;for(const r of detailReleases)r();
 await page.getByText('Mock Round 2',{exact:true}).first().waitFor();await check('idle','已交付');
 assert.equal(await page.locator('.work-sec[aria-label="最新结果"] h5 .tag').count(),0,'read result loses the new label');
 assert(seenIds.length>0 && seenIds.every(x=>x==='msg-mock-r2'));console.log('[MOCKED] PASS only the displayed new result is marked seen');
 // A task can be created and completed between two polls of an already-open conversation.
 await page.getByRole('button',{name:'关闭任务面板',exact:true}).click();
 await page.evaluate(header=>{window.fastStates=[];new MutationObserver(()=>window.fastStates.push(document.querySelector(header)?.dataset.state)).observe(document.querySelector(header),{attributes:true,attributeFilter:['data-state']})},header);
 holdGlobal=true;current={...current,work_item_id:'wi_fast_mock',latest_result_message_id:'msg-fast-mock',updated_at:new Date(Date.now()+100000).toISOString(),phase:{code:'result_new',new_result:true,outstanding_inputs:0}};
 // Mocked results do not emit a server event. Resume the tab while the global response is held.
 await tick();
 await page.waitForFunction(()=>window.fastStates.includes('burst'),null,{timeout:10000});
 holdGlobal=false;for(const r of globalReleases)r();
 console.log('[MOCKED] PASS fast first result bursts before global list catches up');
 // A cancelled/seen record can disappear from the capped continue listing.
 await page.evaluate(()=>{location.hash='/'});omit=true;await tick();
 await page.waitForFunction(row=>document.querySelector(row)?.dataset.state==='idle',row,{timeout:15000});
 console.log('[MOCKED] PASS omitted inactive task leaves no phantom active avatar');
 assert.deepEqual(errors,[],'page errors');
}finally{
 await page.unrouteAll({behavior:'ignoreErrors'});
 for(const t of tokens)await api('DELETE',`/api/tokens/${t}`).catch(()=>{});
 if(cid)await api('DELETE',`/api/conversations/${cid}`).catch(()=>{});
 await browser.close();
}

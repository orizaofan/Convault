import { chromium, webkit } from 'playwright';
import assert from 'node:assert/strict';
import { mockApi, conversation, conversationResponses, prefix, message, file } from './conversation-fixture.mjs';
const base=process.env.BASE_URL || 'http://localhost:56123';
for (const [engine,width] of [[chromium,1280],[webkit,390]]) {
 const browser=await engine.launch();
 try {
  const page=await browser.newPage({viewport:{width,height:900},locale:'zh-CN',serviceWorkers:'block'});
  page.setDefaultTimeout(8000);
  const errors=[]; page.on('pageerror', e=>errors.push(String(e)));
  const agents=['研究','核实','汇总'].map((name,i)=>({token_id:'tok_'+i,name,permissions:['read','execute_work'],presence:'polling',has_access:true}));
  const summary={work_item_id:'wi_final',title:'项目报告',status:'completed',conversation_id:conversation.id,latest_result_message_id:'msg_result',created_at:message.created_at,updated_at:message.created_at};
  const view={summary_work_item_id:'wi_final',summary_title:summary.title,reviewer_user_id:1,reviewer_name:'mobile-reader',can_confirm:true,can_edit:true,evidence:'a'.repeat(64),state:'pending_confirmation',basis_changed:false,confirmations:[],omissions:[],missing_branch_count:0,summary,branches:[0,1].map(i=>({...summary,work_item_id:'wi_'+i,title:'分工'+i}))};
  const ov={work_item:summary,collaboration:view,instructions:[],questions:[],results:[],materials:[],next_actions:[],not_yet_incorporated_seqs:[],runs:[],current_run:null,latest_result:null,relationships:[]};
  const staged = { ...file, id: 'att_review', message_id: null, original_name: '待核对.txt' };
  if (width === 390) await page.addInitScript(attachment => {
    if (sessionStorage.getItem("cv-review-test")) return;
    sessionStorage.setItem("cv-review-test", "1");
    localStorage.setItem("convault.draft.u1.uploads:" + attachment.conversation_id, JSON.stringify({
      at: Date.now(), v: [{ key: "review", attachment, name: attachment.original_name, type: "text/plain", size: 128 }],
    }));
  }, staged);
  await mockApi(page,{"/api/config": { coordinated_attachments: true, max_message_chars: 50000, max_attachments_per_message: 32 },
    "/api/attachments/att_review": staged, ...conversationResponses(conversation,[],[]),[prefix+'/executors']:{executors:agents},[prefix+'/schedules']:{items:[]},'/api/work-items/wi_final':ov,'/api/work-items/wi_final/collaboration':view,'/api/work-items/wi_final/traces':{items:[]}});
  const payloads=[];
  await page.route('**'+prefix+'/coordinated-work', route=>{payloads.push(route.request().postDataJSON());return route.fulfill(payloads.length===1?{status:503,json:{detail:'retry collaboration'}}:{status:201,json:ov});});
  await page.route('**/api/work-items/wi_final/confirmation',route=>{assert.deepEqual(route.request().postDataJSON(),{result_message_id:'msg_result',evidence_token:'a'.repeat(64)});view.state='confirmed';view.confirmations=[{result_message_id:'msg_result',name:'mobile-reader',at:message.created_at}];return route.fulfill({json:view});});
  await page.goto(base+'/#/c/'+conversation.id);await page.getByRole('button',{name:'会话操作'}).click();await page.getByRole('menuitem',{name:/^任务/}).click();
  await page.getByRole('button',{name:'新建任务',exact:true}).click();
  await page.getByLabel('要做什么',{exact:true}).fill('共同目标');
  await page.getByRole('button',{name:'分工汇总',exact:true}).click();
  if (width === 390) {
    await page.getByRole('button', {name:'加入输入框的 1 个附件'}).click();
    await page.getByRole('button', {name:'移回输入框'}).waitFor();
    assert.equal(payloads.length,0);
  }
  await page.getByLabel('研究' ,{exact:true}).check();await page.getByLabel('核实',{exact:true}).check();
  assert.equal(await page.getByRole('button',{name:'分工汇总',exact:true}).getAttribute('aria-pressed'),'true');
  assert.equal(await page.locator('.work-create').getByRole('textbox').count(),1,'Only the goal needs typing');
  await page.getByText('调整协调与确认人（可选）',{exact:true}).click();
  assert.equal(await page.locator('.work-create').getByRole('textbox').count(),1,'Optional settings must not add text forms');
  await page.getByRole('button',{name:'关闭任务面板'}).click();await page.goto(base+'/#/c/'+conversation.id);await page.getByRole('button',{name:'会话操作'}).click();await page.getByRole('menuitem',{name:/^任务/}).click();
  const resume=page.getByRole('button',{name:'继续编辑任务草稿',exact:true});await page.locator('.work-create').or(resume).first().waitFor();if(await resume.isVisible()) await resume.click();
  assert.equal(await page.getByLabel('要做什么',{exact:true}).inputValue(),'共同目标');
  const submit=page.getByRole('button',{name:'开始协作',exact:true});
  await submit.click();await page.getByRole('alert').filter({hasText:'retry collaboration'}).waitFor();
  assert.equal(await page.getByLabel('要做什么',{exact:true}).inputValue(),'共同目标');
  await page.screenshot({path:`/tmp/cv-collaboration-plan-${width}.png`,fullPage:true});await page.getByRole("button",{name:"原样重试",exact:true}).click();
  await page.getByText('分工交付 2/2', {exact:true}).waitFor();
  assert.equal(await page.locator('.collaboration-branches .work-status').count(),2);
  await page.getByRole('button',{name:'确认采用这版成果'}).click();await page.getByText('成果已确认采用',{exact:true}).waitFor();
  assert.deepEqual(payloads[0].attachment_ids, width === 390 ? ['att_review'] : undefined);
  assert.deepEqual(payloads[0],payloads[1]);assert.deepEqual(payloads[0].executor_token_ids,['tok_0','tok_1']);assert.equal(payloads[0].coordinator_token_id,'tok_0');assert.ok(!payloads[0].branches);assert.equal(payloads[0].title,'共同目标');
  assert(await page.locator('.work-panel').evaluate(el=>el.scrollWidth<=el.clientWidth+1),'panel overflow');
  await page.screenshot({path:`/tmp/cv-collaboration-result-${width}.png`,fullPage:true});assert.deepEqual(errors,[]);
  await page.goto('about:blank');console.log(engine.name(),width,'collaboration flow passed');
 } finally {await browser.close();}
}

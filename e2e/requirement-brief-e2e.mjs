// BASE_URL=http://127.0.0.1:5173 node e2e/requirement-brief-e2e.mjs
// UI contract tests with mocked APIs; backend fencing is covered by test_requirement_regressions.py.
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { mockApi, conversation, message, conversationResponses, list } from './conversation-fixture.mjs';
const base = process.env.BASE_URL ?? 'http://127.0.0.1:5173';
const conv = { ...conversation, title: '需求简报验收' };
const brief = {status:'pending_confirmation',version:1,title:'已讨论的要求',objective:'导出已确认的内容',
  requirements:['保留全部附件'],exclusions:['不生成 PDF'],deliverables:['可下载文件'],open_questions:[],
  evidence:'a'.repeat(64),source_messages:[],attachment_ids:[],created_by:{user_id:1},
  reviewers:[{kind:'user',user_id:1,name:'mobile-reader'}],responses:[],history:[],dispatched_work_item_ids:[],
  summarizer:{token_id:'tok_test',token_name:'提炼助手',request_id:'reqrun_test'}};
const msg = {...message,text:'确认需求',attachments:[],requirement_brief:brief};
for (const [name, engine, viewport] of [['desktop',chromium,{width:1280,height:900}],['mobile-webkit',webkit,{width:402,height:874}]]) {
  const browser = await engine.launch();
  try {
    const context = await browser.newContext({viewport,locale:'zh-CN',serviceWorkers:'block',
      ...(name.startsWith('mobile')?{isMobile:true,hasTouch:true}:{})});
    const errors=[];
    async function open(b=brief) {
      const page=await context.newPage();page.setDefaultTimeout(7000);
      page.on('pageerror',e=>errors.push(e.message));
      await mockApi(page,{...conversationResponses(conv,[{...msg,requirement_brief:b}],[]),
        [`/api/conversations/${conv.id}/schedules`]:list([])});
      await page.goto(base+'/#/c/'+conv.id);
      return page;
    }
    const page=await open();
    await page.getByRole('button',{name:'修订并升级为 v2',exact:true}).click();
    const editor=page.locator('.req-brief-editor');
    const fields=()=>editor.locator('input:not([type=checkbox]),textarea').count();
    assert.equal(await fields(),1,'agent revision should ask only for change notes');
    await page.getByLabel('修改意见',{exact:true}).fill('改用 CSV，保留附件');
    if (process.env.SCREENSHOT_DIR) await page.screenshot({path:`${process.env.SCREENSHOT_DIR}/${name}-revision.png`});
    let requested;
    await page.route('**/requirement-brief',async r=>{
      requested=r.request().postDataJSON();
      await r.fulfill({json:{...msg,requirement_brief:{...brief,version:2,status:'drafting'}}});
    });
    await page.getByRole('button',{name:'让智能体重新提炼 v2',exact:true}).click();
    await page.getByText('正在等待「提炼助手」阅读所选消息并提炼结构化要求草稿…',{exact:true}).waitFor();
    assert.equal(requested.resummarize,true);
    assert.equal(requested.hint,'改用 CSV，保留附件');
    assert.equal(requested.publish,false,'new draft must remain available for review');
    await page.close();

    const manual=await open();
    await manual.getByRole('button',{name:'修订并升级为 v2',exact:true}).click();
    await manual.getByRole('tab',{name:'手动直接整理',exact:true}).click();
    const me=manual.locator('.req-brief-editor');
    assert.equal(await me.locator('input,textarea').count(),3);
    await manual.getByLabel('要求标题',{exact:true}).fill('新的要求标题');
    await manual.getByRole('button',{name:'高级编辑：排除项、验收标准与疑问',exact:true}).click();
    assert.equal(await me.locator('input,textarea').count(),3);
    await manual.getByLabel(/交付与验收标准/).fill('验收 CSV 与附件');
    await manual.getByRole('button',{name:'返回核心要求',exact:true}).click();
    assert.equal(await manual.getByLabel('要求标题',{exact:true}).inputValue(),'新的要求标题');
    let saved,attempt=0;
    await manual.route('**/requirement-brief',async r=>{
      saved=r.request().postDataJSON();attempt++;
      await r.fulfill(attempt===1?{status:500,json:{detail:'测试保存失败，请重试'}}:
        {json:{...msg,requirement_brief:{...brief,...saved,version:2}}});
    });
    await manual.getByRole('button',{name:'发布 v2 并请协作者确认',exact:true}).click();
    await manual.getByText('测试保存失败，请重试',{exact:true}).waitFor();
    assert.equal(await manual.getByLabel('要求标题',{exact:true}).inputValue(),'新的要求标题');
    await manual.getByRole('button',{name:'发布 v2 并请协作者确认',exact:true}).click();
    await me.waitFor({state:'detached'});
    assert.deepEqual(saved.exclusions,['不生成 PDF']);
    assert.deepEqual(saved.deliverables,['验收 CSV 与附件']);
    const dims=await manual.evaluate(()=>({width:innerWidth,scroll:document.documentElement.scrollWidth}));
    assert.equal(dims.scroll,dims.width);
    await manual.close();

    const dispatch=await open({...brief,status:'locked'});
    await dispatch.getByRole('button',{name:'按此要求派单执行',exact:true}).click();
    let task;
    await dispatch.route(`**/api/conversations/${conv.id}/work-items`,async r=>{
      if(r.request().method()==='GET')return r.fulfill({json:list([])});
      task=r.request().postDataJSON();
      return r.fulfill({status:409,json:{detail:'要求单已变化，请重新打开已确认版本派单'}});
    });
    await dispatch.getByRole('button',{name:'创建任务',exact:true}).click();
    await dispatch.getByText(/创建失败：要求单已变化，请重新打开已确认版本派单/).waitFor();
    assert.deepEqual(task.requirement_evidence,{[msg.id]:brief.evidence});
    assert.match(await dispatch.getByLabel('要做什么',{exact:true}).inputValue(),/导出已确认的内容/);
    assert.deepEqual(errors,[]);
    console.log(`${name}: agent revision 1 field; manual/advanced 3 fields; values and failed drafts retained; dispatch evidence submitted; no overflow`);
  } finally {await browser.close();}
}

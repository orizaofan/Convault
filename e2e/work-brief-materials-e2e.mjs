// Task follow-up/continue must submit the version selected with the material, including
// after restoring a draft. A conflict must retain the user's text and selected material.
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { mockApi,conversation,conversationResponses,message,list,prefix } from './conversation-fixture.mjs';
const base=process.env.BASE_URL ?? 'http://127.0.0.1:5215';
for (const [name,engine] of [['desktop',chromium],['mobile-webkit',webkit]]) {
  const browser=await engine.launch();
  try {
    for (const status of ['pending','cancelled']) {
      const context=await browser.newContext({viewport:{width:name==='desktop'?1280:402,height:874},locale:'zh-CN',serviceWorkers:'block'});
      const page=await context.newPage();page.setDefaultTimeout(8000);
      const errors=[];page.on('pageerror',e=>errors.push(e.message));
      const selected={...message,attachments:[],text:'Selected confirmed requirements',requirement_brief:{status:'locked',evidence:'selected-version',version:1}};
      const task={work_item_id:'wi_existing',conversation_id:conversation.id,title:'Existing task',status,created_at:message.created_at,updated_at:message.created_at};
      const ov={work_item:task,instructions:[],questions:[],results:[],runs:[],materials:[],next_actions:[],not_yet_incorporated_seqs:[]};
      await context.addInitScript(({cid,selected})=>{
        localStorage.setItem(`convault.draft.u1.materials:${cid}`,JSON.stringify({at:Date.now(),v:[selected]}));
      },{cid:conversation.id,selected});
      await mockApi(page,{
        ...conversationResponses(conversation,[],[]),
        [prefix+'/work-items']:list([task]),[prefix+'/schedules']:list([]),
        '/api/work-items/wi_existing':ov,'/api/work-items/wi_existing/traces':list([]),
      });
      let body;
      await page.route('**/api/work-items/wi_existing/*',async r=>{
        if(r.request().method()!=='POST')return r.fallback();
        body=r.request().postDataJSON();
        assert.equal(new URL(r.request().url()).pathname.endsWith(status==='pending'?'/inputs':'/continue'),true);
        await r.fulfill({status:409,json:{detail:'Selected version changed'}});
      });
      await page.goto(base+'/#/c/'+conversation.id+'/w/wi_existing');
      const panel=page.locator('.work-panel');
      await panel.locator('.work-detail').waitFor();
      await panel.getByRole('button',{name:status==='pending'?'补充要求':'继续…',exact:true}).click();
      const field=panel.getByLabel(status==='pending'?'补充说明':'后续要求',{exact:true});
      await field.fill('Use the selected requirement');
      await panel.locator('.work-actions').getByRole('button',{name:status==='pending'?'添加':'继续',exact:true}).click();
      await panel.getByText('未保存：Selected version changed',{exact:true}).waitFor();
      assert.deepEqual(body.requirement_evidence,{[selected.id]:'selected-version'});
      assert.deepEqual(body.material_ids,[selected.id]);
      assert.equal(await field.inputValue(),'Use the selected requirement');
      assert.equal(await panel.locator('.work-actions .work-material').count(),1);
      assert.deepEqual(errors,[]);
      await context.close();
      console.log(`${name}: ${status} task sends selected evidence and retains draft on conflict`);
    }
  }finally{await browser.close();}
}

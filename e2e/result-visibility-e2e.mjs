// One account, two isolated browser contexts, shared synthetic responses.
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { conversation, conversationResponses, list, message, mockApi, prefix } from './conversation-fixture.mjs';

const base = process.env.BASE_URL ?? 'http://127.0.0.1:5173';
const conv = {...conversation, title:'项目评审', message_count:1, attachment_count:0};
const common = {conversation_id:conv.id, conversation_title:conv.title, created_at:message.created_at,
  updated_at:message.created_at, outstanding_inputs:0, executor:{token_id:'agent',name:'复核员'}};
const ask = {...common, work_item_id:'wi_ask', title:'确认统计范围', status:'waiting_for_user', action:'answer',
  phase:{code:'needs_answer'}, excerpt:{kind:'question',message_id:'ask',text:'合并两个地区吗？'}};
const desktop = await chromium.launch();
const mobile = await webkit.launch();
try {
  for (const width of [320,402]) {
    const items = ['苏州试点项目的第三轮交付与后续改进意见'.repeat(18), '杭州分工', '汇总报告'].map((title,i)=>({
      ...common, work_item_id:'wi_'+i, title, status:'completed', latest_result_message_id:'result-'+i,
      phase:{code:'result_new',new_result:true}, action:'open_result',
    }));
    const inbox = {attention:1};
    const refresh = () => {
      inbox.sections = [{key:'needs_you',items:[ask]},
        {key:'new_results',items:items.filter(t=>t.phase.new_result)},
        {key:'recent',items:items.filter(t=>!t.phase.new_result)}];
    };
    refresh();
    const phone = await mobile.newPage({viewport:{width,height:540},locale:'zh-CN',isMobile:true,hasTouch:true,serviceWorkers:'block'});
    const desk = await desktop.newPage({viewport:{width:1360,height:850},locale:'zh-CN',serviceWorkers:'block'});
    const reads = [], errors = [];
    for (const p of [phone,desk]) {
      p.setDefaultTimeout(5500);
      p.on('pageerror',e=>errors.push(e.message));
      await mockApi(p,{...conversationResponses(conv,[{...message,text:'讨论',attachments:[]}],[]),
        '/api/conversations':list([conv]), '/api/work-items/continue':inbox,
        [prefix+'/work-items']:list([...items,ask]), [prefix+'/schedules']:list([])});
      await p.route('**/api/work-items/wi_0',r=>{
        const result={seq:1,message_id:items[0].latest_result_message_id,text:'苏州反馈已整理',round:1,
          created_at:message.created_at,by:{kind:'token',token_name:'复核员'},files:[]};
        return r.fulfill({json:{work_item:items[0],latest_result:result,results:[result],
          instructions:[],questions:[],materials:[],runs:[],next_actions:[],not_yet_incorporated_seqs:[]}});
      });
      await p.route('**/api/work-items/wi_0/traces*',r=>r.fulfill({json:list([])}));
      await p.route('**/api/work-items/*/seen',r=>{
        const id=r.request().postDataJSON().result_message_id;
        reads.push(id);
        assert.equal(id,items[0].latest_result_message_id);
        items[0].phase={code:'delivered',new_result:false};
        refresh();
        return r.fulfill({json:{phase:items[0].phase}});
      });
    }
    await desk.goto(base+'/#/');
    await desk.locator('.list-tabs').getByRole('button',{name:'任务',exact:true}).click();
    // Completed tasks keep their check mark after reading. Only the sidebar dot clears.
    const marker = (scope, i) => desk.locator(scope+' [data-task-id="wi_'+i+'"]')
      .locator(scope === '.sidebar' ? '.row-unread' : '[data-symbol="check"]');
    const surfaces = ['.return-view','.sidebar'];
    for (const scope of surfaces) await marker(scope,0).waitFor();
    await phone.goto(base+'/#/c/'+conv.id+'/w/wi_0');
    const body=phone.locator('.work-detail .work-entry.is-result');
    await body.waitFor();
    assert((await body.boundingBox()).y > 540);
    await phone.waitForTimeout(550);
    assert.deepEqual(reads,[],'a result below the fold must stay unread');
    const seen = phone.waitForResponse(r=>r.url().endsWith('/seen'));
    await body.scrollIntoViewIfNeeded();
    await seen;
    await desk.evaluate(()=>window.dispatchEvent(new Event('online')));
    for (const scope of surfaces) {
      await marker(scope,0).waitFor({state:'detached'});
      await marker(scope,1).waitFor();
      await marker(scope,2).waitFor();
      await desk.locator(scope).getByRole('button',{name:'回答',exact:true}).waitFor();
    }
    await phone.close();
    items[0].latest_result_message_id = 'next-version';
    items[0].phase = {code:'result_new',new_result:true};
    refresh();
    await desk.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
    for (const scope of surfaces) await marker(scope,0).waitFor();
    assert.deepEqual(reads,['result-0']);
    assert.deepEqual(errors,[]);
    await desk.close();
    console.log('PASS',width,'offscreen detail, one read, other deliveries, question, new version');
  }
} finally { await desktop.close(); await mobile.close(); }

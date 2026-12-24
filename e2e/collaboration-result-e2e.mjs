import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { conversation, conversationResponses, message, mockApi, prefix } from './conversation-fixture.mjs';

const base = process.env.BASE_URL || 'http://127.0.0.1:5173';
for (const [engine, width] of [[webkit, 402], [chromium, 1280]]) {
  const browser = await engine.launch();
  try {
    const page = await browser.newPage({ viewport: { width, height: 880 }, locale: 'zh-CN', serviceWorkers: 'block' });
    page.setDefaultTimeout(9000);
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    const conv = { ...conversation, title:'座位复核', last_seq:3, message_count:3 };
    const ids = ['wi_a','wi_b','wi_final'];
    const messages = ids.map((id, i) => ({
      ...message, id:'r'+i, seq:i+1, attachments:[], text:['上午 10 人','下午 6 人','共录取 16 人'][i],
      source:{kind:'agent',token_id:'t'+i,sender:{token_name:'助理'+i}},
      work:{kind:'result', work_item_id:id, material_ids:[], round:1},
    }));
    const items = ids.map((id,i) => ({
      work_item_id:id, conversation_id:conv.id, title:'名额复核', status:'completed',
      updated_at:message.created_at, created_at:message.created_at, latest_result_message_id:messages[i].id,
      outstanding_inputs:0, phase:{code:'result_new',new_result:true}, executor:{token_id:'t'+i,name:'助理'+i},
      ...(i<2 ? {parallel_group_id:ids[0]} : {dispatch:{branch_ids:ids.slice(0,2),planner_id:null}}),
    }));
    const view = { summary:items[2], summary_work_item_id:ids[2], branches:items.slice(0,2), reviewer_name:'测试人',
      can_confirm:true, state:'pending_confirmation', evidence:'version-one', omissions:[], confirmations:[] };
    const data = conversationResponses(conv,messages,[]);
    data[prefix+'/work-items']={items};
    data[prefix+'/schedules']={items:[]};
    data[prefix+'/executors']={executors:[{token_id:'t1',name:'助理1',permissions:['read','execute_work'],has_access:true}]};
    const result={round:1,message_id:'r2',text:messages[2].text,created_at:message.created_at,
      seq:3,files:[],by:{kind:'token',token_name:'助理2'}};
    const overview={work_item:items[2],collaboration:view,latest_result:result,results:[result],
      instructions:[],questions:[],materials:[],runs:[],next_actions:[],not_yet_incorporated_seqs:[]};
    data['/api/work-items/wi_final']=overview;
    data['/api/work-items/wi_final/traces']={items:[]};
    const graph=data[prefix+'/topology'];
    graph.machines=[{name:'在线助手',token_id:'t0',role_kind:'executor',has_access:true,assignable_by_you:true,
      state:'ready',presence:'polling',running_here:0,running_elsewhere:0,max_concurrent:1,capabilities:[]}];
    graph.task_groups=Array.from({length:8},(_,i)=>({
      group_id:'g'+i,title:'历史任务'+i,is_parallel:false,dominant_status:'completed',open:false,
      updated_at:'2026-11-0'+(i+1),links:[],branches:[{...items[2],work_item_id:i===7?ids[2]:'old'+i}],
      total_branch_count:1, completed_branch_count:1,
    }));
    Object.assign(graph.counts,{total_groups:8,callable_machines:1});
    await mockApi(page,{...data,'/api/work-items/wi_final/collaboration':view});
    const seen=[];
    await page.route('**/api/work-items/*/seen',route=>{
      const mid=route.request().postDataJSON().result_message_id;
      const item=items.find(w=>w.latest_result_message_id===mid);
      seen.push(mid);
      item.phase={code:'delivered',new_result:false};
      return route.fulfill({json:{work_item_id:item.work_item_id,phase:item.phase}});
    });
    let submissions=0;
    await page.route('**/api/work-items/wi_final/confirmation',route=>{
      assert.deepEqual(route.request().postDataJSON(),{result_message_id:'r2',evidence_token:view.evidence});
      ++submissions;
      view.state='confirmed';
      view.can_confirm=false;
      // A committed approval whose response was lost must be read back, not posted again.
      if (width === 402) return route.abort('failed');
      return route.fulfill({json:view});
    });
    const url=base+'/#/c/'+conv.id;
    await page.goto(url);
    const card=page.locator('.synthesis-message');
    await card.getByText('最终成果待确认',{exact:true}).waitFor();
    assert.equal(await page.locator('.stream .msg').count(),1);
    await page.waitForTimeout(800);
    assert.deepEqual(seen,['r2'],'reading the summary does not read folded branches');
    assert.equal(submissions,0,'reading a delivery does not approve it');
    assert.equal(await page.locator('.sidebar .conv-work-pill.result').count(),0);
    await page.locator('.result-disclosure button').click();
    await page.locator('#msg-2').waitFor();
    await page.locator('.result-disclosure button').click();
    await card.getByText('确认采用这版成果').click();
    await card.getByText('成果已确认采用').waitFor();
    assert.equal(submissions,1);
    await page.goto(url+'/m/2');
    await page.locator('#msg-2.highlight').waitFor();
    await page.goto(url+'/dag');
    await page.locator('.topo-group-node .tag.ok').filter({hasText:'已确认'}).waitFor();
    const latest=page.locator('.topo-group-node').filter({hasText:'历史任务7'});
    assert.equal(await page.locator('.topo-group-node').count(),6);
    if(width===402) {
      const visible=()=>latest.evaluate(el=>{ const r=el.getBoundingClientRect();return r.left>=0 && r.right<=innerWidth && r.top>=0 && r.bottom<=innerHeight; });
      assert.ok(await visible());
      await page.getByRole('button',{name:'机器池',exact:true}).click();
      assert.equal(await page.locator('.topo-viewport').evaluate(el=>el.scrollLeft),0);
      await page.getByRole('button',{name:'最近任务',exact:true}).click();
      assert.ok(await visible());
    }
    await page.getByRole('button',{name:'全部（8）',exact:true}).click();
    assert.equal(await page.locator('.topo-group-node').count(),8);
    // Topology can be refreshed independently of the work list.
    const group=graph.task_groups[7];
    group.branches=[{...items[2],status:'pending',updated_at:'2026-11-20T12:01:00Z'}];
    group.dominant_status='pending';
    group.open=true;
    await page.getByRole('button',{name:'刷新拓扑状态'}).click();
    await page.locator('.topo-group-node.pending').filter({hasText:'历史任务7'}).waitFor();
    assert.equal(await latest.getByText('已确认',{exact:true}).count(),0);
    await page.goto('about:blank');
    view.state='needs_refresh';
    messages[1].pinned=true;
    await page.goto(url);
    await card.getByText('成果依据已变化，需要更新汇总').waitFor();
    assert.equal(await page.locator('.result-disclosure').count(),0);
    assert.equal(await card.locator('button.primary').count(),0);

    // A continue keeps the old result id. Even if subsequent reads stall,
    // neither the conversation nor the detail pane may offer it for approval.
    await page.goto('about:blank');
    Object.assign(view,{state:'pending_confirmation',can_confirm:true});
    await page.goto(url+'/w/wi_final');
    const panel=page.locator('.work-detail');
    const accept='确认采用这版成果';
    await panel.getByText(accept,{exact:true}).waitFor();
    if(width>402) await card.getByText(accept,{exact:true}).waitFor();
    await panel.getByRole('button',{name:'基于第 1 轮继续…',exact:true}).click();
    await panel.getByLabel('后续要求',{exact:true}).fill('复核后重新汇总');
    await panel.locator('.work-switch-inline summary').click();
    await panel.locator('.work-actions .agent-option').filter({hasText:'助理1'}).click();
    const proceed=panel.locator('.work-actions').getByRole('button',{name:'基于第 1 轮继续',exact:true});
    const endpoint='**/api/work-items/wi_final/continue';
    let unblockFailure;
    const failureGate=new Promise(resolve=>{unblockFailure=resolve;});
    await page.route(endpoint,async route=>{
      await failureGate;
      await route.fulfill({status:409,json:{detail:'修改未保存'}});
    },{times:1});
    const sending=page.waitForRequest(endpoint);
    try {
      await proceed.click();
      await sending;
      assert.equal(await page.getByText(accept,{exact:true}).count(),0);
      assert.equal(await page.getByText('最终成果待确认',{exact:true}).count(),0);
    } finally { unblockFailure(); }
    await panel.getByText(accept,{exact:true}).waitFor();
    if(width>402) await card.getByText(accept,{exact:true}).waitFor();
    assert.equal(await panel.getByLabel('后续要求',{exact:true}).inputValue(),'复核后重新汇总');
    let release;
    const blocked=new Promise(resolve=>{release=resolve;});
    await page.route('**/api/**',async route=>{
      const path=new URL(route.request().url()).pathname;
      if(path==='/api/work-items/wi_final/continue'){
        assert.equal(route.request().postDataJSON().executor_token_id,'t1');
        items[2]={...items[2],status:'pending',outstanding_inputs:1,updated_at:'2026-11-20T12:01:00Z',
          executor:items[1].executor,phase:{code:'pending'}};
        Object.assign(view,{summary:items[2],state:'in_progress',can_confirm:false});
        overview.work_item=items[2];
        return route.fulfill({json:overview});
      }
      if(path===prefix+'/work-items'||path.startsWith('/api/work-items/wi_final')) await blocked;
      return route.fallback();
    });
    const refreshed=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/work-items/wi_final' && r.ok());
    try {
      await panel.locator('.work-actions').getByRole('button',{name:'基于第 1 轮继续',exact:true}).click();
      await panel.locator('.work-actions textarea').waitFor({state:'detached'});
      assert.equal(await page.getByText(accept,{exact:true}).count(),0);
      assert.equal(await page.getByText('最终成果待确认',{exact:true}).count(),0);
      await panel.locator('.work-entry.is-result').getByText(result.text,{exact:true}).waitFor();
      await panel.locator('.collaboration-status').getByText('协作进行中',{exact:true}).waitFor();
      view.state='needs_refresh';
    } finally { release(); }
    await refreshed;
    await panel.locator('.collaboration-status').getByText('成果依据已变化，需要更新汇总',{exact:true}).waitFor();
    if(width>402) await card.getByText('成果依据已变化，需要更新汇总',{exact:true}).waitFor();
    assert.equal(await page.getByText(accept,{exact:true}).count(),0);
    assert.equal(submissions,1);
    assert.deepEqual(errors,[]);
    console.log('PASS synthesis review, stale evidence, deep links and topology history',width);
  } finally { await browser.close(); }
}

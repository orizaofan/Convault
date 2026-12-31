process.env.CONVAULT_BRIDGE_MCP_URL = 'https://convault.example.com/mcp';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { AssignedWork } from './agy-work.mjs';

const target={work_item_id:'wi_123'};
const run={run_id:'run_123'};
const task={...target,space_id:7,status:'pending',conversation_id:'conv_123'};
const result={...run,summary:'done'};
const sha256=bytes=>crypto.createHash('sha256').update(bytes).digest('hex');
function setup(t,extra={}) {
  // macOS can expose the temporary directory through /var -> /private/var.
  const dir=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'agy-task-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const calls=[],audit=[];
  const responses={
    list_my_work:{items:[task,{...task,work_item_id:'wi_other',status:'in_progress'}]},
    assess_work_item:{work_item:task,status:'pending',fits:true},
    claim_work_item:{claimed:true,...run,lease_token:'cvl_hidden',context:{work_item:task,materials:[{id:'att_1'}]}},
    report_work_progress:{ok:true,new_inputs:[]},submit_work_result:{saved:true,work_item:task,outcome:'completed'},
    request_user_input:{saved:true,status:'waiting_for_user'},...extra
  };
  const policy=new AssignedWork({async call(name,args){
    calls.push({name,args});
    if(name!=='list_my_work')assert.equal(args.space_id,7);
    if(args.run_id)assert.equal(args.lease_token,'cvl_hidden');
    assert.ok(responses[name],name);
    return responses[name];
  }},dir,'event','session',e=>audit.push(e));
  async function claim() {
    await policy.run('list_my_work',{});
    await policy.run('assess_work_item',target);
    return policy.run('claim_work_item',target);
  }
  return {policy,claim,calls,responses,audit};
}
test('assigned item needs a fenced run and a confirmed write, including late user inputs',async t=>{
  const {policy,claim,calls,responses,audit}=setup(t);
  const claimed=await claim();
  assert.ok(!JSON.stringify(claimed).includes('cvl_'));
  assert.equal(calls[2].args.fenced,true);
  assert.throws(()=>policy.confirm());
  await policy.run('report_work_progress',run);
  responses.report_work_progress.new_inputs=[{seq:5,text:'update'}];
  assert.equal((await policy.run('submit_work_result',result)).saved,false);
  assert.ok(!calls.some(c=>c.name==='submit_work_result'));
  await policy.run('submit_work_result',{...result,inputs_through_seq:5});
  policy.confirm();
  assert.equal(audit.at(-1).status,'completed');
  assert.ok(calls.at(-1).args.idempotency_key);
});
test('only own expired stalled attempts can be reclaimed, with a fresh fenced run',async t=>{
  const stale={...task,status:'in_progress',phase:{code:'stalled'},current_run:{mine:true,lease_expired:true,run_id:'run_old'}};
  const {policy,responses}=setup(t,{list_my_work:{items:[stale,
    {...stale,work_item_id:'wi_live',current_run:{...stale.current_run,lease_expired:false}},
    {...stale,work_item_id:'wi_foreign',current_run:{...stale.current_run,mine:false}},
    {...stale,work_item_id:'wi_moving',handoff_request:{}}
  ]},assess_work_item:{work_item:stale,status:'in_progress',fits:true}});
  assert.deepEqual((await policy.run('list_my_work',{})).claimable,[target.work_item_id]);
  await policy.run('assess_work_item',target);
  assert.equal((await policy.run('claim_work_item',target)).run_id,run.run_id);
  await policy.run('report_work_progress',run);
  await policy.run('submit_work_result',result);
  policy.confirm();
});
test('skip a stalled attempt if another session renewed it before assessment',async t=>{
  const stale={...task,status:'in_progress',phase:{code:'stalled'},current_run:{mine:true,lease_expired:true,run_id:'run_old'}};
  const {policy}=setup(t,{list_my_work:{items:[stale]},assess_work_item:{
    work_item:{...stale,phase:{code:'running'}},status:'in_progress',fits:true}});
  await policy.run('list_my_work',{});
  await policy.run('assess_work_item',target);
  policy.confirm();
  await assert.rejects(policy.run('claim_work_item',target));
});
test('asking a task question closes the attempt',async t=>{
  const {policy,claim}=setup(t);
  await claim();await policy.run('report_work_progress',run);
  await policy.run('request_user_input',{...run,question:'Which source?'});
  policy.confirm();
});
test('two assignments require separate claims and receipts, with no replay on refresh',async t=>{
  const {policy,claim,calls,responses,audit}=setup(t);
  const second={...task,work_item_id:'wi_456',conversation_id:'conv_456'};
  responses.list_my_work.items.push(second);
  await claim();
  await policy.run('report_work_progress',run);
  await policy.run('submit_work_result',result);
  assert.throws(()=>policy.confirm(),/Pending/);
  const list=await policy.run('list_my_work',{});
  assert.deepEqual(list.claimable,['wi_456']);
  responses.assess_work_item.work_item=second;
  responses.claim_work_item.context.work_item=second;
  responses.claim_work_item.run_id='run_456';
  responses.submit_work_result={saved:true,work_item:second,outcome:'failed'};
  await policy.run('assess_work_item',{work_item_id:'wi_456'});
  await policy.run('claim_work_item',{work_item_id:'wi_456'});
  await policy.run('report_work_progress',{run_id:'run_456'});
  await policy.run('submit_work_result',{run_id:'run_456',outcome:'failed',summary:'Missing resource'});
  policy.confirm();
  assert.deepEqual(audit.map(a=>a.status),['claimed','completed','claimed','failed']);
  const keys=calls.filter(c=>c.name==='claim_work_item').map(c=>c.args.idempotency_key);
  assert.equal(new Set(keys).size,2);
});
test('handoff received at final lease check requires release instead of submission',async t=>{
  const {policy,claim,calls,responses}=setup(t,{release_work_item:{released:true}});
  await claim();
  await policy.run('report_work_progress',run);
  responses.report_work_progress.handoff_requested={deadline_at:'2030-01-01'};
  const blocked=await policy.run('submit_work_result',result);
  assert.equal(blocked.next_step,'release_work_item');
  assert.ok(!calls.some(c=>c.name==='submit_work_result'));
  assert.throws(()=>policy.confirm(),/Claimed/);
  await policy.run('release_work_item',run);
  policy.confirm();
});
for (const [method,args] of [['claim_work_item',{work_item_id:'wi_other'}],['get_messages',{conversation_id:'conv_other'}],
  ['get_attachment',{attachment_id:'att_unknown'}],['submit_work_result',{...result,run_id:'foreign'}],
  ['submit_work_result',{...result,upload_ids:['foreign']}],['append_message',{}],['upload_result_file',{...run,path:'/etc/hosts'}]]) {
  test('reject unrelated or unauthorized '+method+' '+Object.keys(args).join(','), async t=>{
    const {claim,calls,policy}=setup(t);
    await claim();await policy.run('report_work_progress',run);
    const before=calls.length;
    await assert.rejects(policy.run(method,args));
    assert.ok(!calls.slice(before).some(c=>c.name===method || c.name==='begin_attachment_upload'));
    assert.throws(()=>policy.confirm());
  });
}
test('assignment cannot be skipped or guessed',async t=>{
  const {policy,calls}=setup(t);
  assert.throws(()=>policy.confirm());
  await policy.run('list_my_work',{});
  assert.throws(()=>policy.confirm());
  await assert.rejects(policy.run('claim_work_item',target));
  assert.equal(calls.length,1);
});
test('lease loss stops submission',async t=>{
  const {policy,claim,calls}=setup(t,{report_work_progress:{ok:false}});
  await claim();await assert.rejects(policy.run('report_work_progress',run));
  await assert.rejects(policy.run('submit_work_result',result));
  assert.equal(calls.at(-1).name,'report_work_progress');
});
test('reclaim a verified unattached SVG without retransmission, then correct submission in place',async t=>{
  const stale={...task,status:'in_progress',phase:{code:'stalled'},current_run:{mine:true,lease_expired:true,run_id:'run_old'}};
  const svg='<svg>'+(' '.repeat(18000))+'</svg>';
  const receipt={upload_id:'ups_ready',path:'art.svg',sha256:sha256(svg)};
  const {policy,claim,calls}=setup(t,{list_my_work:{items:[stale]},assess_work_item:{work_item:stale,status:'in_progress',fits:true},
    get_attachment_upload:{...receipt,status:'ready',file_stored:true,attached:false,original_name:receipt.path,conversation_id:task.conversation_id,size_bytes:svg.length}});
  policy.store=new Map([['uploads:run_old',JSON.stringify([receipt])]]);
  const dir=path.join(policy.workspace,'tasks',task.work_item_id);
  fs.mkdirSync(dir,{recursive:true}); fs.writeFileSync(path.join(dir,receipt.path),svg);
  assert.deepEqual((await claim()).recovered_uploads,[receipt]);
  assert.equal((await policy.run('upload_result_file',{...run,path:receipt.path})).reused,true);
  assert.ok(!calls.some(c=>c.name==='begin_attachment_upload'));
  await policy.run('report_work_progress',run);
  const args={...result,upload_ids:[receipt.upload_id]};
  assert.equal((await policy.run('submit_work_result',{...args,details:svg})).saved,false);
  assert.ok(!calls.some(c=>c.name==='submit_work_result'));
  const call=policy.remote.call;
  policy.remote.call=async(name,args)=>{
    if (name==='submit_work_result') throw Object.assign(new Error('invalid'),{invalidField:'summary'});
    return call(name,args);
  };
  assert.equal((await policy.run('submit_work_result',args)).invalid_field,'summary');
  policy.remote.call=call;
  await policy.run('submit_work_result',{...args,summary:'Updated'});
  policy.confirm();
});
test('a rejected save never completes an event',async t=>{
  const {policy,claim}=setup(t,{submit_work_result:{saved:false}});
  await claim();await policy.run('report_work_progress',run);
  await assert.rejects(policy.run('submit_work_result',result));
  assert.throws(()=>policy.confirm());
});
test('download and chunked upload are confined to the task and verified before submission',async t=>{
  const content=Buffer.from('fixture-data'),sha=sha256(content);
  const chunks=[];
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    if(options.method==='GET')return new Response(content);
    assert.equal(url.searchParams.get('offset'),String(Buffer.concat(chunks).length));
    chunks.push(options.body);
    return new Response('{}');
  });
  const {policy,claim,calls}=setup(t,{
    get_attachment:{id:'att_1',conversation_id:task.conversation_id,original_name:'input.txt',sha256:sha,size_bytes:content.length,
      download:{url:'https://convault.example.com/data',headers:{}}},
    begin_attachment_upload:{upload_id:'upload_1',conversation_id:task.conversation_id,received_bytes:0,upload:{
      recommended_chunk_bytes:5,max_chunk_bytes:7,chunk_url:'https://convault.example.com/upload?offset={offset}',headers:{}}},
    complete_attachment_upload:{upload_id:'upload_1',file_stored:true,sha256:sha}
  });
  const {task_directory}=await claim();
  await policy.run('report_work_progress',run);
  const file=await policy.run('get_attachment',{attachment_id:'att_1'});
  fs.copyFileSync(file.local_path,path.join(task_directory,'result.txt'));
  const uploaded=await policy.run('upload_result_file',{...run,path:'result.txt'});
  assert.deepEqual(Buffer.concat(chunks),content);
  await policy.run('submit_work_result',{...result,upload_ids:[uploaded.upload_id]});
  assert.deepEqual(calls.at(-1).args.upload_ids,['upload_1']);
  policy.confirm();
});

const plan={...run,branches:['one','two'].map(executor_token_id=>({executor_token_id,title:executor_token_id,instructions:'check'})),summary_instructions:'combine'};
async function planner(t) {
  const state=setup(t,{submit_collaboration_plan:{saved:true,work_item:{work_item_id:'wi_final',conversation_id:task.conversation_id,dispatch:{planner_id:target.work_item_id,branch_ids:['wi_a','wi_b']}}}});
  const {policy,responses}=state;
  responses.claim_work_item.context.collaboration={planning:true,candidates:[{token_id:'one'},{token_id:'two'}]};
  policy.inlineAssessment=true;
  assert.equal((await policy.run('list_my_work',{})).assessment.fits,true);
  await policy.run('claim_work_item',target);
  await policy.run('report_work_progress',run);
  return state;
}
test('a new synthesis item closes only the matching planning run',async t=>{
  const {policy,calls}=await planner(t);
  assert.equal((await policy.run('submit_work_result',result)).saved,false);
  assert.equal((await policy.run('submit_collaboration_plan',{...plan,branches:[plan.branches[0],plan.branches[0]]})).saved,false);
  assert.equal((await policy.run('submit_collaboration_plan',{...plan,branches:[plan.branches[0],{...plan.branches[1],executor_token_id:'other'}]})).saved,false);
  const receipt=await policy.run('submit_collaboration_plan',plan);
  assert.equal(receipt.summary_work_item_id,'wi_final');
  assert.equal(calls.filter(c=>c.name==='submit_collaboration_plan').length,1);
  assert.ok(calls.find(c=>c.name==='submit_collaboration_plan').args.idempotency_key);
  policy.confirm();
});
test('wrong planner receipt never closes the run',async t=>{
  const {policy,responses}=await planner(t);
  responses.submit_collaboration_plan.work_item.dispatch.planner_id='wi_other';
  await assert.rejects(policy.run('submit_collaboration_plan',plan),/Unexpected result/);
  assert.throws(()=>policy.confirm());
});
test('planning checks late input and handoff before fanout',async t=>{
  const {policy,responses,calls}=await planner(t);
  responses.report_work_progress.new_inputs=[{seq:4,text:'update'}];
  assert.equal((await policy.run('submit_collaboration_plan',plan)).saved,false);
  responses.report_work_progress.new_inputs=[];
  await policy.run('report_work_progress',{...run,inputs_through_seq:4});
  responses.report_work_progress.handoff_requested=true;
  assert.equal((await policy.run('submit_collaboration_plan',plan)).handoff_requested,true);
  assert.ok(!calls.some(c=>c.name==='submit_collaboration_plan'));
});
test('unsuitable assessed task can be declined but is not claimable',async t=>{
  const {policy,responses}=setup(t,{decline_work_item:{saved:true,work_item:task}});
  responses.assess_work_item.fits=false;
  policy.inlineAssessment=true;
  assert.deepEqual((await policy.run('list_my_work',{})).claimable,[]);
  await policy.run('decline_work_item',{...target,reason:'unavailable'});
  policy.confirm();
});

import { upstream } from './agy-work.mjs';
test('brief downtime retries startup and queue reads only, never replays an uncertain write',async()=>{
  const attempts=[],delays=[];
  const remote=upstream({name:'convault',url:'https://convault.example.com/mcp',headers:[]},{
    wait:async ms=>delays.push(ms),
    request:async (url,opts)=>{
      const {method,id,params}=JSON.parse(opts.body);
      const key=params?.name??method;
      attempts.push(key);
      if (key==='claim_work_item' || attempts.filter(x=>x===key).length===1) return new Response(null,{status:502});
      return Response.json({id,result:{protocolVersion:'2025-03-26',tools:[],structuredContent:{items:[]}}});
    }
  });
  assert.deepEqual(await remote.init(),[]);
  assert.deepEqual(await remote.call('list_my_work',{}),{items:[]});
  await assert.rejects(remote.call('claim_work_item',{}),/HTTP 502/);
  assert.equal(attempts.filter(k=>k==='claim_work_item').length,1);
  assert.deepEqual(delays,[1000,1000,1000,1000]);
});
test('read retries have a hard bound and skip authorization errors',async()=>{
  for (const status of [403,503]) {
    let n=0;
    const remote=upstream({name:'convault',url:'https://convault.example.com/mcp',headers:[]},{
      wait:async()=>{},request:async()=>{n++;return new Response(null,{status});}
    });
    await assert.rejects(remote.init(),new RegExp('HTTP '+status));
    assert.equal(n,status===403?1:5);
  }
});

const scopeEmpty={steward:[],requests:[],requirement_briefs:[]};
const own={...task,work_item_id:'wi_'+'2'.repeat(32)};
const readyList={...scopeEmpty,items:[own],count:1,project_workspaces:[{...scopeEmpty,space_id:7}]};
async function prepared(t) {
  const state=await planner(t), r=state.responses;
  r.submit_collaboration_plan.work_item.dispatch.branch_ids=[own.work_item_id,'wi_other'];
  r.list_my_work={...readyList,waiting:[{...task,work_item_id:'wi_final',not_offered:'waiting'}]};
  r.assess_work_item={status:'pending',work_item:own,fits:true};
  return state;
}
test('confirmed plan includes only the matching branch and does not auto-claim',async t=>{
  const {policy,calls,responses}=await prepared(t);
  const note=await policy.run('submit_collaboration_plan',plan);
  assert.deepEqual(note.next_assignment.claimable,[own.work_item_id]);
  assert.deepEqual(calls.slice(-3).map(c=>c.name),['submit_collaboration_plan','list_my_work','assess_work_item']);
  assert.equal(calls.filter(c=>c.name==='claim_work_item').length,1);
  assert.throws(()=>policy.confirm(),/Pending/);
  responses.decline_work_item={saved:true,work_item:own};
  await policy.run('decline_work_item',{work_item_id:own.work_item_id,reason:'not suitable'});
  policy.confirm();
});
test('branch may be independently claimed with a new lease without relisting',async t=>{
  const {policy,responses,calls}=await prepared(t);
  await policy.run('submit_collaboration_plan',plan);
  responses.claim_work_item.context.work_item=own;
  responses.claim_work_item.run_id='run_second';
  await policy.run('claim_work_item',{work_item_id:own.work_item_id});
  assert.equal(calls.at(-1).args.fenced,true);
  assert.equal(calls.at(-1).args.space_id,7);
  assert.notEqual(calls.at(-1).args.idempotency_key,calls.find(c=>c.name==='claim_work_item').args.idempotency_key);
});
test('mismatch, busy, repeated or failed previews never invalidate or repeat a saved plan',async t=>{
  for (const alter of [
    r=>{r.list_my_work=undefined},r=>{r.assess_work_item=undefined},
    r=>{r.list_my_work.items=[{...own,conversation_id:'different'}]},
    r=>{r.list_my_work.items=[{...own,space_id:9}]},
    r=>{r.list_my_work.waiting=[task]},r=>{r.list_my_work.count=2},
    r=>{r.submit_collaboration_plan.replayed=true},
    r=>{r.submit_collaboration_plan.work_item.dispatch.branch_ids=['wi_x','wi_y']},
    r=>{r.assess_work_item.work_item=task},r=>{r.assess_work_item.fits=false},
    r=>{r.assess_work_item.capacity_problem='busy'},r=>{r.assess_work_item.status='in_progress'}
  ]) {
    const {policy,responses,calls}=await prepared(t);
    alter(responses);
    const receipt=await policy.run('submit_collaboration_plan',plan);
    assert.equal(receipt.saved,true); assert.equal(receipt.next_assignment,undefined);
    assert.equal(calls.filter(c=>c.name==='submit_collaboration_plan').length,1);
    policy.confirm();
    assert.equal(policy.assessed.has(own.work_item_id),false);
  }
});
test('startup reads are single use and an expired snapshot must be refreshed',async t=>{
  for (const stale of [true,false]) {
    const {policy,calls,responses}=setup(t,{list_my_work:readyList,assess_work_item:{work_item:own,status:'pending',fits:true}});
    policy.inlineAssessment=true;
    const preview=await policy.preview();
    assert.equal(policy.listed,false);
    if (stale) preview.at-=11000;
    policy.firstRead=Promise.resolve(preview);
    assert.equal((await policy.run('list_my_work',{})).assessment.fits,true);
    assert.equal(calls.length,stale ? 4 : 2);
    responses.list_my_work={items:[]};
    assert.equal((await policy.run('list_my_work',{})).count,0);
    policy.confirm();
  }
});

test('prior result parent plus fresh receipt; correct a typo without a second upload',async t=>{
 const {claim,policy,calls,responses}=setup(t);
 responses.claim_work_item.context.latest_result={files:[{attachment_id:'att_prev'}]};
 await claim(); await policy.run('report_work_progress',run);
 policy.rememberUpload(path.join(policy.active.dir,'LidV2.obj'),'hash','up_new');
 const args={...result,upload_ids:['up_new'],revisions:[{upload_id:'up_new',revises_attachment_id:'att_guess'}]};
 assert.equal((await policy.run('submit_work_result',args)).invalid_field,'revisions');
 assert.equal((await policy.run('submit_work_result',{...args,upload_ids:['up_wrong']})).invalid_field,'upload_ids');
 assert.ok(!calls.some(c=>c.name==='submit_work_result'));
 args.revisions[0].revises_attachment_id='att_prev';
 assert.equal((await policy.run('submit_work_result',args)).saved,true);
 policy.confirm();
});
test('unsettled clean turn records a question and leaves capacity for other jobs',async t=>{
 const {policy,claim,calls}=setup(t);await claim();await policy.settle();
 assert.equal(calls.at(-1).name,'request_user_input');assert.equal(policy.active,null);
});
test('uncertain writes are never replayed or replaced with an automatic question',async t=>{
 const {policy,claim,calls,responses}=setup(t);await claim();await policy.run('report_work_progress',run);
 responses.submit_work_result={};await assert.rejects(policy.run('submit_work_result',result));
 await assert.rejects(policy.settle());
 assert.equal(calls.at(-1).name,'submit_work_result');assert.equal(calls.filter(c=>c.name==='submit_work_result').length,1);
});
function scenario(t){
 const f=setup(t), ctx=f.responses.claim_work_item.context;
 const branch='wi_lid', executor={token_id:'tok_author'};
 const source={...task,work_item_id:branch,status:'completed',parallel_group_id:branch,latest_result_message_id:'msg_1',executor};
 ctx.work_item={...task,dispatch:{branch_ids:[branch,'wi_base']},objective:'仅授权自动退回原分支一次',created_by:{kind:'user'}};
 ctx.current_run={...run,dependency_basis:[{kind:'depends_on',source_work_item_id:branch,current_result_id:'msg_1'}]};
 ctx.collaboration={planning:false,summary_work_item_id:task.work_item_id,branches:[source]};
 Object.assign(f.responses,{get_work_item:{work_item:{...source},latest_result:{message_id:'msg_1',by:executor}},
  continue_work_item:{saved:true,work_item:{...source,status:'pending'}},release_work_item:{released:true,work_item:task}});
 const cache=new Map();f.policy.store=cache;
 return {...f,ctx,cache,args:{...run,branch_work_item_id:branch,text:'Revise this branch only'}};
}
test('return only a completed peer; release obsolete synthesis and limit once across claims',async t=>{
 const {claim,policy,calls,cache,args}=scenario(t);
 await claim();await policy.run('report_work_progress',run);
 assert.equal((await policy.run('return_branch_for_revision',args)).released,true);
 assert.deepEqual(calls.slice(-2).map(c=>c.name),['continue_work_item','release_work_item']);
 assert.equal(calls.at(-2).args.executor,undefined);policy.confirm();
 const next=scenario(t);next.policy.store=cache;
 await next.claim();await next.policy.run('report_work_progress',run);
 assert.equal((await next.policy.run('return_branch_for_revision',args)).saved,false);
});
for(const condition of ['foreign','stale','unapproved','declined','reassigned','changed','handoff','new input']){
 test('block return on '+condition,async t=>{
  const {policy,claim,calls,responses,ctx,args}=scenario(t);
  if(condition==='foreign')args.branch_work_item_id='wi_other';
  if(condition==='stale')ctx.current_run.dependency_basis[0].stale=true;
  if(condition==='unapproved')ctx.work_item.objective='只做检查';
  if(condition==='declined')ctx.work_item.objective='不允许自动退回';
  if(condition==='reassigned')responses.get_work_item.work_item.executor={token_id:'other'};
  if(condition==='changed')responses.get_work_item.latest_result.message_id='msg_other';
  await claim();await policy.run('report_work_progress',run);
  if(condition==='handoff')responses.report_work_progress.handoff_requested=true;
  if(condition==='new input')responses.report_work_progress.new_inputs=[{seq:8}];
  assert.equal((await policy.run('return_branch_for_revision',args)).saved,false);
  assert.ok(!calls.some(c=>['continue_work_item','release_work_item'].includes(c.name)));
 });
}
test('synthesis sees only actual frozen branch outputs, can correct a wrong ID',async t=>{
 const {claim,policy,responses,calls}=scenario(t);
 responses.get_work_item.latest_result.files=[{attachment_id:'att_new',original_name:'LidV2.obj'}];
 const ctx=await claim();
 assert.equal(ctx.branch_files[0].attachment_id,'att_new');
 const correction=await policy.run('get_attachment',{attachment_id:'att_typo'});
 assert.equal(correction.downloaded,false);
 assert.equal(correction.branch_files[0].attachment_id,'att_new');
 assert.ok(!calls.some(c=>c.name==='get_attachment'));
 assert.equal(policy.error,null);
});
test('a replaced branch does not supply a new or foreign file to old synthesis',async t=>{
 const {claim,policy,responses}=scenario(t);
 responses.get_work_item.latest_result={message_id:'msg_other',files:[{attachment_id:'att_other'}]};
 assert.equal((await claim()).branch_files,undefined);
 assert.ok(!policy.files.has('att_other'));
});
for (const mode of ['timeout','bad hash','server unavailable']) {
 test('read-only attachment recovery: '+mode,async t=>{
  const data=Buffer.from('mesh bytes');
  const {policy,claim,calls}=setup(t,{get_attachment:{id:'att_1',conversation_id:task.conversation_id,
    original_name:'model.obj',sha256:sha256(data),size_bytes:data.length,download:{url:'https://convault.example.com/input',headers:{}}}});
  const {task_directory}=await claim();
  let count=0;
  t.mock.method(globalThis,'fetch',async(url,options)=>{
   assert.equal(options.method,'GET');count++;
   if(mode==='timeout'&&count===1)throw new DOMException('stalled','TimeoutError');
   if(mode==='server unavailable')return new Response('',{status:503});
   return new Response(mode==='bad hash'?'corruption':data);
  });
  const operation=policy.run('get_attachment',{attachment_id:'att_1'});
  if(mode==='bad hash'){await assert.rejects(operation,/integrity/);assert.equal(count,1)}
  else if(mode==='timeout'){assert.deepEqual(fs.readFileSync((await operation).local_path),data);assert.equal(count,2)}
  else {assert.equal((await operation).downloaded,false);assert.equal(count,3);await policy.settle();assert.equal(calls.at(-1).name,'request_user_input')}
  assert.equal(calls.filter(c=>c.name==='get_attachment').length,count);
  assert.ok(!fs.readdirSync(task_directory).some(n=>n.endsWith('.part')));
 });
}

test('explicit revision policy uses only the atomic receipt, without prompt keywords', async t=>{
  const {claim,policy,calls,args,ctx,responses}=scenario(t);
  policy.atomicRevision=true;
  ctx.collaboration.allow_rework=true;
  ctx.work_item.objective='核对尺寸并组装';
  responses.return_branch_for_revision={saved:true,released:true,...run,summary_work_item_id:task.work_item_id,
    branch_work_item_id:args.branch_work_item_id,replayed:true};
  await claim(); await policy.run('report_work_progress',run);
  assert.equal((await policy.run('return_branch_for_revision',args)).released,true);
  assert.equal(calls.at(-1).name,'return_branch_for_revision');
  assert.ok(!calls.some(c=>['continue_work_item','release_work_item'].includes(c.name)));
  policy.confirm();
});
for (const flag of ['disabled','spent','unavailable']) {
  test('never fall back to separate calls with a structured policy: '+flag,async t=>{
    const {claim,policy,calls,args,ctx}=scenario(t);
    policy.atomicRevision=flag!=='unavailable';
    ctx.collaboration.allow_rework=flag!=='disabled';
    if (flag==='spent') ctx.collaboration.rework={message_id:'msg_prev'};
    await claim(); await policy.run('report_work_progress',run);
    assert.equal((await policy.run('return_branch_for_revision',args)).saved,false);
    assert.ok(!calls.some(c=>['continue_work_item','release_work_item','return_branch_for_revision'].includes(c.name)));
  });
}
test('a dropped atomic receipt retries only the identical request',async()=>{
  const calls=[];
  const remote=upstream({name:'convault',url:'https://convault.example.com/mcp',headers:[]},{
    wait:async()=>{},request:async(url,opts)=>{
      const {params,id}=JSON.parse(opts.body);
      calls.push(params);
      if(calls.length===1) throw Object.assign(new Error('lost reply'),{cause:{code:'ECONNRESET'}});
      return Response.json({id,result:{structuredContent:{saved:true,replayed:true,released:true}}});
    }
  });
  assert.equal((await remote.call('return_branch_for_revision',{...run,idempotency_key:'same-key'})).replayed,true);
  assert.equal(calls.length,2);
  assert.deepEqual(calls[0],calls[1]);
});
test('only a fresh inline assessment is reusable and it never claims',async t=>{
  const {policy,calls}=setup(t);
  policy.inlineAssessment=true;
  await policy.run('list_my_work',{});
  await policy.run('assess_work_item',target);
  assert.equal(calls.filter(c=>c.name==='assess_work_item').length,1);
  await policy.run('list_my_work',{});
  policy.latestAssessment.at-=11000;
  await policy.run('assess_work_item',target);
  assert.equal(calls.filter(c=>c.name==='assess_work_item').length,3);
  assert.ok(!calls.some(c=>c.name==='claim_work_item'));
});

test('an incomplete HTTP 200 revision receipt retries with the exact same payload', async () => {
  for (const partial of ['', '{"id":', 'event: message\ndata: {"id":', 'event: message\n']) {
    const calls = [];
    const remote = upstream({name:'convault',url:'https://convault.example.com/mcp',headers:[]}, {
      wait:async()=>{}, request:async(url,opts)=>{
        const {params,id}=JSON.parse(opts.body);
        calls.push(params);
        if (calls.length===1) return new Response(partial);
        return Response.json({id,result:{structuredContent:{saved:true,replayed:true,released:true}}});
      }
    });
    const result=await remote.call('return_branch_for_revision',{...run,idempotency_key:'receipt-key'});
    assert.equal(result.replayed,true);
    assert.equal(calls.length,2);
    assert.deepEqual(calls[0],calls[1]);
  }
});

test('incomplete ordinary write replies and explicit revision refusals are not replayed', async () => {
  const calls=[];
  const remote=upstream({name:'convault',url:'https://convault.example.com/mcp',headers:[]},{
    wait:async()=>{},request:async(url,opts)=>{
      const {params,id}=JSON.parse(opts.body);
      calls.push(params.name);
      if(params.name==='submit_work_result') return new Response('{"id":');
      return Response.json({id,error:{code:-32602,message:'invalid params'}});
    }
  });
  for (const name of ['submit_work_result','return_branch_for_revision'])
    await assert.rejects(remote.call(name,{idempotency_key:'unchanged'}));
  assert.deepEqual(calls,['submit_work_result','return_branch_for_revision']);
});

test('revision playback respects RPC failures, IDs and retry bounds', async () => {
  const server = {name:'convault',url:'https://convault.example.com/mcp',headers:[]};
  for (const [body, limit] of [
    ['{"id":null,"error":{"code":-32700}}', 1],
    ['{"id":999,"result":{"saved":true}}', 1],
    ['data: {"id":', 5],
  ]) {
    let attempts = 0;
    const remote = upstream(server, {wait:async()=>{}, request:async()=>{
      attempts++;
      return new Response(body);
    }});
    await assert.rejects(remote.call('return_branch_for_revision',{idempotency_key:'stable'}));
    assert.equal(attempts, limit);
  }
  const stream = upstream(server, {request:async(url,opts)=>{
    const {id}=JSON.parse(opts.body);
    return new Response('data: {"id":999,"result":{}}\n' +
      'data: '+JSON.stringify({id,result:{structuredContent:{saved:true}}})+'\n');
  }});
  assert.equal((await stream.call('return_branch_for_revision',{idempotency_key:'stable'})).saved,true);
});

test('use the offered compact claim and reject a focus card from a different attempt or scope',async t=>{
  const item={...task,claim_work_item_args:{context_mode:'focused',idempotency_key:'other-device'}};
  const focus={...target,...run,space_id:task.space_id,conversation_id:task.conversation_id,status:'in_progress',lease_expired:false};
  for (const change of [{space_id:8},{conversation_id:'conv_other'},{work_item_id:'wi_other'},
                        {run_id:'run_old'},{lease_expired:true}]) {
    const {policy,claim,calls,responses}=setup(t,{list_my_work:{items:[item]},get_work_item:{focus}});
    await claim();
    assert.equal(calls.at(-1).args.context_mode,'focused');
    assert.notEqual(calls.at(-1).args.idempotency_key,'other-device');
    const read=()=>policy.run('get_work_item',{...target,view:'focus'});
    assert.deepEqual((await read()).focus,focus);
    assert.equal(calls.at(-1).args.view,'focus');
    responses.get_work_item={focus:{...focus,...change}};
    await assert.rejects(read(),/Mismatched task focus/);
    await assert.rejects(policy.run('submit_work_result',result),/workflow stopped/);
  }
});

test('keep guarded page reads and stage updates bound to the active attempt',async t=>{
  const focus={...task,...run,status:'in_progress',lease_expired:false};
  const {policy,claim,calls}=setup(t,{get_work_item:{focus},
    report_work_progress:{ok:true,focus:{...focus,run_id:'run_old'}}});
  await claim();
  const args={...target,view:'page',expected_run_id:run.run_id};
  assert.deepEqual((await policy.run('get_work_item',args)).focus,focus);
  assert.deepEqual(calls.at(-1).args,{...args,space_id:task.space_id});
  await assert.rejects(policy.run('report_work_progress',{...run,include_focus:true}),/Mismatched task focus/);
  await assert.rejects(policy.run('submit_work_result',result),/workflow stopped/);
});

test('check live focus automatically before result and planning writes, even without a model read',async t=>{
  const focus={...task,...run,status:'in_progress',lease_expired:false};
  for (const planning of [false,true]) {
    for (const change of [null,{run_id:'run_other'},{space_id:9},{conversation_id:'conv_other'},
                          {work_item_id:'wi_other'},{lease_expired:true},{lease_expired:undefined},{status:'cancelled'}]) {
      const {policy,claim,calls,responses}=planning ? await planner(t) : setup(t);
      if (planning) policy.focusSupported=true;
      else {
        responses.claim_work_item.context.focus=focus;
        await claim();
        await policy.run('report_work_progress',run);
      }
      responses.get_work_item={focus:{...focus,...change}};
      const method=planning ? 'submit_collaboration_plan' : 'submit_work_result';
      const submit=()=>policy.run(method,planning ? plan : result);
      const start=calls.length;
      if (change) {
        await assert.rejects(submit(),/Mismatched task focus/);
        await assert.rejects(submit(),/workflow stopped/);
        assert.deepEqual(calls.slice(start).map(c=>c.name),['get_work_item']);
      } else {
        assert.equal((await submit()).saved,true);
        assert.deepEqual(calls.slice(start,start+3).map(c=>c.name),['get_work_item','report_work_progress',method]);
      }
      assert.deepEqual(calls[start].args,{...target,space_id:7,view:'focus'});
    }
  }
});

test('a different workspace in the assessment or claim stops the worker',async t=>{
  for (const stage of ['assess_work_item','claim_work_item']) {
    const {claim,responses,calls}=setup(t);
    const response=responses[stage];
    (response.context ?? response).focus={...task,...run,space_id:8};
    await assert.rejects(claim(),/Mismatched task focus/);
    assert.equal(calls.at(-1).name,stage);
  }
});

function textConsultation(t) {
  const item={...own,updated_at:'v1',claim_work_item_args:{work_item_id:own.work_item_id,idempotency_key:'direct-only'}};
  const state=setup(t,{
    list_my_work:{...readyList,items:[item]},
    assess_work_item:{work_item:own,status:'pending',files:[],fits:true,text_consultation:true},
    claim_work_item:{claimed:true,...run,lease_token:'cvl_hidden',context:{work_item:own}}
  });
  state.responses.assess_work_item.work_item={...own,updated_at:'v1'};
  return state;
}
test('the consultation hint is read-only; an explicit claim rechecks version and uses fenced bridge keys',async t=>{
  const {policy,calls}=textConsultation(t);
  const key=policy.consultationOffer(await policy.preview());
  assert.equal(key,own.work_item_id);
  assert.equal(policy.listed,false);
  assert.throws(()=>policy.confirm(),/assignment list/);
  assert.deepEqual(calls.map(x=>x.name),['list_my_work','assess_work_item']);
  const receipt=await policy.run('claim_work_item',{work_item_id:key});
  assert.equal(receipt.claimed,true);
  assert.deepEqual(calls.slice(2).map(x=>x.name),['list_my_work','assess_work_item','claim_work_item']);
  assert.equal(calls.at(-1).args.fenced,true);
  assert.notEqual(calls.at(-1).args.idempotency_key,'direct-only');
});
test('a cancellation under the claim lock invalidates the preview without poisoning discovery',async t=>{
  const {policy,calls,responses}=textConsultation(t);
  policy.versionedClaims=true;
  const key=policy.consultationOffer(await policy.preview());
  responses.claim_work_item={claimed:false,reassess:true};
  const refused=await policy.run('claim_work_item',{work_item_id:key});
  assert.equal(refused.claimed,false);
  assert.equal(calls.at(-1).args.expected_updated_at,'v1');
  assert.equal(policy.active,null);
  assert.equal(policy.assigned.size,0);
  assert.equal(policy.assessed.size,0);
  assert.throws(()=>policy.confirm(),/assignment list/);
  responses.list_my_work={items:[]};
  assert.equal((await policy.run('list_my_work',{})).count,0);
  policy.confirm();
});
test('changed, replaced, busy and ambiguous assignments never inherit a prior offer',async t=>{
  for (const change of ['changed','other','busy','multiple','follow-up','wrong id','expired read']) {
    const {policy,calls,responses:r}=textConsultation(t);
    const key=policy.consultationOffer(await policy.preview());
    const item=r.list_my_work.items[0], assessment=r.assess_work_item;
    if (change==='changed') item.updated_at=assessment.work_item.updated_at='v2';
    if (change==='other') item.work_item_id=assessment.work_item.work_item_id='wi_'+'8'.repeat(32);
    if (change==='busy') assessment.capacity_problem='busy';
    if (change==='multiple') r.list_my_work.items.push(task);
    if (change==='follow-up') delete assessment.text_consultation;
    if (change==='expired read') policy.remote.call=async()=>{throw new Error('timeout')};
    const reply=await policy.run('claim_work_item',{work_item_id:change==='wrong id'?'wi_old':key});
    assert.equal(reply.claimed,false,change);
    assert.ok(!calls.some(c=>c.name==='claim_work_item'));
    assert.equal(policy.assigned.size,0);
    assert.equal(policy.listed,false);
  }
});
test('ordinary tasks, recovery, files and notices use normal discovery; managed keys stay private',async t=>{
  for(const extra of [{text_consultation:undefined},{files:[{}]},{safety_notices:['review']},
    {declared_requirements:{ram:1}},{fit_problems:['busy']},{recovery:true},
    {work_item:{...own,updated_at:'v1',risk_signals:['review']}},
    {work_item:{...own,updated_at:'v1',outstanding_inputs:1}}]) {
    const {policy,responses}=textConsultation(t);
    Object.assign(responses.assess_work_item,extra);
    if(extra.recovery) policy.resumeTask=responses.list_my_work.items[0];
    const pair=await policy.preview();
    assert.equal(policy.consultationOffer(pair),undefined);
    policy.firstRead=Promise.resolve(pair);
    for (let i=0;i<2;i++) {
      const result=await policy.run('list_my_work',{});
      assert.equal(result.items[0].claim_work_item_args,undefined);
    }
    assert.equal(responses.list_my_work.items[0].claim_work_item_args.idempotency_key,'direct-only');
  }
});

import { openWork } from './agy-work.mjs';
test('direct consultation hints require a version-aware claim endpoint',async t=>{
  for (const supported of [false,true]) {
    const {policy}=textConsultation(t);
    policy.remote.init=async()=>['list_my_work','assess_work_item','claim_work_item','report_work_progress',
      'submit_work_result','request_user_input'].map(name=>({name,inputSchema:{properties:
        name==='claim_work_item' && supported ? {expected_updated_at:{type:'string'}} : {}}}));
    const work=await openWork({},'event',null,()=>{},policy.remote,null,false,true);
    try {
      await new Promise(resolve=>setImmediate(resolve));
      assert.equal(await work.preparePrompt('session'),supported ? own.work_item_id : undefined);
    } finally { await work.close(); }
  }
});
test('a malformed claim refusal carrying a run cannot be treated as safe to retry',async t=>{
  const {policy,responses}=textConsultation(t);
  policy.versionedClaims=true;
  const key=policy.consultationOffer(await policy.preview());
  responses.claim_work_item={claimed:false,reassess:true,...run};
  await assert.rejects(policy.run('claim_work_item',{work_item_id:key}),/Claim failed/);
  await assert.rejects(policy.run('list_my_work',{}),/workflow stopped/);
});
test('assigned MCP permissions are scoped to one instance, and discovery overlaps ACP startup',async t=>{
  const {promise,resolve}=Promise.withResolvers();
  const work=await openWork({},'event',null,()=>{},{
    init:()=>promise,call:async()=>({...scopeEmpty,items:[],count:0})
  },null,false,true);
  t.after(()=>work.close());
  const {name}=work.server;
  const permit=(ServerName,ToolName='claim_work_item',args)=>work.permits({
    name:'call_mcp_tool',rawInput:{ServerName,ToolName},args});
  assert.equal(permit(name),false);
  resolve(['list_my_work','assess_work_item','claim_work_item','report_work_progress',
    'submit_work_result','request_user_input'].map(name=>({name,inputSchema:{properties:{}}})));
  assert.equal(await work.preparePrompt('session'),undefined);
  assert.equal(permit(name),true);
  assert.equal(permit(name+'_a1b2c3d4'),true);
  for (const other of ['convault','convault_12345678',name+'_bad',name+'_12345678_more',null]) assert.equal(permit(other),false);
  assert.equal(permit(name,'other'),false);
  assert.equal(permit(name,'list_my_work',{ServerName:'other',ToolName:'list_my_work'}),false);
});
test('failed parallel discovery prevents the model turn',async()=>{
  const work=await openWork({},'event',null,()=>{},{init:async()=>{throw new Error('unavailable')}},null,false,true);
  try { await assert.rejects(work.preparePrompt('session'),/unavailable/); }
  finally { await work.close(); }
});

test('the scoped MCP handshake provides static instructions without reading tasks', async t=>{
  const {policy,calls}=textConsultation(t);
  policy.remote.init=async()=>['list_my_work','assess_work_item','claim_work_item','report_work_progress',
    'submit_work_result','request_user_input'].map(name=>({name,inputSchema:{properties:{}}}));
  const work=await openWork({},'event',null,()=>{},policy.remote);
  t.after(()=>work.close());
  const {url,headers}=work.server;
  const init=authorization=>fetch(url,{method:'POST',headers:{authorization},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-03-26'}})});
  assert.equal((await init('Bearer wrong')).status,403);
  const {result}=await (await init(headers[0].value)).json();
  assert.match(result.instructions,/claim_work_item.*work_item_id.*list_my_work.*assessment/);
  assert.doesNotMatch(result.instructions,/wi_|Bearer |https?:/);
  assert.deepEqual(calls,[]);
});

test('only listed personal Steward correction pairs can be read and answered without a task', async()=>{
  const key={message_id:'msg_1',check_id:'cr_123'};
  const calls=[];
  const remote={call:async(name,args)=>{
    calls.push(name);
    if (name==='list_my_work') return {items:[],steward:[{correction_reviews:[key],assignment_id:'private'}]};
    return args.findings ? {saved:true} : {targets:[{seq:2}]};
  }};
  const work=new AssignedWork(remote);
  const name='steward_review_correction';
  await assert.rejects(work.execute(name,key),/not assigned/);
  const list=await work.run('list_my_work',{});
  assert.deepEqual(list.correction_reviews,[key]);
  assert.equal(list.steward,undefined);
  await assert.rejects(work.execute(name,{...key,check_id:'cr_2'}),/not assigned/);
  const read=await work.run(name,key);
  assert.deepEqual(read.targets,[{seq:2}]);
  assert.match(read.submit_with,/findings/);
  assert.throws(()=>work.confirm(),/Pending corrections/);
  assert.ok((await work.run(name,{...key,findings:[{seq:2,status:'unchanged',reason:'time'}]})).saved);
  work.confirm();
  await assert.rejects(work.execute(name,key),/not assigned/);
  assert.deepEqual(calls,['list_my_work',name,name]);
});

test('correction IDs resolve to the listed message only, even when several checks are waiting', async()=>{
  const one={message_id:'msg_a',check_id:'cr_a'},two={message_id:'msg_b',check_id:'cr_b'};
  const sent=[], name='steward_review_correction';
  let pending=[one,two];
  const work=new AssignedWork({call:async(tool,args)=>{
    if(tool==='list_my_work') return {items:[],steward:[{correction_reviews:pending}]};
    sent.push(args);
    return args.dismiss ? {saved:true} : {targets:[]};
  }});
  await work.run('list_my_work',{});
  await assert.rejects(work.execute(name,{...one,check_id:two.check_id}),/not assigned/);
  await assert.rejects(work.execute(name,{message_id:one.message_id}),/not assigned/);
  await work.run(name,{check_id:two.check_id});
  await work.run(name,{check_id:two.check_id,dismiss:true});
  await assert.rejects(work.execute(name,{check_id:two.check_id}),/not assigned/);
  pending=[];
  await work.run('list_my_work',{});
  await assert.rejects(work.execute(name,{check_id:one.check_id}),/not assigned/);
  assert.deepEqual(sent,[two,{...two,dismiss:true}]);
  work.confirm();
});

test('a sole correction arrives with scoped material, without a second model read',async()=>{
  const key={message_id:'msg_1',check_id:'cr_1'}, calls=[];
  const work=new AssignedWork({call:async(name,args)=>{
    calls.push(name);
    if (name==='list_my_work') return {items:[],steward:[{correction_reviews:[key]}]};
    if (args.dismiss) return {saved:true};
    assert.deepEqual(args,key);
    return {...key,targets:[{seq:2}]};
  }});
  work.inlineCorrection=true;
  const list=await work.run('list_my_work',{});
  assert.equal(list.correction_reviews[0].targets[0].seq,2);
  assert.throws(()=>work.confirm(),/Pending corrections/);
  await work.run('steward_review_correction',{check_id:key.check_id,dismiss:true});
  work.confirm();
  assert.deepEqual(calls,['list_my_work','steward_review_correction','steward_review_correction']);
});

function correctionRemote(send) {
  return upstream({name:'convault',url:'https://convault.example.com/mcp',headers:[]},{
    wait:async()=>{}, request:async(_,opts)=>{
      const {id,params}=JSON.parse(opts.body);
      const data=send(params.arguments);
      if (data instanceof Response) return data;
      return Response.json({id,result:{structuredContent:data}});
    }
  });
}
test('retry a dropped correction read, with a hard bound and no retries on denial',async()=>{
  const key={message_id:'msg_1',check_id:'cr_1'};
  for (const status of [403,503,200]) {
    let n=0;
    const remote=correctionRemote(args=>{
      assert.deepEqual(args,key);
      n++;
      if (status!==200) return new Response(null,{status});
      if (n===1) throw Object.assign(new Error(),{cause:{code:'UND_ERR_CONNECT_TIMEOUT'}});
      return {...key,targets:[]};
    });
    const result=remote.call('steward_review_correction',key);
    if(status===200) assert.deepEqual((await result).targets,[]);
    else await assert.rejects(result,/HTTP/);
    assert.equal(n,status===403?1:status===503?3:2);
  }
});
test('resolve a lost response by receipt, resubmit only to the same pending check',async()=>{
  const key={message_id:'msg_1',check_id:'cr_1'};
  for(const state of ['saved','pending','changed','denied','mismatched-rpc']) {
    const args={...key,dismiss:true},calls=[];
    const remote=correctionRemote(input=>{
      calls.push(input);
      if(calls.length===1) return new Response(state==='mismatched-rpc'?'{"id":123,"result":{}}':'{"id":');
      if(calls.length===2) {
        assert.deepEqual(input,key);
        if(state==='denied') return new Response(null,{status:403});
        if(state==='saved') return {saved:true,replayed:true};
        return {...key,check_id:state==='changed'?'cr_2':key.check_id,targets:[{seq:2}]};
      }
      assert.deepEqual(input,args);
      return {saved:true};
    });
    const result=remote.call('steward_review_correction',args);
    if(['saved','pending'].includes(state)) assert.equal((await result).saved,true);
    else await assert.rejects(result);
    assert.equal(calls.length,state==='mismatched-rpc'?1:state==='pending'?3:2);
  }
});

async function recoveryWork(t,policy,resumeTask,resumeReleased=false) {
  policy.remote.init=async()=>['list_my_work','assess_work_item','claim_work_item','report_work_progress',
    'submit_work_result','request_user_input'].map(name=>({name,inputSchema:{properties:
      name==='claim_work_item' ? {expected_updated_at:{},work_item_id:{}} : {}}}));
  const work=await openWork({isolatedTask:true,resumeTask,resumeReleased,workspace:policy.workspace},
    'event',null,()=>{},policy.remote,null,false,true);
  t.after(()=>work.close());
  return work;
}

test('isolated recovery offers a version-bound claim, never claims for the agent or repeats a write',async t=>{
  const {policy,calls,responses:r}=textConsultation(t);
  const item=r.list_my_work.items[0];
  Object.assign(r.assess_work_item,{text_consultation:false,files:[{original_name:'untrusted.txt'}]});
  const work=await recoveryWork(t,policy,item);
  assert.deepEqual(await work.preparePrompt('fresh'),{resume:item.work_item_id});
  assert.deepEqual(await work.retryUnclaimed(),{resume:item.work_item_id});
  assert.ok(!calls.some(x=>x.name==='claim_work_item'));
  const server=work.server;
  const claim=async args=>{
    const reply=await fetch(server.url,{method:'POST',headers:{Authorization:server.headers[0].value},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'claim_work_item',arguments:args}})});
    return (await reply.json()).result;
  };
  assert.equal(JSON.parse((await claim({work_item_id:'wi_other'})).content[0].text).claimed,false);
  assert.ok(!calls.some(x=>x.name==='claim_work_item'));
  assert.equal(JSON.parse((await claim({})).content[0].text).claimed,true);
  assert.equal((await claim({})).isError,true);
  assert.equal(calls.at(-1).args.work_item_id,item.work_item_id);
  assert.equal(calls.at(-1).args.expected_updated_at,'v1');
  assert.equal(calls.at(-1).args.session_hint,'fresh');
  assert.equal(calls.at(-1).args.fenced,true);
  assert.equal(await work.retryUnclaimed(),undefined);
  assert.equal(calls.filter(x=>x.name==='claim_work_item').length,1);
});

test('recovery skips changed scopes, unsafe tasks, unsupported servers and busy executors',async t=>{
  for (const change of ['version','space','conversation','id','risk','input','requirements','busy','legacy','shared','handoff']) {
    const {policy,responses:r}=textConsultation(t);
    const item=r.list_my_work.items[0];
    policy.resumeTask={...item};
    policy.isolatedTask=change!=='shared';
    policy.versionedClaims=change!=='legacy';
    if (change==='version') policy.resumeTask.updated_at='older';
    if (change==='space') policy.resumeTask.space_id=9;
    if (change==='conversation') policy.resumeTask.conversation_id='other';
    if (change==='id') policy.resumeTask.work_item_id='wi_'+'a'.repeat(32);
    if (change==='risk') r.assess_work_item.safety_notices=['warning'];
    if (change==='input') item.outstanding_inputs=1;
    if (change==='requirements') r.assess_work_item.declared_requirements={ram:1024};
    if (change==='busy') r.assess_work_item.capacity_problem='busy';
    if (change==='handoff') item.handoff_request={};
    assert.equal(policy.resumeOffer(await policy.preview()),undefined,change);
    assert.equal(policy.assigned.size,0);
  }
});

test('cold ACP startup refreshes an expired recovery preview and rejects any change',async t=>{
  let now=0;
  t.mock.method(performance,'now',()=>now);
  for (const changed of [true,false]) {
    const {policy,responses:r,calls}=textConsultation(t);
    const target={...r.list_my_work.items[0]};
    const work=await recoveryWork(t,policy,target);
    await new Promise(resolve=>setImmediate(resolve));
    now+=12000;
    if (changed) r.list_my_work.items[0].updated_at=r.assess_work_item.work_item.updated_at='v2';
    assert.deepEqual(await work.preparePrompt('cold'),changed ? undefined : {resume:target.work_item_id});
    assert.deepEqual(calls.map(x=>x.name),['list_my_work','assess_work_item','list_my_work','assess_work_item']);
  }
});

test('only a confirmed isolated recovery can omit run_id and a stale ID never writes',async t=>{
  const {policy,responses,calls}=textConsultation(t);
  policy.resumeTask=responses.list_my_work.items[0];
  policy.isolatedTask=policy.versionedClaims=true;
  responses.submit_work_result.work_item=own;
  assert.ok(policy.resumeOffer(await policy.preview()));
  await policy.run('claim_work_item',{});
  const length=calls.length;
  for (const name of ['report_work_progress','read_work_history','submit_work_result']) {
    const refused=await policy.run(name,{run_id:'run_old'});
    assert.equal(refused.saved,false);
    assert.equal(calls.length,length);
  }
  responses.read_work_history={...own,...run,input_seq:7,items:[]};
  assert.equal((await policy.run('read_work_history',{})).run_id,run.run_id);
  assert.equal((await policy.run('report_work_progress',{note:'continued'})).ok,true);
  assert.equal((await policy.run('submit_work_result',{summary:'done'})).saved,true);
  assert.deepEqual(calls.slice(length).map(c=>c.args.run_id),Array(4).fill(run.run_id));
  policy.confirm();
});

test('regular claims still require a run ID and signal an irrevocably stopped workflow once',async t=>{
  const {policy,claim,calls}=setup(t);
  const errors=[];
  policy.onStopped=reason=>errors.push(reason);
  await claim();
  const length=calls.length;
  await assert.rejects(policy.run('report_work_progress',{note:'oops'}),/Incorrect run/);
  await assert.rejects(policy.run('report_work_progress',run),/workflow stopped/);
  assert.deepEqual(errors,['Convault report_work_progress was not confirmed: Incorrect run']);
  assert.equal(calls.length,length);
});

test('retries a failed connection once but never replays an ambiguous claim or progress note', async()=>{
  const claim={work_item_id:'wi_a',idempotency_key:'claim-a'};
  const renewal={run_id:'run_a',lease_token:'cvl_example',lease_seconds:60,space_id:9};
  for (const [name,args] of [['claim_work_item',claim],['report_work_progress',{...renewal,note:'checkpoint'}],
    ['submit_work_result',{...renewal,summary:'done'}]]) {
    for (const [cause,expected] of [[{code:'UND_ERR_CONNECT_TIMEOUT'},2],[{code:'EAI_AGAIN'},2],
        [{code:'ETIMEDOUT',syscall:'connect'},2],[{code:'ETIMEDOUT'},1],[{code:'ECONNRESET'},1],[{code:'UND_ERR_SOCKET'},1]]) {
      const sent=[];
      const remote=upstream({name:'convault',url:'https://convault.example.com/mcp',headers:[]},{
        wait:async()=>{},request:async(url,opts)=>{
          sent.push(JSON.parse(opts.body).params.arguments);
          throw new TypeError('fetch failed',{cause});
        }});
      await assert.rejects(remote.call(name,args),/fetch failed/);
      assert.deepEqual(sent,Array(expected).fill(args));
    }
  }
});

test('only a pure short fenced renewal can retry after a lost response, with a strict bound', async()=>{
  const renewal={run_id:'run_a',lease_token:'cvl_example',lease_seconds:60,space_id:9};
  for (const [extra,status,n] of [[{},503,3],[{},403,1],[{},200,3],[{note:'progress'},503,1],
    [{inputs_through_seq:10},503,1],[{tool_name:'example'},503,1],[{lease_token:null},503,1],[{lease_seconds:600},503,1]]) {
    const delays=[],requests=[];
    const remote=upstream({name:'convault',url:'https://convault.example.com/mcp',headers:[]},{
      wait:async ms=>delays.push(ms),request:async(url,opts)=>{
        requests.push(JSON.parse(opts.body).params.arguments);
        if (status===200 && requests.length===3)
          return Response.json({id:3,result:{structuredContent:{ok:true}}});
        return new Response(null,{status});
      }});
    const args={...renewal,...extra};
    const call=remote.call('report_work_progress',args);
    if(status===200)assert.deepEqual(await call,{ok:true});
    else await assert.rejects(call,/HTTP/);
    assert.deepEqual(requests,Array(n).fill(args));
    assert.deepEqual(delays,n===3?[350,1000]:[]);
  }
});

test('history unlocks files only after verifying the active run, scope and input boundary',async t=>{
  const history={...task,...run,input_seq:6,items:[{seq:4,attachments:[{attachment_id:'att_prior'}]}]};
  const stale=setup(t);
  await stale.claim();
  await assert.rejects(stale.policy.run('read_work_history',{run_id:'run_other'}),/Incorrect run/);
  assert.equal(stale.calls.some(c=>c.name==='read_work_history'),false);
  for (const mismatch of [{space_id:8},{conversation_id:'conv_other'},{work_item_id:'wi_other'},
    {run_id:'run_other'},{input_seq:4}]) {
    const {policy,claim}=setup(t,{read_work_history:{...history,...mismatch}});
    await claim();
    await assert.rejects(policy.run('read_work_history',run),/Mismatched history scope/);
    assert.ok(!policy.files.has('att_prior'));
  }
  const {policy,claim,calls}=setup(t,{read_work_history:history});
  await claim();
  assert.deepEqual(await policy.run('read_work_history',{...run,query:'报价'}),history);
  assert.equal(calls.at(-1).args.query,'报价');
  assert.ok(policy.files.has('att_prior'));
  const sibling=setup(t);
  await sibling.claim();
  await assert.rejects(sibling.policy.run('get_attachment',{attachment_id:'att_prior'}),/not referenced/);
});

test('an oversized history page keeps the claim and continues with the server cursor',async t=>{
  const first={...task,...run,input_seq:18,items:[{seq:6}],has_more:true,next_before_seq:6};
  const {policy,claim,calls,responses}=setup(t,{read_work_history:first});
  await claim();
  await policy.run('report_work_progress',{...run,note:'Checking quotes'});
  const before=calls.length;
  assert.equal((await policy.run('read_work_history',{...run,limit:0})).ok,false);
  assert.equal(calls.length,before);
  const page=await policy.run('read_work_history',{...run,limit:20,query:'报价'});
  assert.equal(calls.at(-1).args.limit,12);
  assert.equal(calls.at(-1).args.query,'报价');
  responses.read_work_history={...first,items:[{seq:2}],has_more:false,next_before_seq:null};
  const next=await policy.run('read_work_history',{...run,before_seq:page.next_before_seq,limit:3,query:'报价'});
  assert.equal(calls.at(-1).args.before_seq,6);
  assert.equal(calls.at(-1).args.limit,3);
  assert.equal(next.items[0].seq,2);
  assert.equal((await policy.run('submit_work_result',result)).saved,true);
  policy.confirm();
});

test('file contents stay scoped to the discovering assignment and its current lease',async t=>{
  const args={...run,attachment_id:'att_prior',sheet:'报价',cell_range:'A1:C2'};
  const data={...task,...run,attachment_id:args.attachment_id,text:'C2 125'};
  const {claim,policy,calls}=setup(t,{
    read_work_history:{...task,...run,input_seq:8,items:[{seq:2,attachments:[{attachment_id:args.attachment_id}]}]},
    read_work_attachment:data
  });
  await claim();
  await policy.run('read_work_history',run);
  assert.deepEqual(await policy.run('read_work_attachment',args),data);
  assert.deepEqual(calls.at(-1).args,{...args,lease_token:'cvl_hidden',space_id:7});
  const sibling=setup(t);
  await sibling.claim();
  await assert.rejects(sibling.policy.run('read_work_attachment',args),/not referenced/);
  assert.ok(!sibling.calls.some(c=>c.name==='read_work_attachment'));
  for (const wrong of [{conversation_id:'conv_foreign'},{run_id:'run_stale'},{lease_expired:true},{attachment_id:'att_other'}]) {
    const other=setup(t,{read_work_attachment:{...data,attachment_id:'att_1',...wrong}});
    await other.claim();
    await assert.rejects(other.policy.run('read_work_attachment',{...run,attachment_id:'att_1'}),
      /Mismatched task focus|Unexpected attachment/);
  }
});

test('a released task recovers once during process startup and binds the real session at first progress',async t=>{
  for (const scenario of ['live','exited','changed','risk','stale-claim']) {
    const {policy,calls,responses:r}=textConsultation(t);
    const item={...r.list_my_work.items[0]};
    if (scenario==='changed') item.updated_at='old';
    if (scenario==='risk') r.assess_work_item.safety_notices=['review'];
    if (scenario==='stale-claim') r.claim_work_item={claimed:false,reassess:true};
    const work=await recoveryWork(t,policy,item,true);
    const child={pid:42,exitCode:scenario==='exited'?1:null};
    work.clientStarted(child);
    work.clientStarted(child);
    await new Promise(resolve=>setImmediate(resolve));
    const claims=()=>calls.filter(x=>x.name==='claim_work_item');
    assert.equal(claims().length,['live','stale-claim'].includes(scenario)?1:0);
    const offer=await work.preparePrompt('fresh');
    if (scenario!=='live') {
      assert.ok(!offer?.claimed);
      continue;
    }
    assert.deepEqual(offer,{resume:item.work_item_id,claimed:true});
    assert.deepEqual(await work.retryUnclaimed(),offer);
    assert.equal(claims()[0].args.expected_updated_at,'v1');
    assert.equal(claims()[0].args.fenced,true);
    const call=async(name,args={})=>{
      const response=await fetch(work.server.url,{method:'POST',headers:{Authorization:work.server.headers[0].value},
        body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})});
      return JSON.parse((await response.json()).result.content[0].text);
    };
    assert.equal((await call('claim_work_item',{work_item_id:'wi_other'})).claimed,false);
    assert.deepEqual((await call('list_my_work')).claimable,[item.work_item_id]);
    const receipt=await call('claim_work_item');
    assert.equal(receipt.run_id,run.run_id);
    assert.ok(!JSON.stringify(receipt).includes('cvl_hidden'));
    assert.equal(await work.retryUnclaimed(),undefined);
    assert.equal((await call('report_work_progress')).ok,true);
    assert.equal(calls.at(-1).args.session_hint,'fresh');
    assert.equal(claims().length,1);
  }
});

test('concurrent prompt and retry never replay a recovery claim with an unknown outcome',async t=>{
  const {policy,calls,responses}=textConsultation(t);
  const call=policy.remote.call;
  const {promise,reject}=Promise.withResolvers();
  policy.remote.call=async(name,args)=>{
    const value=await call(name,args);
    return name==='claim_work_item' ? promise : value;
  };
  const work=await recoveryWork(t,policy,responses.list_my_work.items[0],true);
  work.clientStarted({pid:42});
  const prompt=work.preparePrompt('fresh');
  const retry=work.retryUnclaimed();
  await new Promise(done=>setImmediate(done));
  reject(Error('unknown claim outcome'));
  await Promise.all([assert.rejects(prompt,/unknown claim/),assert.rejects(retry,/unknown claim/)]);
  assert.equal(calls.filter(c=>c.name==='claim_work_item').length,1);
});

test('DOCX end offsets only apply to the same attachment and section',async t=>{
  const data={...task,...run,attachment_id:'att_1',kind:'docx',available:true,
    text_offset:0,text:'A📄',next_text_offset:null};
  const {policy,claim,calls}=setup(t,{read_work_attachment:data});
  await claim();
  const read=(section,text_offset)=>policy.run('read_work_attachment',{...run,attachment_id:'att_1',section,text_offset});
  await read('A',0);
  assert.equal((await read('A',2)).issue,'end_of_section');
  assert.equal((await read('A',6000)).next_text_offset,null);
  await read('B',6000);
  assert.equal(calls.filter(c=>c.name==='read_work_attachment').length,2);
});

test('assigned work requires a separately configured HTTPS MCP endpoint', async t => {
  const { assignedEndpoint } = await import('./agy-work.mjs');
  const previous = process.env.CONVAULT_BRIDGE_MCP_URL;
  t.after(() => { process.env.CONVAULT_BRIDGE_MCP_URL = previous; });
  delete process.env.CONVAULT_BRIDGE_MCP_URL;
  assert.throws(assignedEndpoint, /CONVAULT_BRIDGE_MCP_URL/);
  for (const url of ['http://example.org/mcp', 'https://example.org/mcp?q=1',
    'https://name@example.org/mcp', 'https://example.org/wrong']) {
    process.env.CONVAULT_BRIDGE_MCP_URL = url;
    assert.throws(assignedEndpoint, /CONVAULT_BRIDGE_MCP_URL/);
  }
  process.env.CONVAULT_BRIDGE_MCP_URL = 'https://example.org:9443/mcp';
  assert.equal(assignedEndpoint(), 'https://example.org:9443/mcp');
});

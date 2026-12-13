import test from 'node:test';
process.env.CONVAULT_BRIDGE_MCP_URL = 'https://convault.example.com/mcp';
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

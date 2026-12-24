import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {eligible, scopedRemote, taskQueue, taskLeases} from './task-runner.mjs';
import {upstream} from './agy-work.mjs';

const task=(char,space_id)=>({work_item_id:'wi_'+char.repeat(32),conversation_id:'conv_'+char,
  space_id,status:'pending',updated_at:'2026-12-23T00:00:00Z'});
const a=task('a',1), b=task('b',2), c=task('c',1);
const list=(items)=>({items,project_workspaces:[{space_id:1},{space_id:2}],count:items.length});
const stalled={...a,status:'in_progress',phase:{code:'stalled'},
  current_run:{mine:true,run_id:'run_one',lease_expired:true}};

test('only an expired own attempt may restart, respecting capacity and handoff',()=>{
  const blocked=[{...stalled,waiting:{}},{...stalled,handoff_request:{}},
    {...stalled,current_run:{...stalled.current_run,mine:false}},
    {...stalled,current_run:{...stalled.current_run,lease_expired:false}},
    {...b,not_offered:'approval'},{...b,space_id:3},{...b,status:'completed'}];
  const input=list([stalled,b,...blocked]);
  input.project_workspaces[1].capacity='full';
  assert.deepEqual(eligible(input),[stalled]);
  assert.deepEqual(eligible({...list([task('a')]),capacity:'busy'}),[]);
});

test('a model refresh cannot move to a sibling conversation, project, or personal inbox',async()=>{
  let data={...list([a,{...a,space_id:2},{...a,conversation_id:'other'},b,c]),steward:[{private:1}]};
  const remote=scopedRemote({call:async()=>data},['get_messages','get_conversation','steward_review_correction',
    'get_attachment','read_work_history'].map(name=>({name})),a);
  const first=await remote.call('list_my_work',{});
  assert.deepEqual(first.items,[a]);
  assert.deepEqual(first.steward,[]);
  assert.deepEqual(first.project_workspaces.map(p=>p.space_id),[1]);
  assert.deepEqual(await remote.init(),[{name:'get_attachment'},{name:'read_work_history'}]);
  await assert.rejects(remote.call('claim_work_item',b),/Unrelated assignment/);
  await assert.rejects(remote.call('assess_work_item',{...a,space_id:2}),/Unrelated assignment/);
  data=list([b]);
  assert.deepEqual((await remote.call('list_my_work',{})).items,[]);
});

test('duplicate wakes do not consume extra slots, next space starts before another sibling',async()=>{
  let tasks=[a,c,b],calls=[],release;
  const held=new Promise(done=>{release=done;});
  const runner=taskQueue({slots:2,identity:'agent'},new Map(),
    {init:async()=>[],call:async()=>list(tasks)},async (_cfg,_s,_r,_cat,t)=>{
      calls.push(t);
      if (t===a) await held;
      tasks=tasks.filter(x=>x!==t);
    });
  await Promise.all([runner.tick(),runner.tick()]);
  await new Promise(done=>setImmediate(done));
  assert.deepEqual(calls,[a,b]);
  await runner.tick();
  release();
  await runner.stop();
  assert.deepEqual(calls,[a,b,c]);
});

test('restart waits for expiry, resumes from server, and never replays a committed result',async()=>{
  const state=new Map(),calls=[];
  let data=list([a,b]);
  const runner=()=>taskQueue({identity:'agent'},state,{init:async()=>[],call:async()=>data},
    async (_cfg,_s,_r,_cat,t)=>{
      calls.push(t);
      if (t===a) {
        data=list([{...stalled,current_run:{...stalled.current_run,lease_expired:false}},b]);
        throw Error('client stopped');
      }
      if (t===b) {data=list([stalled]);return;}
      data=list([]);
      throw Error('committed result response lost');
    });
  const first=runner();
  await first.tick(); await first.stop();
  const restarted=runner();
  await restarted.tick(); await restarted.settle();
  assert.deepEqual(calls,[a,b]);
  await restarted.tick(); await restarted.settle();
  assert.deepEqual(calls,[a,b]);
  for (const [key,value] of state) state.set(key,JSON.stringify({...JSON.parse(value),after:0}));
  await restarted.tick(); await restarted.settle();
  await restarted.tick(); await restarted.stop();
  assert.deepEqual(calls,[a,b,stalled]);
});

test('a client exiting before claim retries promptly without inheriting a recovery claim',async()=>{
  const state=new Map(), delays=[], starts=[];
  const queue=taskQueue({identity:'agent',scheduleCheck:ms=>delays.push(ms)},state,
    {init:async()=>[],call:async()=>list([a])}, async cfg=>{
      starts.push(cfg.resumeReleased);
      throw Error('client exited before claim');
    });
  await queue.tick(); await queue.settle();
  await queue.tick();
  assert.equal(starts.length,1);
  assert.ok(delays.at(-1)>0 && delays.at(-1)<=1000);
  const [key,entry]=[...state][0];
  state.set(key,JSON.stringify({...JSON.parse(entry),after:0}));
  await queue.tick(); await queue.stop();
  assert.deepEqual(starts,[undefined,undefined]);
});

test('a failing task has a durable retry ceiling and a new version can run',async()=>{
  const state=new Map();
  let calls=0, item=a;
  for(let i=0;i<5;i++) {
    if(i===4) item={...a,updated_at:'revision'};
    const q=taskQueue({identity:'agent'},state,{init:async()=>[],call:async()=>list([item])},async()=>{
      calls++;throw Error('transport down');
    });
    await q.tick(); await q.stop();
    for(const [key,value] of state) state.set(key,JSON.stringify({...JSON.parse(value),after:0}));
    assert.equal(calls,[1,2,3,3,4][i]);
  }
});

test('explicit endpoint is pinned, non-local HTTP and credentials in URLs are refused',()=>{
  for(const endpoint of ['http://example.org/mcp','https://user@example.org/mcp','https://example.org/mcp?q=1'])
    assert.throws(()=>upstream({name:'convault',url:endpoint,headers:[]},{endpoint}));
  const endpoint='http://127.0.0.1:8123/mcp';
  assert.throws(()=>upstream({name:'convault',url:endpoint,headers:[]}));
  assert.equal(upstream({name:'convault',url:endpoint,headers:[]},{endpoint}).origin,'http://127.0.0.1:8123');
});

function recoveryFixture(t,replayed=false,client='agy') {
  const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'cv-recovery-')));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const state=new Map();
  const config={identity:'agent',client,leases:taskLeases(dir)};
  const dead=spawnSync(process.execPath,['-e','']).pid;
  const current={...stalled,phase:{code:'running'},current_run:{...stalled.current_run,lease_expired:false}};
  let item=a, launches=0;
  const releases=[];
  const remote={
    init:async()=>[],
    async call(name,args) {
      if (name==='list_my_work') return list(item ? [item] : []);
      assert.equal(name,'release_work_item');
      releases.push(args);
      assert.equal(args.lease_token,'cvl_test');
      assert.equal(args.space_id,1);
      assert.equal(args.run_id,current.current_run.run_id);
      item={...a,updated_at:'released-'+releases.length};
      return {released:true,replayed,run_id:args.run_id,work_item:item};
    }
  };
  const key=()=>[...state.keys()][0].slice('retry:'.length);
  const save=(pid=dead)=>config.leases.save(key(),pid,current.current_run.run_id,'cvl_test');
  const runner=run=>taskQueue(config,state,remote,run ?? (async()=>{
    launches++;
    save();
    item=current;
    throw Error('simulated exit');
  }));
  return {dir,current,save,runner,releases,launches:()=>launches,set:value=>{item=value;}};
}

test('only a confirmed original release carries an isolated resume hint until a new version arrives',async t=>{
  for (const client of ['codex','agy']) for (const replayed of [false,true]) {
    const f=recoveryFixture(t,replayed,client);
    const first=f.runner();
    await first.tick(); await first.stop();
    const seen=[];
    const second=f.runner(async cfg=>{seen.push(cfg.resumeReleased,cfg.resumeTask);throw Error('client stopped');});
    await second.tick(); await second.stop();
    f.set({...a,updated_at:'changed'});
    const third=f.runner(async cfg=>seen.push(cfg.resumeTask));
    await third.tick(); await third.stop();
    assert.deepEqual(seen,[replayed ? undefined : true,replayed ? undefined : {...a,updated_at:'released-1'},undefined]);
  }
});

test('confirmed client exit releases only its own fence and preserves the retry budget across restarts',async t=>{
  const f=recoveryFixture(t);
  for (let n=0;n<5;n++) {
    const q=f.runner();
    await q.tick(); await q.stop();
    assert.equal(f.launches(),Math.min(n+1,3));
    assert.equal(f.releases.length,Math.min(n,3));
  }
  assert.deepEqual(fs.readdirSync(path.join(f.dir,'leases')),[]);
  f.set({...a,updated_at:'new-user-input'});
  const q=f.runner();
  await q.tick(); await q.stop();
  assert.equal(f.launches(),4);
});

test('no early release of a living process, unrelated lease, waiting task, handoff or final delivery',async t=>{
  const f=recoveryFixture(t);
  const q=f.runner();
  await q.tick(); await q.settle();
  f.save(process.pid);
  const root=path.join(f.dir,'leases');
  assert.equal(fs.statSync(path.join(root,fs.readdirSync(root)[0])).mode & 0o777,0o600);
  await q.tick();
  for(const item of [null,{...f.current,current_run:{...f.current.current_run,run_id:'changed'}},
    {...f.current,current_run:{...f.current.current_run,mine:false}},
    {...f.current,waiting:{}},{...f.current,handoff_request:{}},{...f.current,conversation_id:'other'}]){
    f.save();
    f.set(item);
    await q.tick();
  }
  await q.stop();
  assert.equal(f.launches(),1);
  assert.equal(f.releases.length,0);
});

test('the isolated bridge sets the same bounded lease on claims and renewals',async()=>{
  const remote=scopedRemote({call:async(_,args)=>args},[],a);
  for (const op of ['claim_work_item','report_work_progress'])
    assert.equal((await remote.call(op,{...a,lease_seconds:3600})).lease_seconds,60);
});

test('service generator preserves private directory paths and never embeds credentials',t=>{
  const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'cv runner %-$-')));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  fs.writeFileSync(path.join(dir,'token'),'cvt_private_test',{mode:0o600});
  const render=(platform,name='test')=>spawnSync('python3',
    ['task-service.py',platform,dir,name],{cwd:import.meta.dirname,encoding:'utf8'});
  const mac=render('launchd');
  assert.equal(mac.status,0,mac.stderr);
  assert.ok(mac.stdout.includes(dir) && mac.stdout.includes('org.convault.tasks.test'));
  assert.match(mac.stdout,/<key>KeepAlive<\/key>\s*<true\/>/);
  const linux=render('systemd');
  assert.equal(linux.status,0,linux.stderr);
  assert.match(linux.stdout,/Restart=always/);
  assert.ok(linux.stdout.includes('cv runner %%-$$-'));
  for (const text of [mac.stdout,linux.stdout]) {
    assert.ok(text.includes('CONVAULT_TASK_SERVICE') && text.includes('--tasks'));
    assert.ok(!text.includes('cvt_private_test'));
  }
  assert.notEqual(render('launchd','../unsafe').status,0);
  fs.chmodSync(dir,0o755);
  assert.notEqual(render('systemd').status,0);
});

const disconnected=()=>new TypeError('fetch failed',{cause:{code:'UND_ERR_SOCKET'}});
const live={...stalled,current_run:{...stalled.current_run,lease_expired:false}};
const claimArgs={work_item_id:a.work_item_id,space_id:1,fenced:true,expected_updated_at:a.updated_at,
  idempotency_key:'same-claim',session_hint:'original',lease_seconds:60};
const ack={claimed:true,replayed:true,run_id:'run_one',lease_token:'cvl_receipt',context:{work_item:a}};

test('a delayed space cannot give its turn to a sibling ahead of the next ready space',async t=>{
  t.mock.timers.enable({apis:['Date'],now:100000});
  const state=new Map(), starts=[];
  const seed=taskQueue({identity:'agent'},state,{init:async()=>[],call:async()=>list([b])},
    async()=>{throw disconnected();});
  await seed.tick(); await seed.stop();
  const d=task('d',3);
  const data=list([a,c,b,d]);
  data.project_workspaces.push({space_id:3});
  const runner=taskQueue({slots:2,identity:'agent'},state,{init:async()=>[],call:async()=>data},
    async (_config,_store,_remote,_catalog,item)=>starts.push(item));
  await runner.tick(); await runner.stop();
  assert.deepEqual(starts,[a,d]);
});

test('an exhausted network retry survives restart and uses a fresh eligible list exactly once',async t=>{
  t.mock.timers.enable({apis:['Date'],now:100000});
  const state=new Map(), checks=[], launches=[];
  let offline=false, data=list([a]);
  const config={identity:'one',scheduleCheck:delay=>checks.push(delay)};
  const runner=()=>taskQueue(config,state,{init:async()=>[],async call(name,args,signal){
    assert.equal(name,'list_my_work');
    assert.ok(signal instanceof AbortSignal);
    if (offline) throw disconnected();
    return data;
  }},async (_cfg,_s,_r,_cat,item)=>{
    launches.push(item);
    if (launches.length<=3) throw disconnected();
    if (launches.length===4) throw Object.assign(Error('denied'),{httpStatus:403});
  });
  const q=runner();
  for(let i=0;i<3;i++){
    await q.tick(); await q.settle();
    await q.tick(); await q.settle();
    assert.equal(launches.length,i+1);
    assert.equal(checks.at(-1),1000*2**i);
    t.mock.timers.tick(checks.at(-1));
  }
  offline=true;
  await assert.rejects(q.tick(),/fetch failed/);
  assert.equal(checks.at(-1),1000);
  await q.stop();
  t.mock.timers.tick(35000);
  offline=false;
  const restarted=runner();
  for(const item of [live,{...a,handoff_request:{}},{...a,waiting:true},{...a,status:'completed'}]){
    data=list([item]);await restarted.tick();
  }
  assert.equal(launches.length,3);
  data=list([a]);
  await Promise.all([restarted.tick(),restarted.tick()]);
  await restarted.settle();
  t.mock.timers.tick(60000);
  await restarted.tick();await restarted.settle();
  assert.deepEqual(launches,[a,a,a,a]);
  data=list([b]);await restarted.tick();await restarted.stop();
  assert.equal(launches.at(-1),b);
});

test('lost claim receipt verifies the live run with the same fenced key and version',async()=>{
  for (const item of [a,live,{...live,handoff_request:{}},{...live,conversation_id:'sibling'},
    {...live,space_id:2},{...live,current_run:{...live.current_run,mine:false}}]) {
    const calls=[];
    const client=scopedRemote({async call(name,args){
      if(name==='list_my_work')return list([item]);
      assert.equal(name,'claim_work_item');calls.push(args);
      if(calls.length===1)throw disconnected();
      return ack;
    }},[],a);
    const result=client.call('claim_work_item',claimArgs);
    if(item===live)assert.deepEqual(await result,ack);
    else await assert.rejects(result,/fetch failed/);
    assert.deepEqual(calls,item===live?[claimArgs,claimArgs]:[claimArgs]);
  }
});

test('after offline claim loss, only an exact replay can release the dead client fence',async t=>{
  const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'cv-claim-')));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const leases=taskLeases(dir), config={identity:'test',leases}, state=new Map();
  const pid=spawnSync(process.execPath,['-e','']).pid;
  const q=taskQueue(config,state,{init:async()=>[],call:async()=>list([a])},async()=>{throw disconnected();});
  await q.tick();await q.stop();
  const key=[...state.keys()][0].slice('retry:'.length);
  for(const reply of [{...ack,replayed:false},{...ack,run_id:'foreign'},
    {...ack,context:{work_item:b}},ack]){
    leases.save(key,pid,undefined,undefined,claimArgs);
    const released=await leases.recover(config,state,{async call(name,args){
      if(name==='claim_work_item'){assert.deepEqual(args,claimArgs);return reply;}
      assert.equal(name,'release_work_item');assert.equal(reply,ack);
      assert.equal(args.lease_token,ack.lease_token);
      return {released:true,replayed:false,run_id:ack.run_id,work_item:a};
    }},list([live]),new Map());
    assert.equal(released,reply===ack);
  }
});

test('committed result with a lost receipt never replays and cannot leak to the next task',async()=>{
  const calls=[],state=new Map();
  let data=list([a]);
  const q=taskQueue({identity:'agent'},state,{init:async()=>[],call:async()=>data},async (_cfg,_s,_r,_cat,item)=>{
    calls.push(item);
    if(item===a){data=list([b]);throw disconnected();}
    data=list([]);
  });
  for(let i=0;i<5;i++){await q.tick();await q.settle();}
  assert.deepEqual(calls,[a,b]);
});

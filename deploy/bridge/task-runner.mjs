// One model turn per assigned task. The authoritative queue and receipts live
// in Convault. A restart always reads that queue before starting a new turn.
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID, createHash} from 'node:crypto';
import {spawn, execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import {createInterface} from 'node:readline';
import {once} from 'node:events';
import {openWork, upstream, transportFailure} from './agy-work.mjs';
import {runAgyAcp} from './agy-acp.mjs';
import {assignedPrompt, TASK_PROMPT} from './work-prompts.mjs';
import {Store, makeServer, decodeSecret} from './legacy.mjs';

const validId = /^wi_[0-9a-f]{32}$/;
const digest = s => createHash('sha256').update(s).digest('hex');

function taskKey(config,task) {
  return digest(JSON.stringify([config.identity,task.space_id,task.conversation_id,task.work_item_id]));
}

// A failed probe is retried by the queue, never by a long RPC backoff loop.
const probe=()=>AbortSignal.timeout(3000);
const readQueue=remote=>remote.call('list_my_work',{},probe());
const liveOwnRun=t=>t?.status==='in_progress' && t.current_run?.mine===true &&
  t.current_run.lease_expired===false && !!t.current_run.run_id && !t.handoff_request && !t.waiting && !t.not_offered;

// Only recover an already committed, version-checked claim. Its original
// expected_updated_at prevents creating a new claim if the old run disappeared.
async function claimReceipt(remote,task,claim) {
  if (!liveOwnRun(task) || !claim.expected_updated_at || !claim.idempotency_key ||
      claim.work_item_id!==task.work_item_id || claim.space_id!==task.space_id) return;
  const ack=await remote.call('claim_work_item',claim,probe());
  if (ack.replayed===true && ack.claimed===true && ack.run_id===task.current_run.run_id &&
      ack.context?.work_item?.work_item_id===task.work_item_id &&
      ack.context.work_item.conversation_id===task.conversation_id && ack.lease_token?.startsWith('cvl_')) return ack;
}

// Keep the short-lived fence separate from the model workspace and logs.
// A missing/corrupt receipt or an ambiguous process state falls back to expiry.
export function taskLeases(dir) {
  const root=path.join(dir,'leases');
  fs.mkdirSync(root,{mode:0o700,recursive:true});
  if (fs.realpathSync(root)!==root || (fs.statSync(root).mode & 0o077)) throw Error('Expected private leases directory');
  const file=key=>path.join(root,key+'.json');
  return {
    save(key,pid,run_id,lease_token,claim) {
      if (!Number.isSafeInteger(pid) || pid<1) return;
      const tmp=path.join(root,randomUUID()+'.part');
      try {
        fs.writeFileSync(tmp,JSON.stringify({pid,run_id,lease_token,claim}),{mode:0o600,flag:'wx'});
        fs.renameSync(tmp,file(key));
      } finally { fs.rmSync(tmp,{force:true}); }
    },
    clear(key) { fs.rmSync(file(key),{force:true}); },
    async recover(config,store,remote,list,active) {
      const tasks=new Map(list.items.map(t=>[taskKey(config,t),t]));
      let released=false;
      for (const entry of fs.readdirSync(root)) {
        if (entry.endsWith('.part')) { fs.rmSync(path.join(root,entry),{force:true}); continue; }
        if (!/^[0-9a-f]{64}\.json$/.test(entry)) continue;
        const key=entry.slice(0,-5), retry='retry:'+key;
        if (active.has(retry)) continue;
        const task=tasks.get(key), run=task?.current_run;
        if (!liveOwnRun(task)) { this.clear(key); continue; }
        try {
          const receipt=JSON.parse(fs.readFileSync(file(key),'utf8'));
          const {pid,claim}=receipt;
          if (!Number.isSafeInteger(pid) || pid<1) {
            this.clear(key); continue;
          }
          try {
            process.kill(pid,0);
            // launchd can start the replacement while the previous child still
            // exits. Briefly recheck instead of missing a whole polling interval.
            if (config.managedTask && process.uptime()<8) config.scheduleCheck?.(750);
            continue;
          }
          catch (e) { if (e.code!=='ESRCH') continue; }
          const {run_id,lease_token}=(claim ? await claimReceipt(remote,task,claim) : receipt) ?? {};
          if (run_id!==run.run_id || !lease_token?.startsWith('cvl_')) { this.clear(key); continue; }
          if (claim) this.save(key,pid,run_id,lease_token);
          const ack=await remote.call('release_work_item',{run_id,lease_token,
            ...(task.space_id==null ? {} : {space_id:task.space_id}),
            idempotency_key:digest('exit:'+run_id),reason:'Task client exited before delivery'},probe());
          if (!ack.released || ack.run_id!==run_id || ack.work_item?.work_item_id!==task.work_item_id) continue;
          // A release updates updated_at. It is still the same assignment and must
          // not reset the persisted limit on consecutive failed client starts.
          const prior=JSON.parse(store.get(retry)??'{}');
          // Only our own confirmed release can authorize a recovery hint. A
          // replay can describe a later version of the task, so exclude it.
          const resume=ack.replayed===false && ack.work_item.status==='pending' &&
            ack.work_item.conversation_id===task.conversation_id && !!ack.work_item.updated_at;
          store.set(retry,JSON.stringify({...prior,version:ack.work_item.updated_at,after:prior.network ? prior.after : 0,resume}));
          this.clear(key);
          released=true;
          console.log(JSON.stringify({task:task.work_item_id,run_id,state:'released_after_exit'}));
        } catch (e) {
          if (transportFailure(e)) config.scheduleCheck?.(1000);
          console.error(JSON.stringify({task:task.work_item_id,state:'release_unconfirmed'}));
        }
      }
      return released;
    }
  };
}

export function eligible(list) {
  const limits = new Map((list.project_workspaces ?? []).map(p=>[p.space_id,p.capacity]));
  return list.items.filter(t=>{
    if (!validId.test(t.work_item_id) || !t.conversation_id || t.not_offered || t.waiting || t.handoff_request) return false;
    if (t.space_id!=null && (!Number.isSafeInteger(t.space_id) || t.space_id<1 || !limits.has(t.space_id))) return false;
    if (t.space_id==null ? list.capacity : limits.get(t.space_id)) return false;
    return (t.status==='pending' && !t.current_run) ||
      (t.status==='in_progress' && t.phase?.code==='stalled' && t.current_run?.mine===true &&
       t.current_run.lease_expired===true && !!t.current_run.run_id);
  });
}

// AssignedWork also validates the assessment, attachment set, run and lease.
// Filter every read, including a model-initiated refresh after a stale claim.
export function scopedRemote(remote, catalog, target, saveClaim) {
  return {
    origin:remote.origin,
    // Never expose the conversation-wide history of sibling assignments.
    init:async()=>catalog.filter(t=>!['get_messages','get_conversation','steward_review_correction'].includes(t.name)),
    async call(name,args,signal) {
      if (name==='list_my_work') {
        const list=await remote.call(name,{},signal);
        const items=eligible(list).filter(t=>t.space_id===target.space_id &&
          t.conversation_id===target.conversation_id && t.work_item_id===target.work_item_id);
        const empty={steward:[],requests:[],requirement_briefs:[]};
        return {...empty,items,count:items.length,project_workspaces: target.space_id==null ? [] :
          [{...empty,space_id:target.space_id}]};
      }
      if (['claim_work_item','assess_work_item','decline_work_item'].includes(name) &&
          (args.work_item_id!==target.work_item_id || args.space_id!==target.space_id))
        throw Error('Unrelated assignment');
      if (name==='claim_work_item' || name==='report_work_progress') args={...args,lease_seconds:60};
      if (name==='claim_work_item' && args.fenced && args.expected_updated_at && args.idempotency_key) {
        try { return await remote.call(name,args,signal); }
        catch (e) {
          if (!transportFailure(e)) throw e;
          saveClaim?.(args);
          const list=await readQueue(remote);
          const task=list.items.find(t=>t.work_item_id===target.work_item_id &&
            t.space_id===target.space_id && t.conversation_id===target.conversation_id);
          const receipt=await claimReceipt(remote,task,args);
          if (receipt) return receipt;
          throw e;
        }
      }
      return remote.call(name,args,signal);
    }
  };
}

async function codexTurn(config, store, event, remote, spawnFn) {
  let child, timer, network=false;
  const options={...config,onStopped:(_reason,transient)=>{
    if (transient) { network=true; child?.kill('SIGKILL'); }
  }};
  const work=await openWork(options,event.id,null,entry=>store.set('lastWork',JSON.stringify(entry)),remote,store,false,true);
  try {
    await work.catalogReady;
    const server=work.server;
    const env={...process.env};
    for (const key of Object.keys(env)) if (/^(CODEX_(THREAD|SESSION|TURN)_ID|CONVAULT_)/.test(key)) delete env[key];
    env.CONVAULT_TURN=server.headers[0].value.slice(7);
    const args=['--ask-for-approval','never','exec','--ignore-user-config','--ephemeral','--skip-git-repo-check',
      '--no-subagents','--json','--sandbox','workspace-write','-C',config.workspace,
      '-c','mcp_servers.'+server.name+'={url='+JSON.stringify(server.url)+',bearer_token_env_var="CONVAULT_TURN",required=true,default_tools_approval_mode="approve"}'];
    if (config.model) args.push('-m',config.model);
    args.push('-');
    child=spawnFn(config.executable,args,{cwd:config.workspace,env,detached:!config.managedTask,stdio:['pipe','pipe','ignore']});
    work.clientStarted(child);
    const closed=once(child,'close');
    closed.catch(()=>{});
    const stop=()=>{ if(child.pid) try {
      if (config.managedTask) child.kill('SIGKILL'); else process.kill(-child.pid,'SIGKILL');
    } catch {} };
    timer=setTimeout(stop,config.turnTimeoutSeconds*1000);
    child.stdin.on('error',()=>{});
    child.stdin.end(assignedPrompt(config.wakePrompt,server.name));
    const lines=createInterface({input:child.stdout});
    let thread, completed=false;
    for await (const line of lines) {
      let msg;
      try { msg=JSON.parse(line); } catch { continue; }
      if (msg.type==='thread.started' && /^[a-f0-9-]{36}$/i.test(msg.thread_id)) {
        thread=msg.thread_id;
        store.set('conversationId',thread);
        try { await work.preparePrompt(thread); }
        catch (error) {
          // A rejected recovery must not leave a provider behind its closed bridge.
          if (child.exitCode==null && child.signalCode==null) stop();
          await closed.catch(()=>{});
          throw error;
        }
      }
      if (msg.type==='turn.completed') completed=true;
    }
    if ((await closed)[0]!==0 || !thread || !completed || network)
      throw Object.assign(Error('Codex turn interrupted'),{network});
    await work.confirm();
  } finally {
    clearTimeout(timer);
    await work.close();
  }
}

export async function runTask(config, store, remote, catalog, task, spawnFn=spawn) {
  const id=randomUUID();
  const key=taskKey(config,task);
  const workspace=path.join(config.dir,'work',key);
  fs.mkdirSync(workspace,{recursive:true,mode:0o700});
  if (fs.realpathSync(workspace)!==workspace) throw Error('Unsafe task directory');
  let pid;
  const scoped=scopedRemote(remote,catalog,task,claim=>config.leases?.save(key,pid,undefined,undefined,claim));
  // Never read a previous model's transcript, even after a permission change.
  // Keep upload receipts by run for the task's recovery path.
  const state={
    db:store.db,
    get:k=>k==='conversationId' ? undefined : store.get(key+':'+k),
    set(k,v) {
      store.set(key+':'+k,v);
      if (k==='lastWork' || k==='conversationId')
        console.log(JSON.stringify({event:id,task:task.work_item_id,...(k==='lastWork'?JSON.parse(v):{session:v})}));
    }
  };
  const launch=(...args)=>{
    const child=spawnFn(...args);
    pid=child.pid;
    if (pid) console.log(JSON.stringify({event:id,task:task.work_item_id,state:'client_started'}));
    return child;
  };
  const opts={...config,workspace,assignedWork:true,transport:'acp',mode:'auto',agyExecutable:config.executable,
    onLease:(run,token)=>config.leases?.save(key,pid,run,token),
    turnTimeoutSeconds:config.turnTimeoutSeconds??1800,wakePrompt:TASK_PROMPT,isolatedTask:true};
  if (config.client==='codex') await codexTurn(opts,state,{id},scoped,launch);
  else if (config.client==='agy') await runAgyAcp(opts,state,{id,kind:'task',received:Date.now()},launch,scoped);
  else throw Error('Unknown task client');
  config.leases?.clear(key);
}

// Each tick reconciles with the server, never with a saved webhook body. An
// interrupted turn consumes its attempt budget even if the worker itself died.
export function taskQueue(config, store, remote, run=runTask) {
  const active=new Map();
  const slots=config.slots??1;
  if (![1,2].includes(slots)) throw Error('Choose one or two execution slots');
  let polling=false, stopped=false, lastSpace;
  // Filter blocked assignments before choosing a space. A delayed retry must
  // not cause a runnable sibling in another space to miss its turn.
  function readyBySpace(list) {
    const ready=new Map();
    for (const task of eligible(list)) {
      const key='retry:'+taskKey(config,task);
      if (active.has(key)) continue;
      const prior=JSON.parse(store.get(key)??'{}');
      const changed=task.status==='pending' && prior.version!==task.updated_at;
      const attempts=changed ? 0 : prior.attempts??0;
      const network=!changed && prior.network===true;
      if (attempts>=3 && !network) continue;
      const delay=prior.after-Date.now();
      if (!changed && delay>0) {
        config.scheduleCheck?.(delay);
        continue;
      }
      const resume=!changed && prior.resume===true && task.status==='pending' && !!task.updated_at;
      const space=task.space_id??0;
      if (!ready.has(space)) ready.set(space,[]);
      ready.get(space).push({task,key,attempts,resume,returning:resume || network});
    }
    return ready;
  }

  async function tick() {
    if (polling || stopped || active.size>=slots) return;
    polling=true;
    try {
      const catalog=await remote.init();
      let list=await readQueue(remote);
      if (await config.leases?.recover(config,store,remote,list,active))
        list=await readQueue(remote);
      const ready=readyBySpace(list);
      const ids=[...ready.keys()];
      const start=ids.indexOf(lastSpace)+1;
      const spaces=ids.slice(start).concat(ids.slice(0,start));
      while (!stopped && spaces.length && active.size<slots) {
        lastSpace=spaces.shift();
        const tasks=ready.get(lastSpace);
        // Prefer recoveries within this space only. Otherwise preserve server order.
        const first=tasks.findIndex(entry=>entry.returning);
        const [{task,key,attempts,resume}]=tasks.splice(first<0 ? 0 : first,1);
        if (tasks.length) spaces.push(lastSpace);
        const id=task.work_item_id;
        // Consume the exception before launching. A crash, auth error or
        // ordinary client failure cannot inherit the previous network retry.
        const backoff=1000*2**Math.min(attempts,2);
        const attempt={version:task.updated_at,attempts:attempts+1,after:Date.now()+backoff,resume};
        store.set(key,JSON.stringify(attempt));
        // A confirmed release, never a failed first launch, permits automatic re-claim.
        const options=resume ? {...config,resumeTask:task,resumeReleased:true} : config;
        const job=Promise.resolve().then(()=>run(options,store,remote,catalog,task))
          .then(()=>store.set(key,'{}'))
          .catch(e=>{
            const transient=e.network===true || transportFailure(e);
            if (transient) store.set(key,JSON.stringify({...attempt,network:true,
              after:Date.now()+backoff}));
            console.error(JSON.stringify({task:id,state:e.state??'interrupted',attempt:attempts+1,
              next:transient?'network_recovery':attempts>=2?'review':'reconcile'}));
          })
          .finally(()=>{ active.delete(key); if (!stopped) config.scheduleCheck?.(200); });
        active.set(key,job);
      }
    } catch (e) {
      if (transportFailure(e) && !stopped) config.scheduleCheck?.(1000);
      throw e;
    } finally { polling=false; }
  }
  return {tick, async settle(){await Promise.all(active.values());},
    async stop(){stopped=true;await Promise.all(active.values());}};
}

// Dedicated formal-task executor. A signed wake accelerates the normal poll;
// no fields from the notification select a task or enter the model prompt.
export async function startTaskRunner(dir, check=false) {
  const {client,executable,model,recoveryThoughtLevel,endpoint,port,slots=1,hostSlots=1,turnTimeoutSeconds=1800,
    python='python3',capabilities='text'}=JSON.parse(fs.readFileSync(path.join(dir,'config.json'),'utf8'));
  if (!['codex','agy'].includes(client) || !path.isAbsolute(executable) ||
      (recoveryThoughtLevel!=null && (client!=='agy' || !['low','medium','high','xhigh'].includes(recoveryThoughtLevel))) ||
      typeof endpoint!=='string' || ![1,2].includes(slots) || !Number.isInteger(hostSlots) ||
      hostSlots<slots || hostSlots>64 || !Number.isInteger(turnTimeoutSeconds) ||
      turnTimeoutSeconds<1 || turnTimeoutSeconds>86400 ||
      (port!=null && (!Number.isInteger(port) || port<0 || port>65535))) throw Error('Invalid task runner settings');
  fs.accessSync(executable,fs.constants.X_OK);
  function read(name) {
    const filename=path.join(dir,name);
    if (fs.statSync(filename).mode & 0o077) throw Error('Expected private credentials file');
    return fs.readFileSync(filename,'utf8').trim();
  }
  const token=read('token');
  if (!/^cvt_[A-Za-z0-9_-]+$/.test(token)) throw Error('Invalid task token');
  const secret=port==null ? null : decodeSecret(read('webhook-secret'));
  const remote=upstream({name:'convault',url:endpoint,headers:[{name:'Authorization',value:'Bearer '+token}]},{endpoint});
  const identity=digest(JSON.stringify([endpoint,client,token]));
  const helper=fileURLToPath(new URL('../../agent/convault_workspace.py',import.meta.url));
  async function status() {
    const {stdout}=await promisify(execFile)(python,[helper,'status','--capabilities',capabilities,
      '--max-concurrent',String(slots),'--host-slots',String(hostSlots),'--work-dir',dir],{timeout:15000});
    return JSON.parse(stdout);
  }
  await status();
  if (check) { console.log(JSON.stringify({valid:true,client,slots,port})); return; }
  const leases=taskLeases(dir);
  const store=new Store(path.join(dir,'tasks.sqlite'));
  let pending, timer, followup, due, closing=false, reported=0, catalog, reporting;
  function scheduleCheck(delay) {
    const at=Date.now()+delay;
    if (closing || (followup && due<=at)) return;
    clearTimeout(followup);
    due=at;
    followup=setTimeout(async()=>{
      followup=null;
      await pending;
      wake();
    },delay);
  }
  const queue=taskQueue({dir,client,identity,executable,model,recoveryThoughtLevel,slots,turnTimeoutSeconds,leases,
    managedTask:process.env.CONVAULT_TASK_SERVICE==='1',
    scheduleCheck},store,
    {...remote,init:async()=>catalog});
  async function report() {
    // Reuse the initialized MCP connection. Reconnect after a failed report.
    const [tools,measurement]=await Promise.all([catalog ?? remote.init(AbortSignal.timeout(8000)),status()]);
    const receipt=await remote.call('report_executor_status',{status:measurement},probe());
    if (!receipt.saved) throw Error('Missing capacity receipt');
    catalog=tools;
    reported=Date.now();
  }
  async function reconcile() {
    // A periodic measurement must not block releasing a dead client's fence.
    // Always wait at startup and stop polling if the renewal failed.
    if (Date.now()-reported>60000 && !reporting)
      reporting=report().catch(e=>{
        reported=0;
        if (transportFailure(e)) scheduleCheck(1000);
        else catalog=undefined;
        console.error('Executor status unavailable. Will reconnect.');
      }).finally(()=>{ reporting=null; });
    if (!reported) await reporting;
    if (!reported || closing) return;
    await queue.tick();
  }
  function wake() {
    if (closing || pending) return;
    pending=reconcile().catch(()=>console.error('Task status or queue unavailable. Will reconcile again.'))
      .finally(()=>{ pending=null; });
  }
  const server=secret && makeServer({
    enqueue(id,hash) {
      const result=store.enqueue(id,hash);
      if (!result.duplicate) store.finish(id,'received');
      return {...result,state:'received'};
    }
  },secret,wake);
  try {
    if (server) {
      server.listen(port,'127.0.0.1');
      await once(server,'listening');
    }
    timer=setInterval(wake,10000);
    wake();
    console.log(JSON.stringify({ready:true,client,slots}));
    return {async stop() {
      closing=true;
      clearInterval(timer);
      clearTimeout(followup);
      const closed=server && new Promise(resolve=>server.close(resolve));
      await Promise.all([closed,pending,reporting,queue.stop()]);
      store.close();
    }};
  } catch (e) {
    server?.close(); store.close(); throw e;
  }
}

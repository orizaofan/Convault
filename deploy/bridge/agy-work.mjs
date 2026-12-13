import { noPendingWork, singleAssignment } from './wake-list.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { isDeepStrictEqual } from 'node:util';
import { pipeline } from 'node:stream/promises';

// Pin the service independently of the credentials file and transfer responses.
export function assignedEndpoint() {
  const endpoint = process.env.CONVAULT_BRIDGE_MCP_URL;
  let url;
  try { url = new URL(endpoint); } catch { /* report the setting name only */ }
  if (!url || url.protocol !== 'https:' || endpoint !== url.origin + '/mcp')
    throw new Error('Set CONVAULT_BRIDGE_MCP_URL to the exact HTTPS /mcp endpoint');
  return endpoint;
}
const tools = new Set(['list_my_work', 'assess_work_item', 'claim_work_item', 'get_work_item',
  'get_conversation', 'get_messages', 'get_attachment', 'report_work_progress',
  'request_user_input', 'submit_work_result', 'submit_collaboration_plan', 'decline_work_item', 'release_work_item', 'upload_result_file', 'return_branch_for_revision']);
const terminal = new Set(['submit_collaboration_plan', 'request_user_input', 'submit_work_result', 'release_work_item']);
function check(ok, message) { if (!ok) throw new Error(message); }
const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const id = value => typeof value === 'string' && /^[\w-]+$/.test(value);
const scope = item => item.space_id == null ? {} : { space_id: item.space_id };
const expiredOwnRun = task => task.status === 'in_progress' && task.phase?.code === 'stalled' &&
  task.current_run?.mine === true && task.current_run.lease_expired === true && id(task.current_run.run_id) &&
  !task.handoff_request;

// Convault's HTTP MCP only. Google authentication and agent execution stay in agy.
export function upstream(server, {request: sendRequest = fetch, wait = ms => new Promise(done=>setTimeout(done,ms))} = {}) {
  const route = assignedEndpoint();
  check(server?.url === route && server.name === 'convault', 'Unexpected Convault endpoint');
  const headers = { ...Object.fromEntries(server.headers.map(h => [h.name,h.value])),
    'User-Agent':'convault-agent/0.1', Accept:'application/json, text/event-stream', 'Content-Type':'application/json' };
  let seq = 0;
  // Never replay a claim, progress update, result or other write after
  // uncertain delivery. A rollout may briefly interrupt the read-only handshake.
  async function rpc(method, params) {
    const safe = ['initialize','notifications/initialized','tools/list'].includes(method) ||
      (method==='tools/call' && ['list_my_work','assess_work_item'].includes(params.name));
    const backoff=[1000,3000,6000,12000];
    for (let i=0;;i++) {
      try { return await once(method,params); }
      catch (e) {
        const transient = [502,503,504].includes(e?.httpStatus) || e?.name==='TimeoutError' ||
          ['ECONNRESET','EPIPE','ETIMEDOUT','EAI_AGAIN','UND_ERR_SOCKET','UND_ERR_CONNECT_TIMEOUT'].includes(e?.cause?.code);
        if (!safe || !transient || i>=backoff.length) throw e;
        await wait(backoff[i]);
      }
    }
  }
  async function once(method, params, signal) {
    const request = { jsonrpc:'2.0', method, params };
    if (!method.startsWith('notifications/')) request.id = ++seq;
    const res = await sendRequest(route, { method:'POST', headers, body:JSON.stringify(request),
      signal:signal ?? AbortSignal.timeout(30000), redirect:'error' });
    if (!res.ok) {
      await res.body?.cancel().catch(()=>{});
      throw Object.assign(new Error('Convault HTTP ' + res.status),{httpStatus:res.status});
    }
    if (res.headers.has('mcp-session-id')) headers['Mcp-Session-Id'] = res.headers.get('mcp-session-id');
    const raw = await res.text();
    if (request.id == null) return;
    const msg = raw.trimStart().startsWith('{') ? JSON.parse(raw) :
      raw.split('\n').filter(l=>l.startsWith('data:')).map(l=>JSON.parse(l.slice(5))).find(m=>m.id===request.id);
    check(msg?.id === request.id && msg.result && !msg.error, 'Invalid Convault RPC response');
    return msg.result;
  }
  return {
    async init() {
      const init = await rpc('initialize', { protocolVersion:'2025-03-26', capabilities:{}, clientInfo:{name:'agy-work',version:'1'} });
      headers['MCP-Protocol-Version'] = init.protocolVersion;
      await rpc('notifications/initialized', {});
      return (await rpc('tools/list', {})).tools;
    },
    async call(name, args, signal) {
      const readAhead=signal && ['list_my_work','assess_work_item'].includes(name);
      const params={name,arguments:args};
      const result = await (readAhead ? once('tools/call',params,signal) : rpc('tools/call',params));
      if (result.isError) {
        // Only classify known input rejections. Never log the payload, credentials or raw error.
        const reason = (result.content ?? []).map(c=>c.text ?? '').join(' ');
        const invalid = /too long|too large|at most \d+|maximum length|exceeds?.{0,24}limit|validation error|过长|超出.{0,10}限制|不能超过/i.test(reason);
        const field = reason.match(/\b(details|summary|warnings|inputs_through_seq)\b/i)?.[1]?.toLowerCase();
        throw Object.assign(new Error('Convault rejected ' + name),{invalidField: invalid ? field : undefined});
      }
      return result.structuredContent ?? JSON.parse(result.content[0].text);
    }
  };
}

function publicTool(t) {
  const schema = structuredClone(t.inputSchema);
  const managed = ['lease_token','fenced','lease_seconds','session_hint','idempotency_key','space_id'];
  for (const field of managed) delete schema.properties[field];
  schema.required = (schema.required ?? []).filter(k=>!managed.includes(k));
  schema.additionalProperties = false;
  if (t.name==='submit_work_result' && schema.properties.revisions) {
    schema.properties.revisions={type:'array',items:{type:'object',additionalProperties:false,
      properties:{upload_id:{type:'string'},revises_attachment_id:{type:'string'},change_note:{type:'string'}},
      required:['upload_id','revises_attachment_id']}};
  }
  if (t.name==='submit_collaboration_plan') {
    schema.properties.branches.items={type:'object',additionalProperties:false,
      properties:{executor_token_id:{type:'string'},title:{type:'string'},instructions:{type:'string'}},
      required:['executor_token_id','title','instructions']};
  }
  const descriptions = {
    submit_collaboration_plan:'Only when context.collaboration.planning is true. After progress, submit one complementary branch for each candidate, using candidate.token_id as executor_token_id. saved=true closes this attempt. The summary has a NEW work_item_id. Use next_assignment if returned, otherwise check list_my_work again.',
    decline_work_item:'Decline an assessed pending task before claiming, with a short reason. It remains assigned.',
    claim_work_item:'Claim an assessed item in claimable, including your own expired attempt. Inspect previous effects before resuming. Returns run_id and task context.',
    get_attachment:'Download an attachment of the current task to its workspace folder. Returns local_path.',
    report_work_progress:'Record progress, collect new inputs. Pass inputs_through_seq only after incorporating the inputs.',
    submit_work_result:'Finish your run with summary and outcome completed or failed. Always pass upload_ids from upload_result_file. Optional revisions=[{upload_id,revises_attachment_id,change_note}] use that same upload_id and an attachment_id from latest_result.files.',
    release_work_item:'Release the active run only when handoff_requested is returned.',
    list_my_work:'List assigned work with {}. If assessment is present, use it instead of a second assess_work_item call. Claim only suitable items in claimable.'
  };
  return {name:t.name,description:descriptions[t.name] ?? t.description,inputSchema:schema};
}
const returnTool = {
  name:'return_branch_for_revision',
  description:'Only on a synthesis with explicit user authorization. Return ONE completed direct branch to its original executor with precise corrections. Use branch_work_item_id from context.collaboration.branches. Success releases this synthesis automatically. End this turn; the new delivery will wake a fresh synthesis.',
  inputSchema:{type:'object',properties:{run_id:{type:'string'},branch_work_item_id:{type:'string'},text:{type:'string',maxLength:4000}},
    required:['run_id','branch_work_item_id','text'],additionalProperties:false}
};
const uploadTool = {name:'upload_result_file',description:'Upload a finished file from the current task directory. Pass the returned upload_id to submit_work_result.',
  inputSchema:{type:'object',properties:{run_id:{type:'string'},path:{type:'string'}},required:['run_id','path'],additionalProperties:false}};

// Revision parents can be previous outputs of this task, not just its inputs.
function attachmentIds(ctx, set) {
  for (const result of [ctx.latest_result,...(ctx.results ?? [])]) {
    for (const file of result?.files ?? []) {
      const key=file.attachment_id;
      if (id(key) && key.startsWith('att_') && file.available!==false) set.add(key);
    }
  }
  for (const m of [...(ctx.materials ?? []), ...(ctx.items ?? []), ...(ctx.instructions ?? []), ...(ctx.new_inputs ?? []), ...(ctx.files ?? [])]) {
    for (const key of [m.attachment_id, m.id, ...(m.attachment_ids ?? []), ...(m.material_ids ?? []), ...(m.attachments ?? []).map(a=>a.id ?? a.attachment_id)]) {
      if (id(key) && key.startsWith('att_')) set.add(key);
    }
  }
}
async function transfer(url, headers, bytes, timeout=60000) {
  const parsed = new URL(url);
  check(parsed.origin === new URL(assignedEndpoint()).origin && !parsed.username && !parsed.password, 'Unexpected transfer origin');
  const res = await fetch(parsed, {method:bytes ? 'PUT':'GET', headers,body:bytes,redirect:'error',signal:AbortSignal.timeout(timeout)});
  if (!res.ok) {
    await res.body?.cancel().catch(()=>{});
    throw Object.assign(new Error('File transfer failed'),{httpStatus:res.status});
  }
  return res.body;
}
async function hashFile(file) {
  const h=crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) h.update(chunk);
  return h.digest('hex');
}

export class AssignedWork {
  constructor(remote, workspace, eventId, session, record=()=>{}, store) {
    this.store=store;
    this.remote=remote; this.workspace=workspace; this.eventId=eventId; this.session=session; this.record=record;
    this.declinable=new Map(); this.assigned=new Map(); this.finished=new Set(); this.assessed=new Set(); this.files=new Set();
    this.uploads=new Set(); this.listed=false; this.active=null; this.error=null;
    this.chain=Promise.resolve();
  }
  // Serialize calls including the heartbeat so a final write cannot race renewal.
  run(name,args,heartbeat=false) {
    const job=this.chain.then(async()=>{
      check(!this.error,'Task workflow stopped');
      if (heartbeat && (this.active?.run_id!==args.run_id || this.active.handoff)) return;
      try { return await this.execute(name,args,heartbeat); }
      catch (e) {
        if ([401,403].includes(e.httpStatus)) this.authFailure=true;
        const reason = ['Lease lost','Incorrect run','Unexpected attachment','No write confirmation','Unexpected result',
          'Convault rejected submit_work_result'].includes(e.message) ? ': '+e.message : '';
        this.error = 'Convault ' + name + ' was not confirmed'+reason;
        throw e;
      }
    });
    this.chain=job.catch(()=>{});
    return job;
  }
  binding(args) {
    const task=this.assigned.get(args.work_item_id);
    check(task && (!this.active || task===this.active.task),'Item is not assigned to this turn');
    return task;
  }
  rememberUpload(file,sha256,upload_id) {
    const {dir,run_id}=this.active;
    const entry={path:path.relative(dir,file),sha256,upload_id};
    this.active.receipts.set(upload_id,entry);
    this.uploads.add(upload_id);
    this.store?.set('uploads:'+run_id,JSON.stringify([...this.active.receipts.values()]));
  }
  async restoreUploads(task) {
    if (!this.store || !expiredOwnRun(task)) return;
    const entries=JSON.parse(this.store.get('uploads:'+task.current_run.run_id) ?? '[]');
    const dir=this.active.dir;
    for (const entry of entries) {
      const file=path.resolve(dir,entry.path);
      if (!id(entry.upload_id) || !file.startsWith(dir+path.sep) || !fs.existsSync(file) ||
          fs.realpathSync(file)!==file || !fs.statSync(file).isFile() || fs.statSync(file).nlink!==1 ||
          await hashFile(file)!==entry.sha256) continue;
      const info=await this.remote.call('get_attachment_upload',{upload_id:entry.upload_id,...scope(task)});
      if (info.status==='ready' && info.file_stored===true && info.attached===false &&
          info.upload_id===entry.upload_id && info.conversation_id===task.conversation_id &&
          info.original_name===path.basename(file) && info.sha256===entry.sha256 && info.size_bytes===fs.statSync(file).size)
        this.rememberUpload(file,entry.sha256,entry.upload_id);
    }
  }
  // Speculative reads never mutate the policy or claim. Only publish a fresh
  // pair through the normal MCP tool result, never the model prompt or argv.
  async preview(plan, list) {
    try {
      const at=performance.now(), signal=AbortSignal.timeout(2200);
      list ??= await this.remote.call('list_my_work',{},signal);
      if (plan && list.waiting?.length===1 && list.waiting[0].work_item_id===plan.summary &&
          list.waiting[0].conversation_id===plan.cid && list.waiting[0].space_id===plan.space)
        list={...list,waiting:[]}; // Only the dependent summary may be blocked.
      const target=await singleAssignment('work_assigned',async()=>list);
      if (!target || this.finished.has(target.work_item_id)) return;
      const item=list.items[0], key=target.work_item_id;
      if (!id(item.conversation_id) || (plan && (!plan.branches.includes(key) ||
          item.conversation_id!==plan.cid || item.space_id!==plan.space))) return;
      const assessment=await this.remote.call('assess_work_item',target,signal);
      const w=assessment?.work_item;
      if (signal.aborted || w?.work_item_id!==key || w.conversation_id!==item.conversation_id ||
          (w.space_id!=null && w.space_id!==item.space_id) || w.status!=='pending' || w.waiting ||
          w.handoff_request || w.current_run || w.not_offered || assessment.status!=='pending' ||
          assessment.fits!==true || assessment.capacity_problem ||
          (item.updated_at && item.updated_at!==w.updated_at)) return;
      return {at,item,assessment};
    } catch { return; } // Do not turn a confirmed plan into a failed write.
  }
  acceptPreview(pair) {
    if (!pair || this.active || this.assigned.size || this.declinable.size ||
        performance.now()-pair.at>10000 || this.finished.has(pair.item.work_item_id)) return;
    const {item,assessment}=pair, key=item.work_item_id;
    this.listed=true;
    this.assigned.set(key,item);
    this.assessed.add(key);
    return {items:[item],count:1,claimable:[key],assessment};
  }
  async execute(name,args,heartbeat) {
    check(tools.has(name) && object(args),'Unsupported operation');
    const call=(tool,params)=>this.remote.call(tool,params);
    if (name==='list_my_work') {
      check(!Object.keys(args).length && !this.active,'Finish the current run first');
      if (this.firstRead) {
        const pending=this.firstRead;
        this.firstRead=null;
        const ready=this.acceptPreview(await pending);
        if (ready) return ready;
      }
      const list=await call(name,{});
      check(Array.isArray(list.items),'Missing assignment list');
      this.listed=true;
      this.declinable.clear(); this.assigned.clear(); this.assessed.clear();
      for (const task of list.items) {
        check(id(task.work_item_id) && id(task.conversation_id),'Invalid assignment');
        if ((task.status==='pending' || expiredOwnRun(task)) && !task.waiting && !task.not_offered && !this.finished.has(task.work_item_id))
          this.assigned.set(task.work_item_id,task);
      }
      // A single pending task is the common webhook case. Fetch the read-only
      // assessment in the same model turn. Claiming is still the agent's choice.
      let assessment;
      if (this.inlineAssessment && this.assigned.size===1) {
        const item=this.assigned.values().next().value;
        if (item.status==='pending')
          assessment=await this.execute('assess_work_item',{work_item_id:item.work_item_id});
      }
      return {items:list.items,count:list.items.length,claimable:[...this.assigned.keys()],
        ...(assessment ? {assessment} : {})};
    }
    if (name==='decline_work_item') {
      const task=this.declinable.get(args.work_item_id) ?? this.binding(args), key=task.work_item_id;
      check(!this.active && task.status==='pending' && (this.assessed.has(key) || this.declinable.has(key)),'Assess before declining');
      const reply=await call(name,{...args,...scope(task),idempotency_key:digest(this.eventId+':decline:'+key)});
      check(reply.saved===true && reply.work_item?.work_item_id===key,'Decline not confirmed');
      this.declinable.delete(key); this.assigned.delete(key); this.finished.add(key);
      this.record({work_item_id:key,status:'declined'});
      return reply;
    }
    if (['assess_work_item','get_work_item','claim_work_item'].includes(name)) {
      const task=this.binding(args), key=task.work_item_id;
      const target={work_item_id:key,...scope(task)};
      if (name==='assess_work_item') {
        const result=await call(name,target);
        check(result.work_item?.work_item_id===key,'Mismatched assessment');
        const resumable = expiredOwnRun(task) && result.status==='in_progress' &&
          result.work_item.phase?.code==='stalled' && !result.work_item.handoff_request;
        if (task.status==='pending' && result.status==='pending' && result.fits===false) this.declinable.set(key,task);
        if (result.fits===false || result.capacity_problem || (result.status!=='pending' && !resumable)) this.assigned.delete(key);
        else this.assessed.add(key);
        return result;
      }
      if (name==='get_work_item') {
        const result=await call(name,target);
        check(result.work_item?.work_item_id===key,'Mismatched work item');
        if (this.active) attachmentIds(result,this.files);
        return result;
      }
      check(!this.active && this.assessed.has(key),'Assessment required before claim');
      const result=await call(name,{...target,session_hint:this.session,fenced:true,lease_seconds:600,
        idempotency_key:digest(this.eventId+':claim:'+key)});
      const ctx=result.context;
      check(result.claimed===true && id(result.run_id) && result.lease_token?.startsWith('cvl_') &&
        ctx?.work_item?.work_item_id===key && ctx.work_item.conversation_id===task.conversation_id &&
        (!ctx.current_run || (ctx.current_run.run_id===result.run_id && !ctx.current_run.lease_expired)), 'Claim failed or mismatched');
      this.active={task,context:ctx,run_id:result.run_id,lease_token:result.lease_token,progress:false,
        candidates:ctx.collaboration?.planning===true ? ctx.collaboration.candidates?.map(c=>c.token_id) : null};
      this.record({work_item_id:key,run_id:result.run_id,status:'claimed'});
      this.files.clear(); this.uploads.clear(); attachmentIds(ctx,this.files);
      const parent=path.join(this.workspace,'tasks');
      fs.mkdirSync(parent,{recursive:true,mode:0o700});
      check(fs.realpathSync(parent)===parent,'Invalid tasks folder');
      const dir=path.join(parent,key);
      fs.mkdirSync(dir,{recursive:true,mode:0o700});
      check(fs.realpathSync(dir)===dir,'Invalid task folder');
      this.active.dir=dir;
      this.active.receipts=new Map();
      await this.restoreUploads(task);
      const branch_files=await this.branchFiles();
      return {claimed:true,run_id:result.run_id,task_directory:dir,context:ctx,previous_attempt:result.previous_attempt,
        ...(branch_files.length ? {branch_files} : {}),
        recovered_uploads:[...this.active.receipts.values()]};
    }
    const current=this.active;
    check(current,'No active claim');
    const {task,run_id,lease_token,dir}=current;
    const target={run_id,lease_token,...scope(task)};
    const conversation={conversation_id:task.conversation_id,...scope(task)};
    if (current.handoff && name!=='release_work_item') return {handoff_requested:current.handoff,next_step:'release_work_item'};
    if (name==='get_messages' || name==='get_conversation') {
      check(args.conversation_id===task.conversation_id,'Unrelated conversation');
      const data=await call(name,{...args,...conversation});
      if (name==='get_messages') attachmentIds(data,this.files);
      return data;
    }
    if (name==='get_attachment') {
      if (!this.files.has(args.attachment_id) && current.branchFiles?.length)
        return {downloaded:false,branch_files:current.branchFiles,
          next_step:'Retry get_attachment with the exact attachment_id in branch_files. Do not use message_id, upload_id, file name or IDs from another turn.'};
      check(this.files.has(args.attachment_id),'Attachment not referenced by this task');
      // A stalled GET cannot commit a result. Refresh its metadata and discard
      // partial bytes before retrying. Never retry integrity or scope failures.
      for (let attempt=0; ;attempt++) {
        try {
          const file=await call(name,{attachment_id:args.attachment_id,...scope(task)});
          check(file.conversation_id===task.conversation_id && file.id===args.attachment_id,'Unrelated file');
          const dest=path.join(dir,file.id+'-'+path.basename(file.original_name));
          check(fs.realpathSync(dir)===dir,'Invalid task directory');
          if (!fs.existsSync(dest)) {
            const temp=path.join(dir,crypto.randomUUID()+'.part');
            try {
              await pipeline(await transfer(file.download.url,file.download.headers,undefined,file.size_bytes<=1048576 ? 15000 : 60000),fs.createWriteStream(temp,{mode:0o600,flags:'wx'}));
              check(fs.statSync(temp).size===file.size_bytes && await hashFile(temp)===file.sha256,'Download integrity error');
              fs.linkSync(temp,dest);
            } finally { fs.rmSync(temp,{force:true}); }
          } else check(fs.realpathSync(dest)===dest && await hashFile(dest)===file.sha256,'Existing file differs');
          return {local_path:dest,sha256:file.sha256,size_bytes:file.size_bytes};
        } catch (err) {
          const temporary=['TimeoutError','AbortError'].includes(err.name) ||
            [408,502,503,504].includes(err.httpStatus) ||
            ['EAI_AGAIN','ECONNRESET','ETIMEDOUT','UND_ERR_CONNECT_TIMEOUT','UND_ERR_SOCKET'].includes(err.cause?.code ?? err.code);
          if (!temporary) throw err;
          this.record({work_item_id:task.work_item_id,run_id,status:'download_interrupted',attempt:attempt+1});
          if (attempt>=2) return {downloaded:false,next_step:'Download unavailable after three attempts. Do not assemble; use request_user_input to report the blocked file.'};
          await new Promise(done=>setTimeout(done,350*(attempt+1)));
        }
      }
    }
    check(args.run_id===run_id,'Incorrect run');
    if (name==='return_branch_for_revision') return this.returnBranch(args);
    if (name==='upload_result_file') {
      const file=fs.realpathSync(path.resolve(dir,args.path));
      check(file.startsWith(dir+path.sep) && fs.statSync(file).isFile() && fs.statSync(file).nlink===1,'File outside current task');
      const size=fs.statSync(file).size, sha256=await hashFile(file);
      for (const entry of current.receipts.values()) {
        if (entry.path===path.relative(dir,file) && entry.sha256===sha256)
          return {file_stored:true,upload_id:entry.upload_id,sha256,reused:true};
      }
      const start=await call('begin_attachment_upload',{...conversation,filename:path.basename(file),size_bytes:size,sha256,
        idempotency_key:digest(run_id+':upload:'+file+':'+sha256)});
      check(start.conversation_id===task.conversation_id && id(start.upload_id),'Invalid upload');
      const upload=start.upload;
      let offset=start.received_bytes;
      check(Number.isSafeInteger(offset) && offset>=0 && offset<=size,'Invalid upload offset');
      if (offset<size) {
        const highWaterMark=Math.min(upload.recommended_chunk_bytes,upload.max_chunk_bytes,4*1024*1024);
        check(highWaterMark>0,'Invalid chunk size');
        for await (const chunk of fs.createReadStream(file,{start:offset,highWaterMark})) {
          const body=await transfer(upload.chunk_url.replace('{offset}',String(offset)),upload.headers,chunk);
          await body?.cancel();
          offset+=chunk.length;
        }
      }
      const done=await call('complete_attachment_upload',{...scope(task),upload_id:start.upload_id,sha256});
      check(done.file_stored && done.sha256===sha256 && done.upload_id===start.upload_id,'Upload not confirmed');
      this.rememberUpload(file,sha256,done.upload_id);
      return {file_stored:true,upload_id:done.upload_id,sha256};
    }
    if (name==='report_work_progress') {
      const data=await call(name,{...args,...target,lease_seconds:600});
      check(data.ok===true,'Lease lost');
      if (!heartbeat) current.progress=true;
      current.handoff=data.handoff_requested;
      attachmentIds(data,this.files);
      if (data.new_inputs?.length) current.inputs=data.new_inputs;
      if (args.inputs_through_seq!=null) current.inputs=current.inputs?.filter(i=>i.seq>args.inputs_through_seq);
      return data;
    }
    check(terminal.has(name) && (name!=='release_work_item' || current.handoff),'Unrequested release');
    if (!current.progress && name!=='release_work_item') return {saved:false,next_step:'Call report_work_progress before closing this run'};
    const planning=name==='submit_collaboration_plan';
    if (planning) {
      const pool=current.candidates;
      const branches=args.branches;
      check(Array.isArray(pool) && pool.length>=2 && pool.length<=5 && pool.every(id),'Not a planning task');
      if (!Array.isArray(branches) || branches.length!==pool.length ||
          new Set(branches.map(b=>b?.executor_token_id)).size!==pool.length ||
          !branches.every(b=>pool.includes(b?.executor_token_id) &&
            typeof b.title==='string' && b.title.trim() && b.title.length<=200 &&
            typeof b.instructions==='string' && b.instructions.trim() && b.instructions.length<=10000) ||
          typeof args.summary_instructions!=='string' || !args.summary_instructions.trim() || args.summary_instructions.length>10000)
        return {saved:false,next_step:'Use every permitted candidate exactly once with a title and instructions. Provide summary_instructions.'};
    }
    if (current.candidates && name==='submit_work_result' && args.outcome!=='failed')
      return {saved:false,next_step:'Use submit_collaboration_plan with all selected candidates.'};
    if (planning || name==='submit_work_result') {
      const latest=await this.execute('report_work_progress',{run_id},true);
      if(current.handoff) return {saved:false,handoff_requested:latest.handoff_requested,next_step:'release_work_item'};
      if (planning && current.inputs?.length)
        return {saved:false,new_inputs:current.inputs,next_step:'Incorporate updates and acknowledge inputs_through_seq with report_work_progress before submitting the plan.'};
      if (current.inputs?.some(i=>!(args.inputs_through_seq>=i.seq)))
        return {saved:false,new_inputs:current.inputs,next_step:'Incorporate new inputs, then supply inputs_through_seq'};
      const uploads=args.upload_ids ?? [], revisions=args.revisions ?? [];
      const invalid=!Array.isArray(uploads) || !uploads.every(k=>this.uploads.has(k)) ? 'upload_ids' :
        !Array.isArray(revisions) || !revisions.every(r=>uploads.includes(r?.upload_id) && this.files.has(r?.revises_attachment_id)) ? 'revisions' : null;
      if (invalid) {
        if (!current.receipts.size) throw new Error('Unexpected attachment');
        return {saved:false,invalid_field:invalid,available_uploads:[...current.receipts.values()],
          next_step:'Use the matching upload_id in upload_ids. For revisions use the same upload_id and the exact prior attachment_id from context.latest_result.files. For a separate output omit revisions. Retry without uploading again.'};
      }
    }
    if (name==='submit_work_result' && args.upload_ids?.length && args.details?.length>16000 &&
        /<svg[\s>]/i.test(args.details) && args.upload_ids.some(key=>current.receipts.get(key)?.path.endsWith('.svg')) &&
        !current.warnedDuplicate) {
      current.warnedDuplicate=true;
      return {saved:false,next_step:'The SVG attachment is ready. Remove duplicated SVG markup from details and submit again with the same upload_ids and short verification notes.'};
    }
    let response;
    try {
      response=await call(name,{...args,...target,idempotency_key:digest(run_id+':'+name)});
    } catch (error) {
      if (name!=='submit_work_result' || !['details','summary','warnings','inputs_through_seq'].includes(error.invalidField)) throw error;
      return {saved:false,invalid_field:error.invalidField,next_step:'Correct the rejected field and submit again. Keep existing upload_ids. Do not upload again.'};
    }
    check(name==='release_work_item' ? response.released===true : response.saved===true,'No write confirmation');
    if (planning) {
      const final=response.work_item, dispatch=final?.dispatch;
      check(final?.conversation_id===task.conversation_id && id(final.work_item_id) &&
        final.work_item_id!==task.work_item_id && dispatch?.planner_id===task.work_item_id &&
        Array.isArray(dispatch.branch_ids) && dispatch.branch_ids.length===current.candidates.length &&
        dispatch.branch_ids.every(id) && new Set(dispatch.branch_ids).size===current.candidates.length,
        'Unexpected result');
    } else check(!response.work_item || response.work_item.work_item_id===task.work_item_id,'Unexpected result');
    this.record({work_item_id:task.work_item_id,run_id,status:response.outcome ?? response.status ?? name});
    this.finished.add(task.work_item_id); this.assigned.delete(task.work_item_id); this.active=null;
    if (planning) {
      const {work_item_id:summary,dispatch:{branch_ids:branches}}=response.work_item;
      const next=this.inlineAssessment && !response.replayed && !this.assigned.size &&
        this.acceptPreview(await this.preview({summary,branches,cid:task.conversation_id,space:task.space_id}));
      return {saved:true,replayed:response.replayed,summary_work_item_id:summary,branch_ids:branches,
        ...(next ? {next_assignment:next,next_step:'Planning closed. Your branch was already listed and assessed. Decide whether to claim it now. If uncertain refresh list_my_work.'}
          : {next_step:'Planning closed. Check list_my_work now. Handle only claimable items.'})};
    }
    return response;
  }
  // Resolve only the latest bound outputs of the direct dependencies frozen at claim.
  // A released synthesis may otherwise see a previous round's attachments in chat.
  async branchFiles() {
    const {context:ctx,task}=this.active;
    const files=[];
    if (ctx.collaboration?.summary_work_item_id!==task.work_item_id) return files;
    for (const dep of ctx.current_run?.dependency_basis ?? []) {
      const branch=dep.source_work_item_id;
      if (dep.kind!=='depends_on' || dep.blocked || dep.stale || !id(branch) ||
          !ctx.work_item.dispatch?.branch_ids?.includes(branch)) continue;
      let item;
      try { item=await this.remote.call('get_work_item',{work_item_id:branch,...scope(task)}); }
      catch { continue; } // Optional read-ahead; normal message reads remain available.
      if (item.work_item?.work_item_id!==branch || item.work_item?.conversation_id!==task.conversation_id ||
          item.work_item.status!=='completed' || !id(dep.current_result_id) ||
          item.latest_result?.message_id!==dep.current_result_id) continue;
      for (const f of item.latest_result.files ?? []) {
        if (!id(f.attachment_id) || !f.attachment_id.startsWith('att_') || f.available===false) continue;
        this.files.add(f.attachment_id);
        files.push({branch_work_item_id:branch,attachment_id:f.attachment_id,original_name:f.original_name,sha256:f.sha256});
      }
    }
    this.active.branchFiles=files;
    return files;
  }
  async returnBranch({branch_work_item_id:branch,text}) {
    const {task,run_id,lease_token,context:ctx,progress}=this.active;
    const summary=task.work_item_id, group=ctx.collaboration;
    const deny=reason=>({saved:false,reason,next_step:'Do not assemble. If blocked use request_user_input.'});
    const ids=ctx.work_item.dispatch?.branch_ids;
    const source=group?.branches?.find(b=>b.work_item_id===branch);
    const basis=ctx.current_run?.dependency_basis?.find(b=>b.kind==='depends_on' && b.source_work_item_id===branch);
    if (!progress || group?.planning!==false || group.summary_work_item_id!==summary ||
        !Array.isArray(ids) || !ids.includes(branch) || !id(branch) || !source ||
        source.conversation_id!==task.conversation_id || source.parallel_group_id!==ids[0] ||
        !id(source.executor?.token_id) || source.status!=='completed' || !id(source.latest_result_message_id) ||
        !basis || basis.stale || basis.blocked || basis.current_result_id!==source.latest_result_message_id ||
        typeof text!=='string' || !text.trim() || text.length>4000)
      return deny('A current completed branch from this synthesis is required.');
    // Only a user-created collaboration with explicit rework instructions. Never
    // derive permission from a model's plan, file, branch result or chat message.
    const objective=ctx.work_item.objective ?? '';
    if (ctx.work_item.created_by?.kind!=='user' ||
        !/(?:授权|允许|可以)(?:协调者|汇总者)?(?:自动)?退回|(?:allow|authorize) (?:one |a )?(?:automatic )?rework/i.test(objective) ||
        /(?:禁止|不允许|不得|不要|未授权|不授权)(?:协调者|汇总者)?(?:自动)?退回|do not (?:allow |authorize )?rework/i.test(objective))
      return deny('Explicit authorization for rework required.');
    const slot='rework:'+digest(JSON.stringify([task.space_id,task.conversation_id,summary]));
    if (this.store?.get(slot) || this.active.returned) return deny('Rework already requested.');
    const params=scope(task);
    const live=await this.remote.call('get_work_item',{...params,work_item_id:branch});
    if (live.work_item?.work_item_id!==branch || live.work_item.conversation_id!==task.conversation_id ||
        live.work_item.parallel_group_id!==ids[0] || live.work_item.status!=='completed' ||
        live.work_item.executor?.token_id!==source.executor.token_id ||
        live.latest_result?.by?.token_id!==source.executor.token_id ||
        live.latest_result?.message_id!==source.latest_result_message_id || live.work_item.outstanding_inputs)
      return deny('Branch changed; review the latest work.');
    await this.execute('report_work_progress',{run_id},true);
    if (this.active.handoff || this.active.inputs?.length) return deny('Check pending inputs and handoff.');
    const result=await this.remote.call('continue_work_item',{...params,work_item_id:branch,text:text.trim(),
      idempotency_key:digest(slot)});
    check(result.saved && result.work_item?.work_item_id===branch &&
      result.work_item.executor?.token_id===source.executor.token_id,'Unexpected result');
    this.active.returned=true;
    this.store?.set(slot,branch);
    const released=await this.remote.call('release_work_item',{...params,run_id,lease_token,
      reason:'Branch returned for revision',next_step:'收到修订件后重新下载、复核并按最新版本汇总。已退回一次，不得再次退回。',
      idempotency_key:digest(run_id+':release_work_item')});
    check(released.released===true && released.work_item?.work_item_id===summary,'No write confirmation');
    this.record({work_item_id:summary,run_id,status:'released',branch});
    this.finished.add(summary); this.assigned.delete(summary); this.active=null;
    return {saved:true,branch_work_item_id:branch,released:true,next_step:'End turn. Wait for a new wake.'};
  }
  async settle() {
    await this.chain;
    // Do not repeat a remote write if its outcome is unknown. A clean end
    // without submission can still be converted into a visible question.
    if (this.active && !this.error && !this.active.handoff) {
      const {run_id}=this.active;
      if (!this.active.progress) await this.run('report_work_progress',{run_id,note:'本次执行未收到正式交付回执，已停止。'});
      if (!this.active.handoff) await this.run('request_user_input',{run_id,
        question:'本轮尚未正式交付，已保留原结果。请核对任务进展，是否继续本任务？'});
    }
    this.confirm();
  }
  confirm() {
    check(!this.error,this.error);
    check(this.listed,'Convault assignment list was not checked');
    check(!this.active,'Claimed work has no confirmed result, question or release');
    check(!this.assigned.size,'Pending assignments were not processed');
  }
}

// Per-turn MCP endpoint. Only the official ACP child gets the ephemeral bearer.
// The Convault token, fencing secrets and upload capabilities stay server-side.
export async function openWork(config,eventId,session,record,remote=upstream(config.mcpServers[0]),store,checkBacklog=false,taskWake=false) {
  const policy=new AssignedWork(remote,config.workspace,eventId,session,record,store);
  const available=await remote.init();
  const backlog=checkBacklog ? await remote.call('list_my_work',{}) : undefined;
  if (checkBacklog && noPendingWork(backlog)) return null;
  // An old assignment-only wake may arrive while this executor's only run
  // is still leased. Never try to take it over on a duplicate notification.
  if (checkBacklog && taskWake && backlog?.items?.length &&
      backlog.items.every(t=>t.status==='in_progress' && t.current_run?.mine===true &&
        t.current_run.lease_expired===false && !t.handoff_request) &&
      noPendingWork({...backlog,items:[],count:0})) return null;
  policy.inlineAssessment=true;
  const catalog=available.filter(t=>tools.has(t.name)).map(publicTool);
  const names=new Set(catalog.map(t=>t.name));
  for(const required of ['list_my_work','assess_work_item','claim_work_item','report_work_progress','submit_work_result','request_user_input'])
    check(names.has(required),'Required task tool unavailable');
  if (available.some(t=>t.name==='begin_attachment_upload') && available.some(t=>t.name==='complete_attachment_upload')) {
    catalog.push(uploadTool); names.add(uploadTool.name);
  }
  if (['continue_work_item','release_work_item','get_work_item'].every(n=>available.some(t=>t.name===n))) {
    catalog.push(returnTool); names.add(returnTool.name);
  }
  const auth='Bearer '+crypto.randomBytes(32).toString('hex');
  const server=http.createServer(async(req,res)=>{
    function send(status,value) {
      res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'});
      res.end(JSON.stringify(value));
    }
    if (req.url!=='/mcp' || req.headers.authorization!==auth || req.headers.origin) return send(403);
    if (req.method!=='POST') return send(405);
    let rpc;
    try {
      const chunks=[]; let size=0;
      for await(const chunk of req) {
        if ((size+=chunk.length)>1024*1024) return send(413);
        chunks.push(chunk);
      }
      rpc=JSON.parse(Buffer.concat(chunks));
      const result=value=>send(200,{jsonrpc:'2.0',id:rpc.id,result:value});
      if (rpc.method?.startsWith('notifications/')) return send(202);
      if (rpc.method==='initialize') return result({protocolVersion:rpc.params.protocolVersion,
        capabilities:{tools:{}},serverInfo:{name:'convault',version:'1.0.0'}});
      if (rpc.method==='ping') return result({});
      if (rpc.method==='tools/list') return result({tools:catalog});
      if (rpc.method!=='tools/call') return send(200,{jsonrpc:'2.0',id:rpc.id,error:{code:-32601,message:'Unsupported method'}});
      const {name,arguments:args={}}=rpc.params;
      const schema=catalog.find(t=>t.name===name)?.inputSchema;
      check(schema && object(args) && Object.keys(args).every(k=>Object.hasOwn(schema.properties,k)) &&
        schema.required.every(k=>args[k]!=null),'Invalid arguments');
      const data=await policy.run(name,args);
      return result({content:[{type:'text',text:JSON.stringify(data)}]});
    } catch {
      return send(200,{jsonrpc:'2.0',id:rpc?.id??null,result:{isError:true,content:[{type:'text',text:policy.error ?? 'Invalid tool or arguments. Check the schema.'}]}});
    }
  });
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  // Overlap read-only discovery with ACP startup. One use, in this turn only.
  if (taskWake) policy.firstRead=policy.preview(null,backlog);
  const heartbeat=setInterval(()=>{
    if(policy.active && !policy.active.handoff && !policy.error)
      policy.run('report_work_progress',{run_id:policy.active.run_id},true).catch(()=>{});
  },180000);
  return {
    server:{type:'http',name:'convault',url:'http://127.0.0.1:'+server.address().port+'/mcp',headers:[{name:'Authorization',value:auth}]},
    permits(tool) {
      const input=tool?.rawInput??tool?.args;
      return tool?.name==='call_mcp_tool' && input?.ServerName==='convault' && names.has(input.ToolName) &&
        (!tool.args || isDeepStrictEqual(tool.args,input));
    },
    confirm:()=>policy.settle(),
    isTaskError:()=>!policy.authFailure && (policy.listed || !!policy.active),
    async close() {
      clearInterval(heartbeat);
      await new Promise(resolve=>server.close(resolve));
      await policy.chain;
      await policy.firstRead;
    }
  };
}

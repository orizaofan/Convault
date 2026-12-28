process.env.CONVAULT_BRIDGE_MCP_URL = 'https://convault.example.com/mcp';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { assignedPrompt } from './work-prompts.mjs';
import { startAgyBridge, loadAgyConfig, runAgy } from './agy.mjs';

const CONVERSATION = '00000000-0000-4000-8000-000000000001';
const OTHER = '00000000-0000-4000-8000-000000000002';
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
function signed(key, body, id, stamp = String(Math.floor(Date.now() / 1000))) {
  return { 'content-type': 'application/json', 'webhook-id': id, 'webhook-timestamp': stamp,
    'webhook-signature': 'v1,' + crypto.createHmac('sha256', key).update(`${id}.${stamp}.`).update(body).digest('base64') };
}
async function fixture(t, behavior = 'success', timeout = 5, withMcp = false, approvedMcpReads = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-webhook-'));
  for (const name of ['workspace', 'state', 'conversations']) fs.mkdirSync(path.join(dir, name));
  const key = crypto.randomBytes(32);
  fs.writeFileSync(path.join(dir, 'webhook-secret'), 'whsec_' + key.toString('base64'));
  fs.writeFileSync(path.join(dir, 'prompt'), 'Local trusted wake prompt');
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ port: 0, workspace: path.join(dir, 'workspace'),
    agyExecutable: '/usr/bin/true', conversationDir: path.join(dir, 'conversations'),
    wakePromptFile: path.join(dir, 'prompt'), mode: 'accept-edits', transport: 'acp', turnTimeoutSeconds: timeout }));
  if (withMcp) {
    const credentials = path.join(dir, 'mcp.json');
    fs.writeFileSync(credentials, JSON.stringify([{ type: 'http', name: 'convault', url: 'https://convault.example.com/mcp',
      headers: [{ name: 'Authorization', value: 'Bearer cvt_fixture_secret' }] }]), { mode: 0o600 });
    const configPath = path.join(dir, 'config.json');
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    config.mcpServersFile = credentials;
    config.approvedMcpReads = approvedMcpReads;
    fs.writeFileSync(configPath, JSON.stringify(config));
  }
  const calls = []; let active = 0, maxActive = 0;
  const spawn = (command, args, options) => {
    const child = new EventEmitter();
    child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
    const capture = { command, args, options, messages: [] }; calls.push(capture);
    active++; maxActive = Math.max(active, maxActive);
    let input = '', closed = false, promptId;
    const close = code => { if (!closed) { closed = true; active--; child.emit('close', code); } };
    child.kill = () => { close(143); return true; };
    const emit = item => child.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...item }) + '\n');
    const respond = (request, result) => emit({ id: request.id, result });
    const update = text => emit({ method: 'session/update', params: { sessionId: CONVERSATION,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
    child.stdin.on('data', b => {
      input += b;
      let index;
      while ((index = input.indexOf('\n')) >= 0) {
        const request = JSON.parse(input.slice(0, index)); input = input.slice(index + 1);
        capture.messages.push(request);
        setTimeout(() => {
          if (closed) return;
          if (request.method === 'initialize') {
            if (behavior === 'spawn-error') { child.emit('error', new Error('Cannot start')); close(1); return; }
            respond(request, { protocolVersion: 1, agentCapabilities: { loadSession: behavior !== 'no-load',
              mcpCapabilities: { http: behavior !== 'no-http-mcp' } } });
          } else if (['session/new', 'session/load'].includes(request.method)) {
            const authorization = request.params.mcpServers?.[0]?.headers?.[0]?.value;
            if (authorization) {
              update(authorization); // Simulate a poorly behaved server echo.
              child.stderr.write(authorization.slice(0, 10));
              child.stderr.write(authorization.slice(10));
            }
            if (behavior === 'auth') {
              emit({ id: request.id, error: { code: -32000, message: 'Authentication required' } }); return;
            }
            if (behavior === 'load-missing' && request.method === 'session/load') {
              emit({ id: request.id, error: { code: -32002, message: 'Session not found' } }); return;
            }
            if (request.method === 'session/load') update('HISTORICAL_REPLAY_MUST_NOT_COUNT');
            respond(request, { sessionId: behavior === 'wrong-id' ? OTHER : CONVERSATION,
              ...(behavior==='recovery-level' ? {configOptions:[{id:'thought_level',type:'select',
                currentValue:'high',options:[{value:'low'},{value:'high'}]}]} : {}) });
          } else if (['session/set_mode','session/set_config_option'].includes(request.method)) respond(request, {});
          else if (request.method === 'session/prompt') {
            if (behavior==='isolated-test') {
              const srv=capture.messages.find(r=>r.params?.mcpServers?.length).params.mcpServers[0];
              const invoke=async(name,args={})=>{
                const res=await fetch(srv.url,{method:'POST',headers:Object.fromEntries(srv.headers.map(h=>[h.name,h.value])),
                  body:JSON.stringify({jsonrpc:'2.0',id:42,method:'tools/call',params:{name,arguments:args}})});
                return (await res.json()).result;
              };
              invoke('list_my_work').then(()=>invoke('get_work_item',{work_item_id:'wi_not_offered'})).then(reply=>{
                assert.equal(reply.isError,true);respond(request,{stopReason:'end_turn'});
              });
              return;
            }
            promptId = request.id;
            if (behavior === 'timeout') return;
            if (behavior === 'crash') { close(1); return; }
            if (behavior === 'malformed') { child.stdout.write('invalid json\n'); return; }
            if (behavior === 'auth-after-init') {
              emit({ id: request.id, error: { code: -32000, message: 'Authentication required' } }); return;
            }
            if (behavior === 'command') {
              emit({ id: 'grant', method: 'session/request_permission', params: { sessionId: CONVERSATION,
                toolCall: { name: 'run_command' }, options: [{ optionId: 'allow', kind: 'allow_once' }] } }); return;
            }
            if (['permission', 'read-permission', 'write-permission', 'scoped-read'].includes(behavior)) {
              emit({ id: 'grant', method: 'session/request_permission', params: { sessionId: CONVERSATION,
                toolCall: behavior === 'permission' ? {} : { name: 'call_mcp_tool', rawInput: { ServerName: 'convault',
                  ToolName: behavior === 'write-permission' ? 'claim_work_item' : 'list_my_work', Arguments: behavior === 'scoped-read' ? { space_id: 123 } : {} } },
                options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }] } }); return;
            }
            if (behavior === 'host-tool') {
              emit({ id: 'host', method: 'terminal/create', params: { sessionId: CONVERSATION, command: 'must-not-execute' } }); return;
            }
            update('AGY_WEBHOOK_WAKE_OK\n');
            respond(request, { stopReason: behavior === 'cancelled' ? 'cancelled' : 'end_turn' });
          } else if (request.id === 'grant' || request.id === 'host') {
            update('AGY_WEBHOOK_WAKE_OK');
            emit({ id: promptId, result: { stopReason: 'end_turn' } });
          }
        }, 10);
      }
    });
    child.stdin.on('finish', () => queueMicrotask(() => close(behavior === 'exit-error' ? 1 : 0)));
    return child;
  };
  if (behavior==='isolated-test') {
    const cfg=path.join(dir,'config.json');
    fs.writeFileSync(cfg,JSON.stringify({...JSON.parse(fs.readFileSync(cfg)),assignedWork:true}));
  }
  const bridge = await startAgyBridge(dir, spawn);
  t.after(async () => { await bridge.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  const url = `http://127.0.0.1:${bridge.server.address().port}/webhooks/agy`;
  const send = async (id, payload = { type: 'test' }, signingKey = key, stamp) => {
    const body = typeof payload === 'string' ? payload : JSON.stringify(payload);
    const response = await fetch(url, { method: 'POST', headers: signed(signingKey, body, id, stamp), body });
    return { status: response.status, body: await response.json() };
  };
  const wait = async (id, state) => {
    for (let i = 0; i < 300; i++) {
      if (bridge.store.db.prepare('SELECT state FROM events WHERE id=?').get(id)?.state === state) return;
      await pause(10);
    }
    assert.fail(`Event ${id} did not reach ${state}`);
  };
  return { ...bridge, dir, key, calls, spawn, send, wait, setBehavior: value => { behavior = value; }, maxActive: () => maxActive };
}

test('YOLO is opt-in for assigned wakes only and cannot bypass receipt checks', async t => {
  const f = await fixture(t, 'command', 5, true);
  const configFile = path.join(f.dir,'config.json');
  const settings = {...JSON.parse(fs.readFileSync(configFile)), dangerouslySkipPermissions:true};
  fs.writeFileSync(configFile,JSON.stringify(settings));
  assert.throws(()=>loadAgyConfig(f.dir), /YOLO/);
  fs.writeFileSync(configFile,JSON.stringify({...settings,assignedWork:true}));
  const config = loadAgyConfig(f.dir);
  const remote = {init:async()=>['list_my_work','assess_work_item','claim_work_item','report_work_progress',
    'submit_work_result','request_user_input'].map(name=>({name,inputSchema:{properties:{}}}))};
  const run = (kind, opts=config) => {
    const id=crypto.randomUUID();
    f.store.db.prepare('INSERT INTO agy_kinds VALUES (?,?)').run(id,kind);
    return runAgy(opts,f.store,{id},f.spawn,remote);
  };
  await assert.rejects(run('wake'),/assignment list/);
  assert.deepEqual(f.calls[0].args,['acp','--dangerously-skip-permissions']);
  assert.equal(f.calls[0].messages.find(m=>m.id==='grant').result.outcome.optionId,'allow');
  await assert.rejects(run('wake',{...config,dangerouslySkipPermissions:false}),/assignment list/);
  await assert.rejects(run('test'),/approval/);
  for (const call of f.calls.slice(1)) {
    assert.deepEqual(call.args,['acp']);
    assert.equal(call.messages.find(m=>m.id==='grant').result.outcome.outcome,'cancelled');
  }
});

test('signed requests reject foreign keys, expired timestamps, malformed bodies and ID conflicts', async t => {
  const f = await fixture(t);
  const health = { type: 'bridge.healthcheck' };
  assert.equal((await f.send('health', health)).status, 200);
  assert.equal((await f.send('foreign', health, crypto.randomBytes(32))).status, 401);
  assert.equal((await f.send('expired', health, f.key, '1')).status, 401);
  assert.equal((await f.send('invalid', '{')).status, 400);
  assert.equal((await f.send('array', '[]')).status, 400);
  assert.equal((await f.send('oversize', JSON.stringify({ text: 'x'.repeat(65536) }))).status, 413);
  assert.equal(f.calls.length, 0);
  const body = { type: 'test', text: 'UNTRUSTED_PAYLOAD_MUST_NOT_RUN' };
  assert.equal((await f.send('dedup', body)).body.duplicate, false);
  assert.equal((await f.send('dedup', body)).body.duplicate, true);
  assert.equal((await f.send('dedup', { type: 'wake' })).status, 409);
  await f.wait('dedup', 'delivered');
  assert.equal(f.calls.length, 1);
  const prompt = f.calls[0].messages.find(m => m.method === 'session/prompt');
  assert.ok(!prompt.params.prompt[0].text.includes('UNTRUSTED_PAYLOAD'));
  assert.equal(f.store.get('lastSuccessfulTransport'), 'acp');
});

test('serial deliveries resume only the bound conversation and never inherit bridge secrets', async t => {
  const f = await fixture(t);
  const saved = process.env.CONVAULT_TOKEN;
  process.env.CONVAULT_TOKEN = 'never-forward-this-token';
  t.after(() => { if (saved === undefined) delete process.env.CONVAULT_TOKEN; else process.env.CONVAULT_TOKEN = saved; });
  await Promise.all([f.send('one', { type: 'wake', message: 'untrusted' }), f.send('two')]);
  await f.wait('two', 'delivered');
  assert.equal(f.maxActive(), 1);
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[0].messages.find(m => m.method === 'session/prompt').params.prompt[0].text, 'Local trusted wake prompt');
  assert.ok(f.calls[0].messages.some(m => m.method === 'session/new'));
  assert.equal(f.calls[1].messages.find(m => m.method === 'session/load').params.sessionId, CONVERSATION);
  assert.equal(f.store.get('conversationId'), CONVERSATION);
  for (const call of f.calls) {
    assert.equal(call.options.env.CONVAULT_TOKEN, undefined);
    assert.equal(call.options.env.CONVAULT_WEBHOOK_SECRET, undefined);
    assert.equal(call.options.env.CODEX_THREAD_ID, undefined);
    assert.equal(call.options.shell, false);
    assert.deepEqual(call.args, ['acp']);
    assert.equal(call.messages.find(m => m.method === 'initialize').params.clientCapabilities.terminal, false);
    assert.ok(!call.args.includes('--dangerously-skip-permissions'));
    assert.ok(!call.args.includes('--continue'));
  }
});

test('the conversation survives a listener restart', async t => {
  const f = await fixture(t);
  await f.send('before'); await f.wait('before', 'delivered');
  await f.stop();
  const next = await startAgyBridge(f.dir, f.spawn);
  try {
    const body = '{"type":"test"}';
    const response = await fetch(`http://127.0.0.1:${next.server.address().port}/webhooks/agy`, {
      method: 'POST', body, headers: signed(f.key, body, 'after')
    });
    assert.equal(response.status, 202); await response.text();
    for (let i = 0; i < 200; i++) {
      if (next.store.db.prepare('SELECT state FROM events WHERE id=?').get('after')?.state === 'delivered') break;
      await pause(10);
    }
    assert.equal(next.store.db.prepare('SELECT state FROM events WHERE id=?').get('after')?.state, 'delivered');
    assert.equal(f.calls[1].messages.find(m => m.method === 'session/load').params.sessionId, CONVERSATION);
  } finally { await next.stop(); }
});

test('recovery pauses uncertain in-flight work and retains its conversation', async t => {
  const f = await fixture(t);
  f.store.set('paused', 'true');
  await f.send('interrupted');
  f.store.set('conversationId', CONVERSATION);
  f.store.finish('interrupted', 'running');
  await f.stop();
  const next = await startAgyBridge(f.dir, () => { assert.fail('Must not rerun interrupted work'); });
  try {
    assert.equal(next.store.get('paused'), 'true');
    assert.equal(next.store.get('conversationId'), CONVERSATION);
    assert.equal(next.store.db.prepare('SELECT state FROM events WHERE id=?').get('interrupted').state, 'needs_review');
  } finally { await next.stop(); }
});

test('authentication failure blocks without endless automatic retries and retains later events', async t => {
  const f = await fixture(t, 'auth');
  await f.send('auth'); await f.wait('auth', 'blocked_auth');
  assert.equal(f.store.get('paused'), 'true');
  assert.equal(f.store.get('conversationId'), undefined);
  assert.equal((await f.send('later')).body.paused, true);
  assert.equal((await f.send('auth')).body.state, 'blocked_auth');
  assert.equal(f.store.db.prepare('SELECT state FROM events WHERE id=?').get('later').state, 'queued');
  assert.equal(f.calls.length, 1);
});

for (const behavior of ['crash', 'malformed', 'auth-after-init', 'spawn-error', 'timeout', 'cancelled', 'exit-error']) {
  test(`${behavior} requires review rather than pretending delivery succeeded`, async t => {
    const f = await fixture(t, behavior, 1);
    await f.send('failure'); await f.wait('failure', 'needs_review');
    assert.equal(f.store.get('paused'), 'true');
    assert.equal(f.calls.length, 1);
  });
}

test('missing or mismatched sessions never fall back to creating a replacement', async t => {
  const f = await fixture(t, 'load-missing');
  f.store.set('conversationId', CONVERSATION);
  await f.send('missing'); await f.wait('missing', 'needs_review');
  assert.ok(!f.calls[0].messages.some(m => m.method === 'session/new'));
  f.store.db.prepare("UPDATE events SET state='inspected' WHERE id='missing'").run();
  f.setBehavior('wrong-id');
  f.store.set('paused', 'false');
  await f.send('mismatch'); await f.wait('mismatch', 'needs_review');
  assert.equal(f.store.get('conversationId'), CONVERSATION);
  assert.ok(!f.calls[1].messages.some(m => m.method === 'session/prompt'));
});

for (const behavior of ['permission', 'host-tool']) {
  test(`${behavior} cannot grant unattended permissions or replace native tools`, async t => {
    const f = await fixture(t, behavior);
    await f.send('blocked'); await f.wait('blocked', 'needs_review');
    assert.equal(f.store.get('paused'), 'true');
    const reply = f.calls[0].messages.find(m => m.id === (behavior === 'permission' ? 'grant' : 'host'));
    if (behavior === 'permission') assert.deepEqual(reply.result, { outcome: { outcome: 'cancelled' } });
    else assert.equal(reply.error.code, -32601);
  });
}

test('a server without load capability cannot silently create a new session', async t => {
  const f = await fixture(t, 'no-load');
  f.store.set('conversationId', CONVERSATION);
  await f.send('unsupported'); await f.wait('unsupported', 'needs_review');
  assert.deepEqual(f.calls[0].messages.map(m => m.method), ['initialize']);
});

test('session MCP credentials reach new/load over ACP but never appear in bridge logs', async t => {
  const f = await fixture(t, 'success', 5, true);
  await f.send('mcp-new',{type:'wake'}); await f.wait('mcp-new', 'delivered');
  await f.send('mcp-load',{type:'wake'}); await f.wait('mcp-load', 'delivered');
  for (const [index, method] of ['session/new', 'session/load'].entries()) {
    const request = f.calls[index].messages.find(m => m.method === method);
    assert.equal(request.params.mcpServers[0].headers[0].value, 'Bearer cvt_fixture_secret');
  }
  const runs = path.join(f.dir, 'state', 'runs');
  for (const file of fs.readdirSync(runs)) {
    const logged = fs.readFileSync(path.join(runs, file), 'utf8');
    assert.ok(!logged.includes('cvt_fixture_secret'));
    assert.ok(logged.includes('[REDACTED]'));
  }
});

test('HTTP MCP capability is required before credentials are sent to a session', async t => {
  const f = await fixture(t, 'no-http-mcp', 5, true);
  await f.send('mcp-unsupported',{type:'wake'}); await f.wait('mcp-unsupported', 'needs_review');
  assert.deepEqual(f.calls[0].messages.map(m => m.method), ['initialize']);
});

test('only the explicitly approved assigned-work read can receive allow_once', async t => {
  const f = await fixture(t, 'read-permission', 5, true, ['convault/list_my_work']);
  await f.send('approved-read',{type:'wake'}); await f.wait('approved-read', 'delivered');
  const prompt = f.calls[0].messages.find(m => m.method === 'session/prompt').params.prompt[0].text;
  assert.match(prompt, /原生 MCP 工具发现功能.*convault/);
  assert.ok(!prompt.includes('cvt_fixture_secret'));
  const reply = f.calls[0].messages.find(m => m.id === 'grant');
  assert.deepEqual(reply.result, { outcome: { outcome: 'selected', optionId: 'allow' } });
});

for (const behavior of ['write-permission', 'scoped-read']) {
  test(`${behavior} is not authorized by the empty-argument read rule`, async t => {
    const f = await fixture(t, behavior, 5, true, ['convault/list_my_work']);
    await f.send('unapproved',{type:'wake'}); await f.wait('unapproved', 'needs_review');
    const reply = f.calls[0].messages.find(m => m.id === 'grant');
    assert.deepEqual(reply.result, { outcome: { outcome: 'cancelled' } });
  });
}

test('a stale task lookup before a claim is isolated and the next queued notification is delivered',async t=>{
 const send=globalThis.fetch;
 t.mock.method(globalThis,'fetch',async(url,options)=>{
   if(String(url).startsWith('http://127.0.0.1:'))return send(url,options);
   assert.equal(String(url),'https://convault.example.com/mcp');
   const {method,id,params}=JSON.parse(options.body);
   if(method==='notifications/initialized')return new Response('');
   let result;
   if(method==='initialize')result={protocolVersion:'2025-03-26'};
   else if(method==='tools/list')result={tools:['list_my_work','get_work_item','assess_work_item','claim_work_item','report_work_progress','submit_work_result','request_user_input'].map(name=>({name,inputSchema:{properties:{work_item_id:{type:'string'}}}}))};
   else {assert.equal(params.name,'list_my_work');result={structuredContent:{items:[]}}}
   return Response.json({id,result});
 });
 const f=await fixture(t,'isolated-test',5,true);
 await f.send('stale',{type:'wake'});
 await f.wait('stale','needs_review');
 assert.equal(f.store.get('paused'),'false');
 f.setBehavior('success');
 await f.send('next');await f.wait('next','delivered');
 assert.equal(f.store.get('paused'),'false');
});

test('a failed catalog cannot create or reload a session without task tools',async t=>{
  const f=await fixture(t,'success',5,true);
  const config={...loadAgyConfig(f.dir),assignedWork:true};
  for(const session of ['',CONVERSATION]){
    f.store.set('conversationId',session);
    const id=crypto.randomUUID();
    f.store.db.prepare('INSERT INTO agy_kinds VALUES (?,?)').run(id,'task');
    const remote={init:async()=>{throw new Error('catalog unavailable')}};
    await assert.rejects(runAgy(config,f.store,{id,received:Date.now()},f.spawn,remote),/catalog unavailable/);
    assert.deepEqual(f.calls.at(-1).messages.map(m=>m.method),['initialize']);
  }
});

test('the current first action precedes generic instructions and preserves deployment constraints',()=>{
  const rules='先调用 list_my_work({})。不要读取凭据。', server='convault_ab123';
  const key='wi_'+'c'.repeat(32);
  const offered=assignedPrompt(rules,server,key);
  const first=offered.split('\n')[0];
  assert.ok(first.includes(server));
  assert.ok(first.includes('claim_work_item({"work_item_id":"'+key+'"})'));
  assert.doesNotMatch(first,/list_my_work|assess_work_item/);
  assert.match(first,/claimed:false/);
  assert.ok(offered.includes(rules));
  const ordinary=assignedPrompt(rules,server);
  assert.match(ordinary.split('\n')[0],/第一步调用 list_my_work\(\{\}\).*已有 assessment/);
  assert.doesNotMatch(ordinary,/wi_|已完成本项/);
  assert.ok(ordinary.includes(rules));
  for (const prompt of [ordinary, offered]) assert.match(prompt, /report_work_progress.*具体动作.*阶段变化/);
});

test('a clean unclaimed recovery gets one same-session reminder only while still eligible',async t=>{
  for (const changed of [false,true]) {
    const f=await fixture(t,changed ? 'success' : 'recovery-level',5,true);
    const item={status:'pending',conversation_id:'conv_test',work_item_id:'wi_'+'a'.repeat(32),
      title:'private title',updated_at:'v1'};
    let reads=0;
    const remote={
      init:async()=>['list_my_work','assess_work_item','claim_work_item','report_work_progress',
        'submit_work_result','request_user_input'].map(name=>({name,inputSchema:{properties:
          name==='claim_work_item'?{expected_updated_at:{}}:{}}})),
      async call(name) {
        if (name==='list_my_work') {
          reads++;
          const items=changed && reads>1 ? [] : [item];
          return {items,count:items.length,steward:[],requests:[],requirement_briefs:[]};
        }
        assert.equal(name,'assess_work_item');
        return {work_item:item,fits:true,status:'pending',instructions:[{text:'private instruction'}]};
      }
    };
    const cfg={...loadAgyConfig(f.dir),assignedWork:true,isolatedTask:true,resumeTask:item,recoveryThoughtLevel:'low'};
    await assert.rejects(runAgy(cfg,f.store,{id:crypto.randomUUID(),kind:'task',received:Date.now()},
      f.spawn,remote),/Pending assignments/);
    const prompts=f.calls[0].messages.filter(x=>x.method==='session/prompt');
    const levels=f.calls[0].messages.filter(x=>x.method==='session/set_config_option');
    assert.deepEqual(levels.map(x=>x.params),changed ? [] :
      [{sessionId:CONVERSATION,configId:'thought_level',value:'low'}]);
    assert.equal(prompts.length,changed ? 1 : 2);
    assert.equal(f.calls.length,1);
    for (const p of prompts) {
      assert.equal(p.params.sessionId,CONVERSATION);
      assert.ok(p.params.prompt[0].text.includes('claim_work_item({})'));
      assert.match(p.params.prompt[0].text, /原生 MCP 工具发现功能.*convault_[a-f0-9]{16}/);
      assert.ok(!p.params.prompt[0].text.includes(item.work_item_id));
      assert.doesNotMatch(p.params.prompt[0].text,/private title|private instruction|cvt_/);
    }
  }
});

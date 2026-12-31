import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import * as legacy from './legacy.mjs';
import * as shared from './shared.mjs';
import { assignmentPrompt, startSessionBridge } from './session.mjs';

const firstThread = '00000000-0000-7000-8000-000000000001';
const secondThread = '00000000-0000-7000-8000-000000000002';
const sessionThread = '00000000-0000-7000-8000-000000000003';

function childProcess(onInput) {
  const child = new EventEmitter();
  child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough();
  let input = '';
  child.stdin.on('data', b => { input += b; });
  child.stdin.on('finish', () => queueMicrotask(() => {
    onInput(child, input);
    child.emit('close', 0);
  }));
  return child;
}

function headers(key, body, id, timestamp = String(Math.floor(Date.now() / 1000))) {
  const signature = crypto.createHmac('sha256', key).update(`${id}.${timestamp}.`).update(body).digest('base64');
  return { 'content-type': 'application/json', 'webhook-id': id,
           'webhook-timestamp': timestamp, 'webhook-signature': 'v1,' + signature };
}

test('concurrent legacy runs retain their own token, thread and workflow', async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'convault-merge-'));
  const captures = [];
  const stores = [];
  try {
    await Promise.all([[legacy, firstThread, 'token-one'], [shared, secondThread, 'token-two']].map(async ([module, thread, token], i) => {
      const dir = path.join(temp, String(i)); fs.mkdirSync(dir);
      const store = new module.Store(path.join(dir, 'state.sqlite')); stores.push(store); store.set('threadId', thread);
      const config = { workspace: dir, stateDir: dir, model: 'example-model', convaultUrl: 'https://convault.example.com/mcp',
                       convaultNetwork: true, codexExecutable: '/usr/bin/true', turnTimeoutSeconds: 10 };
      const spawn = (command, args, options) => {
        captures.push({ args, env: options.env, token, thread });
        return childProcess((child, input) => {
          assert.equal(input, module.WAKE_PROMPT);
          child.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: thread }) + '\n');
          child.stdout.write('{"type":"turn.completed"}\n');
        });
      };
      await module.runCodex(config, store, { id: 'test-' + i }, spawn,
                            { CONVAULT_TOKEN: token, CONVAULT_WEBHOOK_SECRET: 'never-forward-this' });
    }));
    assert.equal(captures.length, 2);
    for (const { args, env, token, thread } of captures) {
      assert.equal(env.CONVAULT_TOKEN, token);
      assert.equal(env.CONVAULT_WEBHOOK_SECRET, undefined);
      assert.equal(env.CODEX_THREAD_ID, undefined);
      assert.equal(env.CODEX_SESSION_ID, undefined);
      assert.ok(args.includes(thread));
      assert.ok(args.includes('mcp_servers.convault.http_headers={}'));
      assert.ok(args.includes('mcp_servers.convault.bearer_token_env_var="CONVAULT_TOKEN"'));
    }
    assert.notEqual(legacy.WAKE_PROMPT, shared.WAKE_PROMPT);
  } finally { stores.forEach(s => s.close()); fs.rmSync(temp, { recursive: true, force: true }); }
});

test('all three listeners enforce their own signature and keep separate queues', async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'convault-listeners-'));
  const stores = [], servers = [], endpoints = [];
  let session;
  try {
    for (const [i, module] of [legacy, shared].entries()) {
      const store = new module.Store(path.join(temp, `legacy-${i}.sqlite`)); stores.push(store);
      const key = crypto.randomBytes(32);
      const server = module.makeServer(store, key); servers.push(server);
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
      endpoints.push({ url: `http://127.0.0.1:${server.address().port}/webhooks/convault`, key, store });
    }
    const sessionDir = path.join(temp, 'session'); fs.mkdirSync(sessionDir); fs.mkdirSync(path.join(sessionDir, 'state'));
    const key = crypto.randomBytes(32);
    fs.writeFileSync(path.join(sessionDir, 'webhook-secret'), 'whsec_' + key.toString('base64'));
    fs.writeFileSync(path.join(sessionDir, 'bridge.json'), JSON.stringify({ port: 0, threadId: sessionThread, codexExecutable: '/usr/bin/true' }));
    const deliveries = [];
    const spawn = (command, args, options) => {
      assert.equal(command, '/usr/bin/setpriv');
      assert.equal(args[0], '--no-new-privs');
      deliveries.push(args);
      const child = new EventEmitter();
      child.stdout = new PassThrough(); child.stderr = new PassThrough();
      queueMicrotask(() => { child.stdout.write('Queued and resumed\n'); child.emit('close', 0); });
      return child;
    };
    session = await startSessionBridge(sessionDir, spawn);
    endpoints.push({ url: `http://127.0.0.1:${session.server.address().port}/webhooks/convault`, key, store: session.store });
    const probe = '{"type":"bridge.healthcheck"}';
    for (const [i, endpoint] of endpoints.entries()) {
      for (const [j, signer] of endpoints.entries()) {
        const response = await fetch(endpoint.url, { method: 'POST', headers: headers(signer.key, probe, `probe-${i}-${j}`), body: probe });
        assert.equal(response.status, i === j ? 200 : 401);
        await response.text();
      }
      const expired = await fetch(endpoint.url, { method: 'POST', body: probe,
        headers: headers(endpoint.key, probe, 'expired', String(Math.floor(Date.now() / 1000) - 600)) });
      assert.equal(expired.status, 401); await expired.text();
      assert.equal(endpoint.store.db.prepare('SELECT count(*) AS n FROM events').get().n, 0);
    }
    const body = '{"type":"test","text":"untrusted content must not reach the model"}';
    for (const endpoint of endpoints) {
      for (let attempt = 0; attempt < 2; attempt++) {
        const response = await fetch(endpoint.url, { method: 'POST', headers: headers(endpoint.key, body, 'same-id'), body });
        assert.equal(response.status, 202);
        const result = await response.json(); assert.equal(result.duplicate, attempt === 1);
      }
      const different = '{"type":"changed"}';
      const response = await fetch(endpoint.url, { method: 'POST', headers: headers(endpoint.key, different, 'same-id'), body: different });
      assert.equal(response.status, 409); await response.text();
      assert.equal(endpoint.store.db.prepare('SELECT count(*) AS n FROM events').get().n, 1);
    }
    for (let i = 0; i < 100 && session.store.db.prepare('SELECT state FROM events').get().state !== 'delivered'; i++) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(deliveries.length, 1);
    assert.ok(deliveries[0].includes(sessionThread));
    const prompt = deliveries[0][deliveries[0].indexOf('--message') + 1];
    assert.ok(prompt.includes('Codex webhook 唤醒测试 OK'));
    assert.ok(!prompt.includes('untrusted content'));
    assert.equal(session.store.db.prepare('SELECT state FROM events').get().state, 'delivered');
  } finally {
    await session?.stop();
    await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))));
    stores.forEach(store => store.close());
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

import { singleAssignment, sessionAssignment, noPendingWork } from './wake-list.mjs';
import { openWork } from './agy-work.mjs';
const empty={steward:[],requests:[],requirement_briefs:{draft_requests:[],confirm_requests:[]},count:0,items:[]};
const id='wi_'+'a'.repeat(32);
const task={work_item_id:id,title:'not included',status:'pending'};
const one={...empty,items:[task],count:1};
test('preflight carries only a validated personal or project id, and never claims',async()=>{
  assert.deepEqual(await singleAssignment('work_assigned',async()=>one),{work_item_id:id});
  const shared={...one,items:[{...task,space_id:23}],project_workspaces:[{...empty,space_id:23}]};
  assert.deepEqual(await singleAssignment('work_answered',async()=>shared),{work_item_id:id,space_id:23});
  assert.equal(await singleAssignment('work_answered',async()=>({...shared,project_workspaces:[]})),undefined);
});
test('session wake binds the validated offer version and conversation without forwarding arbitrary fields',async()=>{
  const conversation_id='conv_'+'b'.repeat(32);
  const args={work_item_id:id,context_mode:'focused',idempotency_key:'other-device',extra:'untrusted'};
  const item={...task,conversation_id,updated_at:'2026-12-24T01:02:03.456789Z',claim_work_item_args:args};
  for (const scope of [{},{space_id:23}]) {
    const updated_at=scope.space_id ? '2026-12-24T09:02:03.456789+08:00' : item.updated_at;
    const list={...one,items:[{...item,...scope,updated_at}],project_workspaces:[{...empty,space_id:23}]};
    const offer=await sessionAssignment('work_assigned',async()=>list);
    const prompt=assignmentPrompt('evt',offer);
    const target={work_item_id:id,...scope};
    assert.ok(prompt.includes(conversation_id));
    assert.doesNotMatch(prompt,/other-device|untrusted|not included/);
    assert.ok(prompt.includes('assess_work_item('+JSON.stringify(target)+')'));
    const idempotency_key=crypto.createHash('sha256').update(JSON.stringify(['evt',target,'claim'])).digest('hex');
    const claim={...target,idempotency_key,fenced:true,context_mode:'focused',expected_updated_at:updated_at};
    assert.ok(prompt.includes('claim_work_item('+JSON.stringify(claim)+')'));
  }
  for (const change of [{conversation_id:'bad'}, {updated_at:'bad'}, {updated_at:undefined},
      {claim_work_item_args:undefined}, {claim_work_item_args:{...args,work_item_id:'other'}},
      {claim_work_item_args:{...args,context_mode:'full'}}]) {
    assert.equal(await sessionAssignment('work_answered',async()=>({...one,items:[{...item,...change}]})),undefined);
  }
});
test('complex, unsuitable or stale assignments use normal handling',async()=>{
  for (const list of [empty,null,{...one,count:2,items:[task,task]},{...one,capacity:'busy'},
    {...one,waiting:[task]},{...one,steward:[{}]},{...one,project_workspaces:[{...empty,requests:[{}]}]},
    ...[{status:'in_progress'},{not_offered:'hold'},{waiting:{}},{current_run:{}},{handoff_request:{}},
      {work_item_id:id+'\ntext'},{space_id:-1}].map(extra=>({...one,items:[{...task,...extra}]}))]) {
    assert.equal(await singleAssignment('work_assigned',async()=>list),undefined);
  }
  assert.equal(await singleAssignment('work_assigned',async()=>{throw Error('timeout')}),undefined);
  let called=false;
  for (const kind of ['attention','test','manual','bridge.verification','steward_requested']) {
    assert.equal(await singleAssignment(kind,async()=>{called=true}),undefined);
  }
  assert.equal(called,false);
});
test('only a complete empty list can settle a queued task wake',async()=>{
  for (const list of [one,{},undefined,{...empty,waiting:[task]},{...empty,requirement_briefs:[{}]},
    {...empty,project_workspaces:[{...empty,requests:[{}]}]}]) assert.equal(noPendingWork(list),false);
  let reads=0;
  const remote={init:async()=>[],call:async(name,args)=>{
    assert.equal(name,'list_my_work');assert.deepEqual(args,{}); reads++;return empty;
  }};
  assert.equal(await openWork({},'event',null,()=>{},remote,null,true),null);
  await assert.rejects(openWork({},'event',null,()=>{},remote,null,false),/Required task tool/);
  assert.equal(reads,1);
});

test('project and personal briefs always keep full inbox handling',async()=>{
  for (const key of ['draft_requests','confirm_requests']) {
    const scope={...empty,requirement_briefs:{...empty.requirement_briefs,[key]:[{}]}};
    assert.equal(noPendingWork(scope),false);
    assert.equal(noPendingWork({...empty,project_workspaces:[scope]}),false);
    assert.equal(await singleAssignment('work_assigned',async()=>({...one,project_workspaces:[scope]})),undefined);
  }
});

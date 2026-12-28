import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { openWork } from './agy-work.mjs';
import { assignedPrompt } from './work-prompts.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VERIFY_PROMPT = '这是用户授权的 agy webhook ACP 唤醒联调。不要调用任何工具，不读写文件、不处理任务、不发送外部消息。只回复 AGY_WEBHOOK_WAKE_OK。';
const fail = (message, state = 'needs_review') => Object.assign(new Error(message), { state });

// A protocol client for the unmodified official harness. The harness retains
// model access, tools and the agent loop; this bridge never implements them.
export async function runAgyAcp(config, store, event, spawnFn = spawn, remote) {
  if (config.transport !== 'acp') throw fail('Only the official ACP transport is enabled');
  let sessionId = store.get('conversationId');
  if (sessionId && !UUID.test(sessionId)) throw fail('Invalid saved ACP session');
  const kind = config.isolatedTask ? 'task' : store.db.prepare('SELECT kind FROM agy_kinds WHERE id=?').get(event.id)?.kind;
  const verification = kind === 'test' || kind === 'bridge.verification';
  const yolo = (kind === 'wake' || kind === 'task') && config.assignedWork === true && config.dangerouslySkipPermissions === true;
  let mcpServers = verification ? [] : (config.mcpServers ?? []);
  let work;
  const secrets = [...new Set(mcpServers.flatMap(server => server.headers.flatMap(header => {
    const value = header.value;
    return /^Bearer /i.test(value) ? [value, value.slice(7)] : [value];
  })).filter(Boolean))].sort((a, b) => b.length - a.length);
  const redact = value => {
    for (const secret of secrets) value = value.split(secret).join('[REDACTED]');
    return value;
  };
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^(CODEX_|CONVAULT_|ANTIGRAVITY_)/.test(key)) delete env[key];
  const runId = crypto.createHash('sha256').update(event.id).digest('hex');
  const runs = path.join(config.dir, 'state', 'runs');
  fs.mkdirSync(runs, { recursive: true, mode: 0o700 });
  const logFd = fs.openSync(path.join(runs, `${runId}.jsonl`), 'a', 0o600);
  const errFd = fs.openSync(path.join(runs, `${runId}.stderr`), 'a', 0o600);
  let child, timer, killTimer, fatal, closed = false, timedOut = false;
  let buffer = '', answer = '', promptSent = false, approvalBlocked = false;
  let sequence = 0, logBytes = 0, stderr = '', stderrBytes = 0, stderrOverflow = false;
  const pending = new Map();
  let finishClose;
  const exited = new Promise(resolve => { finishClose = resolve; });
  const record = (direction, message) => {
    if (work && message.method === 'session/update') {
      const {sessionUpdate, name, status, toolCallId} = message.params?.update ?? {};
      message = {method:message.method, sessionUpdate, name, status, toolCallId};
    }
    if (work && message.method === 'session/request_permission') message = {method:message.method,id:message.id};
    const bytes = Buffer.from(redact(JSON.stringify({ direction, message })) + '\n').subarray(0, Math.max(0, 8 * 1024 * 1024 - logBytes));
    fs.writeSync(logFd, bytes); logBytes += bytes.length;
  };
  const rejectPending = error => {
    for (const call of pending.values()) call.reject(error);
    pending.clear();
  };
  const terminate = () => {
    const kill = signal => {
      if (closed) return;
      try { if (child?.pid && !config.managedTask) process.kill(-child.pid, signal); else child?.kill(signal); }
      catch { child?.kill(signal); }
    };
    kill('SIGTERM');
    killTimer ??= setTimeout(() => kill('SIGKILL'), 5000);
  };
  const abort = error => { fatal ??= error; rejectPending(fatal); terminate(); };
  const write = message => {
    if (fatal || closed) throw fatal ?? fail('ACP server is not running');
    record('out', message);
    child.stdin.write(JSON.stringify(message) + '\n');
  };
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const id = ++sequence;
    pending.set(id, { method, resolve, reject });
    try { write({ jsonrpc: '2.0', id, method, params }); }
    catch (error) { pending.delete(id); reject(error); }
  });
  const handle = item => {
    record('in', item);
    if (!item || item.jsonrpc !== '2.0') throw fail('Invalid ACP JSON-RPC message');
    if (item.method && Object.hasOwn(item, 'id')) {
      const permission = item.params;
      const tool = permission?.toolCall;
      const input = tool?.rawInput ?? tool?.args;
      const read = input && `${input.ServerName}/${input.ToolName}`;
      const allowedRead = item.method === 'session/request_permission' && promptSent && permission.sessionId === sessionId &&
        tool?.name === 'call_mcp_tool' && read === 'convault/list_my_work' && config.approvedMcpReads?.includes(read) &&
        mcpServers.some(server => server.name === input.ServerName) && input.Arguments && !Array.isArray(input.Arguments) &&
        typeof input.Arguments === 'object' && Object.keys(input.Arguments).length === 0;
      const assigned = work && item.method === 'session/request_permission' && promptSent &&
        permission?.sessionId === sessionId && (work.permits(tool) ||
          (yolo && !!tool?.name && tool.name !== 'call_mcp_tool'));
      const option = (assigned || allowedRead) && permission.options?.find(option => option.kind === 'allow_once');
      if (option) {
        write({ jsonrpc: '2.0', id: item.id, result: { outcome: { outcome: 'selected', optionId: option.optionId } } });
        return;
      }
      // During a scoped turn the agent may still report the limitation or ask
      // for input. confirm() requires every claim to have a server receipt.
      if (!work || item.method !== 'session/request_permission') approvalBlocked = true;
      if (item.method === 'session/request_permission') {
        write({ jsonrpc: '2.0', id: item.id, result: { outcome: { outcome: 'cancelled' } } });
      } else {
        write({ jsonrpc: '2.0', id: item.id, error: { code: -32601, message: 'Client capability is unavailable in unattended webhook mode' } });
      }
      return;
    }
    if (item.method === 'session/update') {
      if (sessionId && item.params?.sessionId !== sessionId) throw fail('Unexpected ACP session update');
      // session/load replays history. Collect only this prompt's response.
      const update = item.params?.update;
      if (promptSent && update?.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') {
        answer += update.content.text ?? '';
        if (Buffer.byteLength(answer) > 1024 * 1024) throw fail('ACP response is too large');
      }
      return;
    }
    if (item.method) return; // Other standard notifications need no response.
    const call = pending.get(item.id);
    if (!call) throw fail('Unmatched ACP response');
    pending.delete(item.id);
    if (item.error) {
      const auth = !promptSent && item.error.code === -32000 && /authentication required|not (?:signed|logged) in/i.test(item.error.message ?? '');
      call.reject(fail(auth ? 'Agy login required: run agy acp --login, then use agy-admin.mjs retry-auth' : `ACP ${call.method} failed; inspect local run log`, auth ? 'blocked_auth' : 'needs_review'));
    } else if (!Object.hasOwn(item, 'result')) call.reject(fail('ACP response has no result'));
    else call.resolve(item.result);
  };
  try {
    if (!verification && config.assignedWork) {
      const options=config.isolatedTask ? {...config,onStopped:(reason,network)=>{
        record('work',{status:'workflow_stopped',reason});
        abort(Object.assign(fail(reason),{network}));
      }} : config;
      work = await openWork(options,event.id,sessionId,entry=>{
        record('work',entry);
        store.set('lastWork',JSON.stringify(entry));
      },remote,store,kind==='task' && Date.now()-event.received>5000,kind==='task',true);
      // A single agent turn can finish multiple tasks before older wakes drain.
      if (!work) return;
      mcpServers=[work.server];
      secrets.push(work.server.headers[0].value.slice(7));
    }
    const args = ['acp'];
    if (yolo) args.push('--dangerously-skip-permissions');
    child = spawnFn(config.agyExecutable, args, {
      cwd: config.workspace, env, shell: false, detached: !config.managedTask, stdio: ['pipe', 'pipe', 'pipe']
    });
    work?.clientStarted(child);
    child.once('error', () => abort(fail('Could not start the official ACP server')));
    child.once('close', (code, signal) => {
      closed = true;
      rejectPending(fatal ?? fail('ACP server exited before confirming the request'));
      finishClose({ code, signal });
    });
    child.stdin.on('error', () => abort(fail('ACP input pipe failed')));
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      if (fatal) return;
      buffer += chunk;
      try {
        let index;
        while ((index = buffer.indexOf('\n')) >= 0) {
          if (index > 1024 * 1024) throw fail('ACP message is too large');
          const line = buffer.slice(0, index); buffer = buffer.slice(index + 1);
          if (line.trim()) handle(JSON.parse(line));
        }
        if (buffer.length > 1024 * 1024) throw fail('ACP message is too large');
      } catch (error) { abort(error.state ? error : fail('Invalid ACP output; inspect local run log')); }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => {
      stderrBytes += Buffer.byteLength(chunk);
      if (stderrBytes > 1024 * 1024) { stderrOverflow = true; stderr = ''; }
      else if (!stderrOverflow) stderr += chunk;
    });
    timer = setTimeout(() => { timedOut = true; abort(fail('ACP turn timed out; inspect effects before retrying')); }, config.turnTimeoutSeconds * 1000);
    const init = await rpc('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'agy-webhook', version: '2.0.0' }
    });
    if (init?.protocolVersion !== 1) throw fail('Unsupported ACP protocol version');
    if (mcpServers.length && init.agentCapabilities?.mcpCapabilities?.http !== true) throw fail('Official ACP server does not support HTTP MCP');
    // Older ACP clients give up on tool registration during session/new or
    // session/load if the upstream catalog is still loading. Process startup
    // and the ACP handshake still overlap discovery.
    if (work) await work.catalogReady;
    const params = { cwd: config.workspace, mcpServers };
    let thoughtLevel;
    if (sessionId) {
      if (init.agentCapabilities?.loadSession !== true) throw fail('ACP server cannot load the saved session');
      const loaded = await rpc('session/load', { ...params, sessionId });
      if (loaded?.sessionId && loaded.sessionId !== sessionId) throw fail('ACP loaded an unexpected session');
    } else {
      const session = await rpc('session/new', params);
      if (!UUID.test(session?.sessionId ?? '')) throw fail('Invalid new ACP session ID');
      sessionId = session.sessionId;
      thoughtLevel=session.configOptions?.find(o=>o.id==='thought_level' && o.type==='select');
      store.set('conversationId', sessionId);
    }
    await rpc('session/set_mode', { sessionId, modeId: config.mode });
    const offer=await work?.preparePrompt(sessionId);
    if (offer?.resume) {
      record('work',{status:'resume_offered',work_item_id:offer.resume});
      const value=config.recoveryThoughtLevel;
      if (value && thoughtLevel?.currentValue!==value && thoughtLevel?.options?.some(o=>o.value===value)) {
        await rpc('session/set_config_option',{sessionId,configId:'thought_level',value});
        record('work',{status:'recovery_thought_level',value});
      }
    }
    const prompt=work ? assignedPrompt(config.wakePrompt,work.server.name,offer) : config.wakePrompt;
    promptSent = true;
    // ACP advertises HTTP support before the client has discovered session tools.
    // Keep verification turns tool-free and never retry a business action here.
    const server = work?.server.name ?? mcpServers.find(s => s.name === 'convault')?.name;
    const discovery = server
      ? '\n若工具未显示，用客户端原生 MCP 工具发现功能查找本轮服务 '+server+
        '，可查阅该连接内置的工具说明。刷新工具列表一次后仍未找到时，说明缺少的工具并停止。不要切换连接或重发业务操作。'
      : '';
    const sendPrompt=text=>rpc('session/prompt',{sessionId,prompt:[{type:'text',text:text+discovery}]});
    let result = await sendPrompt(verification ? VERIFY_PROMPT : prompt);
    if (config.isolatedTask && config.resumeTask && result?.stopReason==='end_turn' && !approvalBlocked) {
      const retry=await work.retryUnclaimed();
      if (retry) {
        record('work',{status:'resume_unclaimed',work_item_id:retry.resume});
        result=await sendPrompt('刚才尚未收到签收回执，请检查工具名和参数。'+
          assignedPrompt(config.wakePrompt,work.server.name,retry));
      }
    }
    if (approvalBlocked) throw fail('ACP requested user approval or an unavailable client capability; inspect before retrying');
    if (result?.stopReason !== 'end_turn') throw fail('ACP did not confirm end_turn; inspect local run log');
    try { await work?.confirm(); }
    catch (error) {
      // A completed transport with an unsettled assignment needs review,
      // not a replay or a global pause. Keep transport and auth failures fatal.
      const err=fail(['Convault assignment list was not checked','Pending assignments were not processed'].includes(error.message) ? error.message : 'Task receipt missing; review the assigned run');
      if (work?.isTaskError()) {
        err.isolatedTask=true;
        if (/^(Convault [a-z_]+ was not confirmed|Claimed work has no confirmed)/.test(error.message))
          err.message=error.message;
      }
      throw err;
    }
    if (verification && answer.trim() !== 'AGY_WEBHOOK_WAKE_OK') throw fail('ACP verification response did not match');
    child.stdin.end();
    const exit = await exited;
    if (timedOut || fatal) throw fatal ?? fail('ACP turn timed out');
    if (buffer.trim()) throw fail('Incomplete final ACP output');
    if (exit.code !== 0) throw fail('ACP server did not exit cleanly; inspect local run log');
    store.set('lastSuccessfulTransport', 'acp');
    store.set('lastStopReason', 'end_turn');
  } finally {
    clearTimeout(timer);
    if (child && !closed) { terminate(); await exited; }
    clearTimeout(killTimer);
    await work?.close();
    // Buffer stderr until exit so credentials split across chunks are redacted.
    fs.writeSync(errFd, stderrOverflow ? 'ACP stderr exceeded limit; raw output omitted\n' : redact(stderr));
    fs.closeSync(logFd); fs.closeSync(errFd);
  }
}

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { openWork } from './agy-work.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VERIFY_PROMPT = '这是用户授权的 agy webhook ACP 唤醒联调。不要调用任何工具，不读写文件、不处理任务、不发送外部消息。只回复 AGY_WEBHOOK_WAKE_OK。';
const fail = (message, state = 'needs_review') => Object.assign(new Error(message), { state });

// A protocol client for the unmodified official harness. The harness retains
// model access, tools and the agent loop; this bridge never implements them.
export async function runAgyAcp(config, store, event, spawnFn = spawn, remote) {
  if (config.transport !== 'acp') throw fail('Only the official ACP transport is enabled');
  let sessionId = store.get('conversationId');
  if (sessionId && !UUID.test(sessionId)) throw fail('Invalid saved ACP session');
  const kind = store.db.prepare('SELECT kind FROM agy_kinds WHERE id=?').get(event.id)?.kind;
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
      try { if (child?.pid) process.kill(-child.pid, signal); else child?.kill(signal); }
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
      work = await openWork(config,event.id,sessionId,entry=>{
        record('work',entry);
        store.set('lastWork',JSON.stringify(entry));
      },remote,store,kind==='task' && Date.now()-event.received>5000,kind==='task');
      // A single agent turn can finish multiple tasks before older wakes drain.
      if (!work) return;
      mcpServers=[work.server];
      secrets.push(work.server.headers[0].value.slice(7));
    }
    const args = ['acp'];
    if (yolo) args.push('--dangerously-skip-permissions');
    child = spawnFn(config.agyExecutable, args, {
      cwd: config.workspace, env, shell: false, detached: true, stdio: ['pipe', 'pipe', 'pipe']
    });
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
    const params = { cwd: config.workspace, mcpServers };
    if (sessionId) {
      if (init.agentCapabilities?.loadSession !== true) throw fail('ACP server cannot load the saved session');
      const loaded = await rpc('session/load', { ...params, sessionId });
      if (loaded?.sessionId && loaded.sessionId !== sessionId) throw fail('ACP loaded an unexpected session');
    } else {
      const session = await rpc('session/new', params);
      if (!UUID.test(session?.sessionId ?? '')) throw fail('Invalid new ACP session ID');
      sessionId = session.sessionId;
      store.set('conversationId', sessionId);
    }
    await rpc('session/set_mode', { sessionId, modeId: config.mode });
    const prompt=work ? config.wakePrompt + '\n本轮任务工具说明（优先于通用步骤）：list_my_work 若已返回 assessment，直接依据它判断是否领取，无需再评估同一项。仅处理 claimable。领取后若 context.collaboration.planning 为 true，请先报告进展，再用 submit_collaboration_plan 按 candidates 各分一项互补任务，不能用 submit_work_result 代替分工。提交成功即结束规划轮。返回 next_assignment 时已查询并评估本人分支，自主判断，适合就直接 claim_work_item，否则按规则处理；没有该字段再查 list_my_work。依赖未齐不要等待，等系统再次唤醒。普通执行与最终汇总仍用 submit_work_result。交修订件时 upload_ids 用本轮 upload_id，revisions 中 revises_attachment_id 用 context.latest_result.files 的原附件 ID，另交独立文件可省略 revisions。收到 saved:false 必须根据提示修正。汇总验算不合格时，仅在用户明确授权的分支和次数内调用 return_branch_for_revision，传 run_id、branch_work_item_id、text。成功自动释放汇总，立即结束，切勿等待或再提交。新版交付后会重新唤醒，必须下载最新原件验算并完成汇总。汇总优先直接复制领取返回的 branch_files[].attachment_id 调用 get_attachment，禁止混用旧轮或消息ID。downloaded:false 时按提示更正重试。不能退回或无法交付时务必 request_user_input 说明原因。' : config.wakePrompt;
    promptSent = true;
    const result = await rpc('session/prompt', {
      sessionId, prompt: [{ type: 'text', text: verification ? VERIFY_PROMPT : prompt }]
    });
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

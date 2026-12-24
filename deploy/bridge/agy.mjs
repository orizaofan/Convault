import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { Store, decodeSecret, verifyWebhook } from './legacy.mjs';

import { assignedEndpoint } from './agy-work.mjs';
import { runAgyAcp } from './agy-acp.mjs';

export { runAgyAcp as runAgy };

export function loadAgyConfig(dir) {
  const config = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
  for (const key of ['workspace', 'agyExecutable', 'wakePromptFile']) {
    if (typeof config[key] !== 'string' || !path.isAbsolute(config[key])) throw new Error(`Invalid agy ${key}`);
  }
  if (!Number.isInteger(config.port) || config.port < 0 || config.port > 65535) throw new Error('Invalid agy port');
  if (!Number.isInteger(config.turnTimeoutSeconds) || config.turnTimeoutSeconds < 1 || config.turnTimeoutSeconds > 86400) throw new Error('Invalid agy timeout');
  if (!['plan', 'accept-edits', 'auto'].includes(config.mode)) throw new Error('Invalid agy mode');
  if (config.transport !== 'acp') throw new Error('Only ACP transport is supported');
  if (config.dangerouslySkipPermissions !== undefined &&
      (typeof config.dangerouslySkipPermissions !== 'boolean' ||
       (config.dangerouslySkipPermissions && config.assignedWork !== true)))
    throw new Error('YOLO requires assigned work and an explicit boolean setting');
  if (config.approvedMcpReads && (!Array.isArray(config.approvedMcpReads) || config.approvedMcpReads.some(name => name !== 'convault/list_my_work'))) throw new Error('Unsupported MCP read permission');
  fs.accessSync(config.agyExecutable, fs.constants.X_OK);
  if (!fs.statSync(config.workspace).isDirectory()) throw new Error('Invalid agy workspace');
  const prompt = fs.readFileSync(config.wakePromptFile, 'utf8').trim();
  if (!prompt || Buffer.byteLength(prompt) > 32768) throw new Error('Invalid agy wake prompt');
  let mcpServers = [];
  if (config.mcpServersFile) {
    if (!path.isAbsolute(config.mcpServersFile) || (fs.statSync(config.mcpServersFile).mode & 0o077)) throw new Error('MCP credentials must use a private absolute file');
    mcpServers = JSON.parse(fs.readFileSync(config.mcpServersFile, 'utf8'));
    if (!Array.isArray(mcpServers)) throw new Error('Invalid session MCP configuration');
    const names = new Set();
    for (const server of mcpServers) {
      const url = new URL(server.url);
      if (server.type !== 'http' || !/^[a-zA-Z0-9_-]+$/.test(server.name ?? '') || names.has(server.name) ||
          url.protocol !== 'https:' || url.username || url.password || !Array.isArray(server.headers) ||
          server.headers.some(h => typeof h.name !== 'string' || typeof h.value !== 'string' || /[\r\n]/.test(h.name + h.value))) throw new Error('Invalid HTTPS MCP configuration');
      names.add(server.name);
    }
  }
  if (config.assignedWork && (config.assignedWork !== true || mcpServers.length !== 1 ||
      mcpServers[0].name !== 'convault' || mcpServers[0].url !== assignedEndpoint()))
    throw new Error('Assigned work requires the dedicated Convault connection');
  return { ...config, dir, wakePrompt: prompt, mcpServers };
}

export async function startAgyBridge(dir, spawnFn = spawn) {
  const config = loadAgyConfig(dir);
  const key = decodeSecret(fs.readFileSync(path.join(dir, 'webhook-secret'), 'utf8').trim());
  const store = new Store(path.join(dir, 'state', 'bridge.sqlite'));
  store.db.exec('CREATE TABLE IF NOT EXISTS agy_kinds (id TEXT PRIMARY KEY, kind TEXT NOT NULL)');
  if (store.get('agyInitialized') !== 'true') {
    store.set('paused', 'false'); store.set('agyInitialized', 'true');
  }
  store.recover();
  let busy = false, stopping = false;
  async function drain() {
    if (busy || stopping) return;
    busy = true;
    try {
      let event;
      while (!stopping && (event = store.next())) {
        try { await runAgyAcp(config, store, event, spawnFn); store.finish(event.id, 'delivered'); }
        catch (error) {
          store.finish(event.id, error.state ?? 'needs_review', error.state ? error.message : 'Agy delivery failed; inspect local run log');
          if (error.isolatedTask===true && error.state==='needs_review') continue;
          store.set('paused', 'true');
          break;
        }
      }
    } finally { busy = false; }
  }
  const server = http.createServer(async (req, res) => {
    const reply = (status, value) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(value));
    };
    if (req.method === 'GET' && req.url === '/healthz/agy') return reply(200, { ok: true, paused: store.get('paused') !== 'false' });
    if (req.method !== 'POST' || req.url !== '/webhooks/agy') return reply(404, { error: 'Not found' });
    try {
      if (!(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json') ||
          (req.headers['content-encoding'] && req.headers['content-encoding'] !== 'identity')) throw { status: 415 };
      const chunks = []; let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 65536) throw { status: 413 };
        chunks.push(chunk);
      }
      const body = Buffer.concat(chunks);
      const id = verifyWebhook(req.headers, body, key);
      let payload;
      try { payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body)); } catch { throw { status: 400 }; }
      if (!payload || Array.isArray(payload) || typeof payload !== 'object') throw { status: 400 };
      if (payload.type === 'bridge.healthcheck') return reply(200, { ok: true });
      const rawKind = payload.type ?? payload.event ?? 'wake';
      const taskOnly = ['work_assigned','work_answered'].includes(rawKind) &&
        !payload.events && !payload.coalesced_count;
      const kind = rawKind === 'test' || rawKind === 'bridge.verification' ? rawKind : taskOnly ? 'task' : 'wake';
      const digest = crypto.createHash('sha256').update(body).digest('hex');
      let queued;
      store.db.exec('BEGIN IMMEDIATE');
      try {
        queued = store.enqueue(id, digest);
        store.db.prepare('INSERT OR IGNORE INTO agy_kinds VALUES (?,?)').run(id, kind);
        store.db.exec('COMMIT');
      } catch (error) { store.db.exec('ROLLBACK'); throw error; }
      reply(202, { accepted: true, duplicate: queued.duplicate, state: queued.state, paused: store.get('paused') !== 'false' });
      setImmediate(drain);
    } catch (error) { reply(error.status ?? 503, { error: 'Webhook rejected' }); }
  });
  server.requestTimeout = 15000; server.headersTimeout = 10000; server.maxConnections = 32;
  try {
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(config.port, '127.0.0.1', resolve); });
  } catch (error) { store.close(); throw error; }
  const tick = setInterval(drain, 1000);
  let stopped;
  return {
    server, store,
    stop() {
      return stopped ??= (async () => {
        stopping = true; clearInterval(tick);
        await new Promise(resolve => server.close(resolve));
        while (busy) await new Promise(resolve => setTimeout(resolve, 50));
        store.close();
      })();
    }
  };
}

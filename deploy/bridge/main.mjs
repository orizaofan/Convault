import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startSessionBridge } from './session.mjs';
import { startAgyBridge, loadAgyConfig } from './agy.mjs';

const dir = path.dirname(fileURLToPath(import.meta.url));

export function readCredentials(filename) {
  const values = {};
  for (const line of fs.readFileSync(filename, 'utf8').split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const match = /^(?:export\s+)?([A-Z_]+)=(.*)$/.exec(line.trim());
    if (!match) throw new Error('Invalid credential file format');
    let value = match[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    if (!/^[A-Za-z0-9_+/=-]+$/.test(value)) throw new Error('Invalid credential encoding');
    if (['CONVAULT_TOKEN', 'CONVAULT_WEBHOOK_SECRET'].includes(match[1])) values[match[1]] = value;
  }
  if (!values.CONVAULT_TOKEN || !values.CONVAULT_WEBHOOK_SECRET) throw new Error('Missing bridge credentials');
  return Object.freeze(values);
}

function acquireLock(stateDir) {
  const filename = path.join(stateDir, 'server.lock');
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(filename, 'wx', 0o600);
      fs.writeSync(fd, JSON.stringify({ pid: process.pid }));
      fs.closeSync(fd);
      return () => fs.unlinkSync(filename);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const { pid } = JSON.parse(fs.readFileSync(filename, 'utf8'));
      if (!Number.isInteger(pid) || pid < 1) throw new Error('Invalid bridge lock');
      try { process.kill(pid, 0); }
      catch (check) {
        if (check.code !== 'ESRCH') throw check;
        fs.unlinkSync(filename);
        continue;
      }
      throw new Error('Bridge already running');
    }
  }
  throw new Error('Cannot acquire bridge lock');
}

async function startLegacy(entry) {
  const unlock = acquireLock(entry.config.stateDir);
  let store, worker, server, tick;
  try {
    const module = entry.module;
    store = new module.Store(path.join(entry.config.stateDir, 'bridge.sqlite'));
    store.recover();
    worker = module.makeWorker(store, event => module.runCodex(entry.config, store, event, undefined, entry.credentials));
    server = module.makeServer(store, entry.key, () => worker.kick());
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(entry.config.port, '127.0.0.1', resolve);
    });
    tick = setInterval(() => worker.kick(), 1000);
    return {
      async stop() {
        clearInterval(tick);
        const closed = new Promise(resolve => server.close(resolve));
        await worker.stop();
        await closed;
        store.close();
        unlock();
      }
    };
  } catch (error) {
    clearInterval(tick);
    server?.close();
    await worker?.stop();
    store?.close();
    unlock();
    throw error;
  }
}

async function main() {
  const tasks = process.argv.indexOf('--tasks');
  if (tasks >= 0) {
    const { startTaskRunner } = await import('./task-runner.mjs');
    const stateDir = fs.realpathSync(process.argv[tasks+1]);
    const check = process.argv.includes('--check');
    const unlock = check ? () => {} : acquireLock(stateDir);
    try {
      const runner = await startTaskRunner(stateDir, check);
      if (!runner) return;
      let stopping = false;
      const stop = async () => {
        if (stopping) return;
        stopping = true;
        try { await runner.stop(); } finally { unlock(); }
      };
      process.on('SIGTERM', stop);
      process.on('SIGINT', stop);
    } catch (error) { unlock(); throw error; }
    return;
  }
  const config = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
  const entries = [];
  for (const item of config.legacy) {
    const module = await import(new URL(item.module, import.meta.url));
    const credentials = readCredentials(item.secrets);
    entries.push({ name: item.name, module, credentials, config: module.loadConfig(item.config),
                   key: module.decodeSecret(credentials.CONVAULT_WEBHOOK_SECRET) });
  }
  if (process.argv.includes('--check')) {
    const agy = config.agyDir ? loadAgyConfig(config.agyDir) : null;
    console.log(JSON.stringify({ valid: true, legacyPorts: entries.map(e => e.config.port), sessionDir: config.sessionDir, agyPort: agy?.port ?? null }));
    return;
  }
  const instances = [];
  let closing = false;
  async function shutdown() {
    if (closing) return;
    closing = true;
    await Promise.all(instances.map(instance => instance.stop()));
  }
  try {
    for (const entry of entries) instances.push(await startLegacy(entry));
    const unlockSession = acquireLock(path.join(config.sessionDir, 'state'));
    try {
      const session = await startSessionBridge(config.sessionDir);
      instances.push({ async stop() { try { await session.stop(); } finally { unlockSession(); } } });
    } catch (error) { unlockSession(); throw error; }
    if (config.agyDir) {
      const unlockAgy = acquireLock(path.join(config.agyDir, 'state'));
      try {
        const agy = await startAgyBridge(config.agyDir);
        instances.push({ async stop() { try { await agy.stop(); } finally { unlockAgy(); } } });
      } catch (error) { unlockAgy(); throw error; }
    }
    process.on('SIGTERM', () => shutdown().catch(() => { process.exitCode = 1; }));
    process.on('SIGINT', () => shutdown().catch(() => { process.exitCode = 1; }));
    console.log(JSON.stringify({ ready: true, bridges: instances.length }));
  } catch (error) { await shutdown(); throw error; }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(() => { console.error('Merged bridge could not start; inspect configuration and listener availability'); process.exitCode = 1; });
}

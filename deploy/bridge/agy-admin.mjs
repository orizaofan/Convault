import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from './legacy.mjs';

const base = path.dirname(fileURLToPath(import.meta.url));
const config = JSON.parse(fs.readFileSync(path.join(base, 'config.json'), 'utf8'));
if (!config.agyDir) throw new Error('Agy bridge is not configured');
const store = new Store(path.join(config.agyDir, 'state', 'bridge.sqlite'));
try {
  const command = process.argv[2] ?? 'status';
  if (command === 'retry-auth') {
    store.db.exec('BEGIN IMMEDIATE');
    try {
      const uncertain = store.db.prepare("SELECT count(*) AS n FROM events WHERE state IN ('running','needs_review')").get().n;
      if (uncertain) throw new Error('Uncertain deliveries require inspection before resuming');
      const count = store.db.prepare("UPDATE events SET state='queued',error=NULL,updated=? WHERE state='blocked_auth'").run(Date.now()).changes;
      store.set('paused', 'false');
      store.db.exec('COMMIT');
      console.log(JSON.stringify({ retried: count }));
    } catch (error) { store.db.exec('ROLLBACK'); throw error; }
  } else if (command !== 'status') throw new Error('Usage: agy-admin.mjs [status|retry-auth]');
  const agyConfig = JSON.parse(fs.readFileSync(path.join(config.agyDir, 'config.json'), 'utf8'));
  console.log(JSON.stringify({ ...store.status(), conversationId: store.get('conversationId') ?? null,
    assignedWork: agyConfig.assignedWork === true, dangerouslySkipPermissions: agyConfig.dangerouslySkipPermissions === true,
    lastWork: JSON.parse(store.get('lastWork') ?? 'null'),
    transport: agyConfig.transport, lastSuccessfulTransport: store.get('lastSuccessfulTransport') ?? null,
    lastStopReason: store.get('lastStopReason') ?? null }, null, 2));
} finally { store.close(); }

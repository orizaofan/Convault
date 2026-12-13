import { Sha256 } from "./sha256";
import type { HashWorkerRequest, HashWorkerResponse } from "./sha256";

interface WorkerScope {
  onmessage: ((e: MessageEvent<HashWorkerRequest>) => void) | null;
  postMessage(message: HashWorkerResponse): void;
}

const ctx = self as unknown as WorkerScope;
const SLICE_BYTES = 1024 * 1024;

let file: Blob; // init is posted before advance/finish on this worker's ordered message channel
const sha = new Sha256();
let hashed = 0;
let limit = 0;
let finishing = false;
let running = false;
let done = false;

async function pump(): Promise<void> {
  if (running || done) return;
  running = true;
  try {
    while (hashed < limit) {
      const next = Math.min(limit, hashed + SLICE_BYTES);
      const buf = new Uint8Array(await file.slice(hashed, next).arrayBuffer());
      sha.update(buf);
      hashed += buf.length;
    }
    if (finishing && hashed === file.size) {
      done = true;
      ctx.postMessage({ ok: true, sha256: sha.hex() });
    }
  } catch (err) {
    done = true;
    ctx.postMessage({ ok: false, error: err instanceof Error ? err.message : String(err) });
  } finally {
    running = false;
  }
}

ctx.onmessage = (e: MessageEvent<HashWorkerRequest>) => {
  const msg = e.data;
  if (done) return;
  if (msg.type === "init") {
    file = msg.file;
    return;
  } else if (msg.type === "advance") {
    limit = Math.max(limit, msg.end);
  } else if (msg.type === "finish") {
    finishing = true;
    limit = file.size;
  }
  void pump();
};

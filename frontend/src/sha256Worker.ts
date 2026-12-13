import { Sha256 } from "./sha256";
import type { HashWorkerRequest, HashWorkerResponse } from "./sha256";

export interface FileHasher {
  advance: (end: number) => void;
  finish: () => Promise<string>;
  close: (reason?: Error) => void;
}

/** Without a worker (blocked or unsupported): the same hash on the main thread, slice by slice, in finish(). */
function mainThreadHasher(file: Blob): FileHasher {
  let closed: Error | null = null;
  return {
    advance: () => {},
    finish: async () => {
      const sha = new Sha256();
      for (let at = 0; at < file.size; at += 1024 * 1024) {
        if (closed) throw closed;
        sha.update(new Uint8Array(await file.slice(at, Math.min(file.size, at + 1024 * 1024)).arrayBuffer()));
      }
      if (closed) throw closed;
      return sha.hex();
    },
    close: (reason?: Error) => {
      closed ??= reason ?? new Error("Upload stopped");
    },
  };
}

export function createFileHasher(file: Blob): FileHasher {
  let worker: Worker;
  try {
    worker = new Worker(new URL("./sha256.worker.ts", import.meta.url), { type: "module" });
  } catch {
    return mainThreadHasher(file);
  }
  let settled: { ok: true; sha256: string } | { ok: false; error: Error } | null = null;
  let waiter: { resolve: (sha256: string) => void; reject: (err: Error) => void } | null = null;
  let lastEnd = 0;
  // A worker that fails to load or breaks later (no module workers, a read error in the worker) hands the
  // whole job to the main thread instead of failing the upload. A read error there fails as before.
  let fallback: FileHasher | null = null;

  const post = (msg: HashWorkerRequest) => worker.postMessage(msg);

  const cleanup = () => {
    worker.onmessage = null;
    worker.onerror = null;
    worker.onmessageerror = null;
    worker.terminate();
  };

  /** Stopped by the upload (paused, cancelled, finished): settles for good and stops a fallback too. */
  const fail = (error: Error) => {
    if (settled) return;
    settled = { ok: false, error };
    if (fallback) fallback.close(error);
    else cleanup();
    const w = waiter;
    waiter = null;
    w?.reject(error);
  };

  const broken = () => {
    if (settled || fallback) return;
    cleanup();
    fallback = mainThreadHasher(file);
    const w = waiter;
    waiter = null;
    if (w) fallback.finish().then(w.resolve, w.reject);
  };

  worker.onmessage = (e: MessageEvent<HashWorkerResponse>) => {
    if (settled || fallback) return;
    const res = e.data;
    if (!res.ok) {
      broken();
      return;
    }
    settled = { ok: true, sha256: res.sha256 };
    cleanup();
    const w = waiter;
    waiter = null;
    w?.resolve(res.sha256);
  };

  worker.onerror = (e: ErrorEvent) => {
    e.preventDefault();
    broken();
  };

  worker.onmessageerror = () => broken();

  post({ type: "init", file });

  return {
    advance: (end: number) => {
      if (settled || fallback || end <= lastEnd) return;
      lastEnd = end;
      post({ type: "advance", end: lastEnd });
    },
    finish: () => {
      if (settled) {
        return settled.ok ? Promise.resolve(settled.sha256) : Promise.reject(settled.error);
      }
      if (fallback) return fallback.finish();
      return new Promise<string>((resolve, reject) => {
        waiter = { resolve, reject };
        post({ type: "finish" });
      });
    },
    close: (reason?: Error) => {
      fail(reason ?? new Error("Upload stopped"));
    },
  };
}

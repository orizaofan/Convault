// Hash correctness, responsiveness and worker lifetime through the frontend's real module.
// Run against the Vite dev server: BASE_URL=... [BROWSER=webkit] node hash-worker-e2e.mjs
import { chromium, webkit } from "playwright";
import assert from "node:assert/strict";
import crypto from "node:crypto";

const browser = await (process.env.BROWSER === "webkit" ? webkit : chromium).launch();
try {
  const page = await browser.newPage();
  await page.addInitScript(() => {
    const NativeWorker = window.Worker;
    window.liveHashWorkers = 0;
    window.Worker = class extends NativeWorker {
      alive = true;
      constructor(...args) { super(...args); window.liveHashWorkers++; }
      terminate() { if (this.alive) { window.liveHashWorkers--; this.alive = false; } super.terminate(); }
    };
  });
  await page.goto(process.env.BASE_URL ?? "http://127.0.0.1:5179");
  for (const size of [0, 1, 55, 56, 64, 65, 1024 * 1024 + 17, 8 * 1024 * 1024 + 1]) {
    const expected = crypto.createHash("sha256").update(Buffer.alloc(size, 7)).digest("hex");
    const actual = await page.evaluate(async size => {
      const { createFileHasher } = await import("/src/sha256Worker.ts");
      const h = createFileHasher(new Blob([new Uint8Array(size).fill(7)]));
      h.advance(Math.floor(size / 2)); // the already uploaded prefix on a resumed upload
      h.advance(size); // the next confirmed prefix can arrive while hashing is still running
      const sha = await h.finish(); h.close();
      return { sha, live: window.liveHashWorkers };
    }, size);
    assert.equal(actual.sha, expected, `digest for ${size} bytes`);
    assert.equal(actual.live, 0, "completed worker terminated");
    console.log(`PASS: ${size} bytes, digest matches Node SHA-256; worker released`);
  }
  const cancellation = await page.evaluate(async () => {
    const { createFileHasher } = await import("/src/sha256Worker.ts");
    const h = createFileHasher(new Blob([new Uint8Array(32 * 1024 * 1024)]));
    h.advance(32 * 1024 * 1024);
    const done = h.finish();
    h.close(new Error("test pause"));
    try { await done; return { rejected: false }; }
    catch (e) { return { rejected: e.message === "test pause", live: window.liveHashWorkers }; }
  });
  assert(cancellation.rejected && cancellation.live === 0);
  console.log("PASS: pausing rejects the pending hash and terminates its worker");

  // Hold the real upload client's session-creation response while the user stops the upload.
  // Only these session requests are mocked; no server records are created.
  for (const action of ["abort", "cancel"]) {
    const stopped = await page.evaluate(async action => {
      const { uploadFile } = await import("/src/api.ts");
      const { setStorageUserId, scopedPrefix } = await import("/src/storageScope.ts");
      setStorageUserId(719);
      const prefix = scopedPrefix("convault.upload.");
      const originalFetch = window.fetch;
      const deleted = [];
      const cid = `hash-stop-${action}`;
      let release;
      const response = new Promise(resolve => { release = resolve; });
      window.fetch = (url, init) => {
        if (url === `/api/conversations/${cid}/upload-sessions`) return response;
        if (url === `/api/upload-sessions/${cid}` && init.method === "DELETE") {
          deleted.push(cid);
          return Promise.resolve(new Response("{}"));
        }
        return originalFetch(url, init);
      };
      const keys = () => Object.keys(localStorage).filter(k => k.startsWith(`${prefix}${cid}:`));
      try {
        const handle = uploadFile(cid, new File(["x"], "stop.txt"), () => {});
        handle[action]();
        release(new Response(JSON.stringify({ upload_id: cid, status: "pending", received_bytes: 0 })));
        let status;
        try { await handle.promise; } catch (e) { status = e.status; }
        return { status, saved: keys().map(k => localStorage.getItem(k)), deleted, live: window.liveHashWorkers };
      } finally {
        window.fetch = originalFetch;
        keys().forEach(k => localStorage.removeItem(k));
      }
    }, action);
    assert.equal(stopped.status, -1);
    assert.equal(stopped.live, 0);
    assert.deepEqual(stopped.saved, action === "abort" ? [`hash-stop-${action}`] : []);
    assert.deepEqual(stopped.deleted, action === "cancel" ? [`hash-stop-${action}`] : []);
    console.log(`PASS: ${action} during session creation preserves the correct resume/cancel outcome`);
  }

  const responsiveness = await page.evaluate(async () => {
    const { createFileHasher } = await import("/src/sha256Worker.ts");
    const { Sha256 } = await import("/src/sha256.ts");
    const bytes = new Uint8Array(32 * 1024 * 1024).fill(7);
    const file = new Blob([bytes]);
    let ticks = 0;
    const timer = setInterval(() => ticks++, 10);
    const start = performance.now();
    const mainDigest = new Sha256().update(bytes).hex();
    const main = { ms: performance.now() - start, ticks };
    ticks = 0;
    const from = performance.now();
    const h = createFileHasher(file);
    const workerDigest = await h.finish();
    const worker = { ms: performance.now() - from, ticks };
    clearInterval(timer);
    return { bytes: bytes.length, main, worker, same: mainDigest === workerDigest, live: window.liveHashWorkers };
  });
  assert(responsiveness.same && responsiveness.live === 0);
  assert.equal(responsiveness.main.ticks, 0);
  assert(responsiveness.worker.ticks > 0, "the main thread services timers while the worker hashes");
  console.log(JSON.stringify({ browser: process.env.BROWSER ?? "chromium", responsiveness }));
} finally { await browser.close(); }

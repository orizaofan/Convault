// Runs every browser suite that supplies its own synthetic API responses. No backend is needed.
//   BASE_URL=http://127.0.0.1:5173 node run-fixtures.mjs            a built client (vite preview or dist/)
//   DEV_URL=http://127.0.0.1:5174 node run-fixtures.mjs --source    a Vite dev server: suites that import /src
//   SHARD=1/3 splits the list, JOBS=3 sets the parallel suites, and suite names run only those.
// A new *-e2e.mjs file is picked up by itself. Suites that sign in to a live installation read ADMIN_PASSWORD
// and are left out here.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DIR = path.dirname(fileURLToPath(import.meta.url));
const TIMEOUT_MS = 180_000;

// Already failing before this runner existed: the interface moved on and the suite did not. Repair a suite,
// then delete its line. Naming one on the command line still runs it.
const KNOWN_FAILING = {};

const args = process.argv.slice(2);
const source = args.includes("--source");
const named = args.filter((a) => !a.startsWith("--")).map((n) => n.replace(/-e2e\.mjs$/, ""));
const suites = fs.readdirSync(DIR).filter((f) => f.endsWith("-e2e.mjs")).sort().flatMap((f) => {
  const code = fs.readFileSync(path.join(DIR, f), "utf8");
  const live = code.includes("ADMIN_PASSWORD");
  const needsSource = /import\(["'`]\/src\//.test(code);
  return !live && needsSource === source ? [f.replace(/-e2e\.mjs$/, "")] : [];
});
const unknown = [...named, ...Object.keys(KNOWN_FAILING)].filter((n) => !fs.existsSync(path.join(DIR, `${n}-e2e.mjs`)));
if (unknown.length) throw new Error(`no such suite: ${unknown.join(", ")}`);

const [shard, shards] = (process.env.SHARD ?? "1/1").split("/").map(Number);
if (!(shard >= 1 && shard <= shards)) throw new Error("SHARD must look like 1/3");
const queue = named.length ? [...named] : suites.filter((n) => !(n in KNOWN_FAILING)).filter((_, i) => i % shards === shard - 1);
if (!queue.length) throw new Error("no suite selected");
if (!named.length) for (const n of suites) if (n in KNOWN_FAILING) console.log(`skipped ${n}: ${KNOWN_FAILING[n]}`);

const env = { ...process.env, ...(source ? { BASE_URL: process.env.DEV_URL ?? process.env.BASE_URL } : {}) };
const failed = [];
let passed = 0;

function run(name) {
  return new Promise((resolve) => {
    const started = Date.now();
    let output = "";
    const child = spawn(process.execPath, [`${name}-e2e.mjs`], { cwd: DIR, env });
    const timer = setTimeout(() => {
      output += `\nstopped after ${TIMEOUT_MS / 1000} s`;
      child.kill("SIGKILL");
    }, TIMEOUT_MS);
    child.stdout.on("data", (d) => (output += d));
    child.stderr.on("data", (d) => (output += d));
    child.on("close", (code) => {
      clearTimeout(timer);
      console.log(`${code === 0 ? "ok  " : "FAIL"} ${name} (${((Date.now() - started) / 1000).toFixed(1)} s)`);
      if (code === 0) passed++;
      else {
        failed.push(name);
        console.log(output.trimEnd().replace(/^/gm, "    "));
      }
      resolve();
    });
  });
}

const jobs = Math.max(1, Number(process.env.JOBS ?? 3));
await Promise.all(Array.from({ length: jobs }, async () => {
  while (queue.length) await run(queue.shift());
}));
console.log(`${passed} passed, ${failed.length} failed${failed.length ? `: ${failed.join(", ")}` : ""}`);
process.exit(failed.length ? 1 : 0);

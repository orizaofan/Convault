// Prototype walkthrough data and screenshots (2026-11-14), on the isolated test copy only.
// SEED: synthetic conversations, files and tasks labelled 演示 / demo. The agents are scripts calling the
// MCP tools (simulated: no model runs); their temporary tokens are revoked before this ends, so no access
// credential outlives the run. What remains are real records: a question waiting for an answer, a new
// result, a delivered result with a later addition, and a task whose executor's access ended.
// SHOTS: zh/en, light/dark, 1440 / 908 / 390 px.   BASE_URL=... ADMIN_PASSWORD=... SHOTS_DIR=... node prototype-tour.mjs
import { chromium } from "playwright";
import crypto from "node:crypto";

const BASE = process.env.BASE_URL ?? "http://127.0.0.1:8080";
const PASSWORD = process.env.ADMIN_PASSWORD;
const SHOTS = process.env.SHOTS_DIR;
const key = () => "k-" + crypto.randomBytes(8).toString("hex");
let rpc = 0;
async function mcp(token, name, args = {}) {
  const r = await fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpc, method: "tools/call", params: { name, arguments: args } }),
  });
  const res = (await r.json()).result;
  if (res.isError) throw new Error(`${name}: ${res.content.map((c) => c.text).join(" ")}`);
  return res.structuredContent;
}

const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: "zh-CN" });
const page = await ctx.newPage();
await page.goto(BASE);
await page.getByLabel("密码").fill(PASSWORD);
await page.getByRole("button", { name: "登录" }).click();
await page.locator(".sidebar").waitFor();
const csrf = async () => (await ctx.cookies(BASE)).find((x) => /cv_csrf/.test(x.name))?.value ?? "";
const json = async (method, path, data) => {
  const r = await page.request.fetch(`${BASE}${path}`, { method, data, headers: { "X-CSRF-Token": await csrf() } });
  if (!r.ok()) throw new Error(`${method} ${path}: ${r.status()} ${await r.text()}`);
  return r.json();
};
const upload = async (cid, name, body) =>
  (await page.request.fetch(`${BASE}/api/conversations/${cid}/uploads?filename=${encodeURIComponent(name)}`, { method: "POST", data: Buffer.from(body), headers: { "X-CSRF-Token": await csrf(), "Content-Type": "application/octet-stream" } })).json();

const tokens = [];
try {
  if (!process.env.SKIP_SEED) {
    const EX = ["read", "append_messages", "upload_attachments", "execute_work"];
    const tok = async (name) => {
      const t = await json("POST", "/api/tokens", { name, conversation_ids: [], permissions: EX, expires_in_days: 1 });
      tokens.push(t.id);
      return t;
    };
    const A = await tok("Agent A（模拟）");
    const B = await tok("Agent B（模拟）");
    const C = await tok("Agent C（模拟）");

    // 1. A question: the clarification the brief describes (internal review or public release).
    const c1 = await json("POST", "/api/conversations", { title: "发布说明终稿 · 演示" });
    const notes = await upload(c1.id, "notes.txt", "发布说明草稿 Release notes draft\n第一节：新功能 New features\n- 文本预览 Text preview\n- 在对话中回答 Answer in conversation\n");
    const yaml = await upload(c1.id, "deploy.config.yaml", "service: convault\nreplicas: 2\n# 内部注释：不要公开\n");
    const html = await upload(c1.id, "snippet.html", '<p onclick="alert(1)">hi</p>\n<script>alert("this must never run")</script>\n');
    const src = await json("POST", `/api/conversations/${c1.id}/messages`, { text: "这是终稿的素材和配置（演示数据）。", attachment_ids: [notes.id, yaml.id, html.id] });
    const w1 = (await json("POST", `/api/conversations/${c1.id}/work-items`, { title: "整理发布说明终稿", instructions: "根据附件写发布说明终稿。", material_ids: [src.id], executor_token_id: A.id })).work_item.work_item_id;
    const r1 = await mcp(A.token, "claim_work_item", { work_item_id: w1, idempotency_key: key() });
    await mcp(A.token, "report_work_progress", { run_id: r1.run_id, note: "读完了草稿和配置", next_step: "确认受众后写终稿" });
    await mcp(A.token, "request_user_input", { run_id: r1.run_id, idempotency_key: key(),
      question: "（模拟提问）终稿是给内部评审，还是公开发布？这决定是否保留 deploy.config.yaml 里的内部实现细节。" });

    // 2. A result, then an addition the result does not cover.
    const c2 = await json("POST", "/api/conversations", { title: "Release notes draft · demo" });
    const w2 = (await json("POST", `/api/conversations/${c2.id}/work-items`, { title: "Draft the English notes", instructions: "Write the English release notes.", material_ids: [], executor_token_id: B.id })).work_item.work_item_id;
    const r2 = await mcp(B.token, "claim_work_item", { work_item_id: w2, idempotency_key: key() });
    await mcp(B.token, "submit_work_result", { run_id: r2.run_id, idempotency_key: key(), summary: "(Simulated) Draft 1 is ready: three sections, plain wording." });
    await json("POST", `/api/work-items/${w2}/inputs`, { kind: "follow_up", text: "Please add a short section on known limitations." });

    // 3. An executor whose access ends while it works.
    const c3 = await json("POST", "/api/conversations", { title: "数据核对 · 演示" });
    const w3 = (await json("POST", `/api/conversations/${c3.id}/work-items`, { title: "核对季度数据", instructions: "核对 CSV 中的合计。", material_ids: [], executor_token_id: C.id })).work_item.work_item_id;
    const r3 = await mcp(C.token, "claim_work_item", { work_item_id: w3, idempotency_key: key(), lease_seconds: 3600 });
    await mcp(C.token, "report_work_progress", { run_id: r3.run_id, note: "已核对前两张表", lease_seconds: 3600 });

    // 4. A plain conversation with a long mixed-language text file.
    const c4 = await json("POST", "/api/conversations", { title: "日志与配置 · 演示" });
    const log = Array.from({ length: 1200 }, (_, i) => `2026-11-14 10:${String(i % 60).padStart(2, "0")} INFO 第 ${i + 1} 行 line ${i + 1} ${i % 97 === 0 ? "ERROR 连接重试 retry" : "ok"}`).join("\n");
    const lf = await upload(c4.id, "service.log", log);
    await json("POST", `/api/conversations/${c4.id}/messages`, { text: "服务日志（演示数据）", attachment_ids: [lf.id] });
    console.log("seeded: 4 demo conversations");
  }

  // ------------------------------------------------------------------ screenshots
  const shot = async (p, name) => SHOTS && p.screenshot({ path: `${SHOTS}/${name}.png` });
  const conv = async (title) => (await json("GET", `/api/conversations?q=${encodeURIComponent(title)}`)).items[0];
  const c1 = await conv("发布说明终稿 · 演示");
  for (const [lang, theme] of [["zh", "light"], ["en", "dark"]]) {
    const v = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: lang === "zh" ? "zh-CN" : "en-US", colorScheme: theme });
    const p = await v.newPage();
    await p.goto(BASE);
    await p.getByLabel(lang === "zh" ? "密码" : "Password").fill(PASSWORD);
    await p.getByRole("button", { name: lang === "zh" ? "登录" : "Sign in" }).click();
    await p.locator(".sidebar").waitFor();
    await p.goto(`${BASE}/#/`);
    await p.waitForTimeout(1500);
    await shot(p, `tour-${lang}-${theme}-1-home`);
    await p.goto(`${BASE}/#/c/${c1.id}`);
    await p.locator(".msg").first().waitFor();
    await p.waitForTimeout(1200);
    await shot(p, `tour-${lang}-${theme}-2-question`);
    await p.locator(".question-reply").first().click();
    await p.locator(".reply-bar").waitFor();
    await shot(p, `tour-${lang}-${theme}-3-reply`);
    await p.locator(".file-name-button", { hasText: "snippet.html" }).first().click();
    await p.locator(".text-preview-scroll").waitFor();
    await shot(p, `tour-${lang}-${theme}-4-text`);
    await p.keyboard.press("Escape");
    await p.goto(`${BASE}/#/settings/appearance`);
    await p.locator(".character-grid").waitFor();
    await p.waitForTimeout(1200);
    await shot(p, `tour-${lang}-${theme}-5-characters`);
    await p.goto(`${BASE}/#/library`);
    await p.locator(".library-row").first().waitFor();
    await shot(p, `tour-${lang}-${theme}-6-library`);
    for (const w of [908, 390]) {
      await p.setViewportSize({ width: w, height: w === 390 ? 844 : 760 });
      await p.goto(`${BASE}/#/c/${c1.id}`);
      await p.locator(".msg").first().waitFor();
      await p.waitForTimeout(800);
      const wide = await p.evaluate(() => document.documentElement.scrollWidth - innerWidth);
      console.log(`${lang} ${theme} ${w}px: horizontal overflow ${wide}px`);
      await shot(p, `tour-${lang}-${theme}-7-${w}`);
    }
    await v.close();
  }
} finally {
  for (const id of tokens) await json("DELETE", `/api/tokens/${id}`).catch(() => {});
  console.log(`revoked ${tokens.length} simulated agent token(s)`);
  await browser.close();
}

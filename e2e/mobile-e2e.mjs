// Phone audit: every main screen at 390×844, 360×740 and a phone held sideways (844×390, touch).
// For each: no horizontal overflow; no input under 16px (iOS zooms into those); every control at least
// 40px tall and 32px wide (message hover actions, checkboxes with their label and inline text links
// excepted); the one-column layout also sideways. Screenshots in SHOTS_DIR.
// Chromium phone emulation, not a real phone: iOS keyboard and safe areas still need a look on a device.
// Synthetic data; cleans up.   BASE_URL=... ADMIN_PASSWORD=... [SHOTS_DIR=...] node mobile-e2e.mjs
import { chromium } from "playwright";
import crypto from "node:crypto";

const BASE = process.env.BASE_URL ?? "http://127.0.0.1:8080";
const PASSWORD = process.env.ADMIN_PASSWORD;
const SHOTS = process.env.SHOTS_DIR;
const STAMP = "M" + crypto.randomBytes(3).toString("hex").toUpperCase();
let step = 0;
const ok = (msg) => console.log(`✓ ${++step}. ${msg}`);
function assert(c, msg) {
  if (!c) throw new Error(`ASSERTION FAILED: ${msg}`);
}

const browser = await chromium.launch();
async function session(opts) {
  const context = await browser.newContext({ locale: "zh-CN", ...opts });
  const page = await context.newPage();
  page.on("pageerror", (e) => {
    throw new Error("page error: " + e.message);
  });
  await page.goto(BASE);
  await page.locator('input[autocomplete="username"]').fill(process.env.ADMIN_USERNAME ?? "admin");
  await page.getByLabel("密码").fill(PASSWORD);
  await page.getByRole("button", { name: "登录" }).click();
  await page.locator(".sidebar").waitFor();
  const csrf = async () => (await context.cookies(BASE)).find((x) => x.name === "__Host-cv_csrf" || x.name === "cv_csrf")?.value ?? "";
  const json = async (method, path, data) => {
    const r = await page.request.fetch(`${BASE}${path}`, { method, data, headers: { "X-CSRF-Token": await csrf() } });
    if (!r.ok()) throw new Error(`${method} ${path}: ${r.status()} ${await r.text()}`);
    return r.json();
  };
  return { context, page, json };
}

/** Overflow, small inputs and small controls on the visible screen. */
const audit = (page) =>
  page.evaluate(() => {
    const W = innerWidth;
    const shown = (e) => {
      const r = e.getBoundingClientRect();
      if (r.width === 0 || r.height === 0 || r.bottom <= 0 || r.top >= innerHeight) return false;
      for (let x = e; x; x = x.parentElement) {
        const s = getComputedStyle(x);
        if (s.visibility === "hidden" || s.display === "none" || s.opacity === "0") return false;
      }
      return true;
    };
    const name = (e) => (e.getAttribute("aria-label") || e.innerText || e.placeholder || e.tagName).trim().replace(/\s+/g, " ").slice(0, 16);
    const controls = [...document.querySelectorAll("button, select, summary, input:not([type=hidden]), textarea, a.btn, a.icon-btn, a.foot-link, a.conv-item, .settings-tabs a, [role=button], [role=menuitem]")]
      .filter(shown)
      .filter((e) => !e.closest(".msg-actions, .msg-tools") && !(e.matches("input[type=checkbox], input[type=radio]") && e.closest("label")));
    const small = controls
      .filter((e) => {
        const r = e.getBoundingClientRect();
        return r.height < 39.5 || r.width < 32;
      })
      .map((e) => `${name(e)}(${Math.round(e.getBoundingClientRect().width)}×${Math.round(e.getBoundingClientRect().height)})`);
    const zoom = [...document.querySelectorAll("input:not([type=checkbox]):not([type=radio]):not([type=hidden]), select, textarea")]
      .filter(shown)
      .filter((e) => parseFloat(getComputedStyle(e).fontSize) < 16)
      .map((e) => `${name(e)}:${getComputedStyle(e).fontSize}`);
    const wide = [...document.querySelectorAll("body *")].filter((e) => shown(e) && e.getBoundingClientRect().right > W + 1).slice(0, 3).map((e) => `${e.tagName}.${String(e.className).slice(0, 30)}`);
    return { overflow: document.documentElement.scrollWidth - W, wide, small, zoom };
  });

const VIEWPORTS = [
  ["390", { viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true }],
  ["360", { viewport: { width: 360, height: 740 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true }],
  ["sideways", { viewport: { width: 844, height: 390 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true }],
];

const A = await session({ viewport: { width: 1280, height: 800 } });
const conv = await A.json("POST", "/api/conversations", { title: `手机检查 ${STAMP}｜长期价值资料归档｜2026-11-08` });
const problems = [];
try {
  for (let i = 0; i < 6; i++) await A.json("POST", `/api/conversations/${conv.id}/messages`, { text: `第 ${i + 1} 条合成消息，用来检查手机布局。${"较长的内容，".repeat(i % 3 ? 2 : 12)}` });

  for (const [tag, opts] of VIEWPORTS) {
    const { context, page } = await session(opts);
    // A declared file transfer, faked in this browser's response only (creating one needs an agent).
    const counts = { selected: 130, stored: 0, verified_not_attached: 0, sending: 0, waiting: 0, missing_source: 0, failed: 0, excluded: 1, undecided: 0 };
    await page.route(`**/api/conversations/${conv.id}/transfers`, (r) =>
      r.fulfill({ json: { transfers: [{ transfer_id: "tr_synthetic", label: "合成转存", complete: false, status: "partial", counts }] } }),
    );
    const check = async (screen) => {
      await page.waitForTimeout(350);
      const a = await audit(page);
      if (SHOTS) await page.screenshot({ path: `${SHOTS}/mobile-${tag}-${screen}.png` });
      const bad = [];
      if (a.overflow > 1) bad.push(`overflow ${a.overflow}px (${a.wide.join(", ")})`);
      if (a.zoom.length) bad.push(`inputs under 16px: ${a.zoom.join(" ")}`);
      if (a.small.length) bad.push(`small controls: ${a.small.join(" ")}`);
      if (bad.length) problems.push(`[${tag}] ${screen}: ${bad.join("; ")}`);
    };
    await check("list");
    await page.locator(".sidebar .mobile-account-btn").click();
    await page.getByRole("menu", { name: /^账户：/ }).waitFor();
    await check("account-menu");
    await page.keyboard.press("Escape");
    await page.locator(".sidebar .new-conv-head").click();
    await page.getByLabel("新会话名称").waitFor();
    await check("new");
    await page.goto(`${BASE}/#/c/${conv.id}`);
    await page.locator(".msg").first().waitFor();
    assert((await page.locator(".sidebar").isVisible()) === false, `[${tag}] one column: the list is hidden while a conversation is open`);
    await check("conversation");
    // The header keeps to one row; the transfer state is a whole line under it; the box says just 发消息.
    const hd = await page.evaluate(() => {
      const r = (q) => document.querySelector(q)?.getBoundingClientRect();
      const strip = document.querySelector(".transfer-strip");
      return { head: r(".conv-header"), title: r(".conv-header .title-wrap"), strip: r(".transfer-strip"), cut: strip ? strip.scrollWidth > strip.clientWidth : null, text: strip?.innerText ?? "", inHead: !!document.querySelector(".conv-header .transfer-line"), ph: document.querySelector(".composer textarea").placeholder };
    });
    assert(hd.title.bottom <= hd.head.bottom + 0.5 && !hd.inHead, `[${tag}] the title fits the header with no transfer line in it`);
    assert(hd.strip && hd.strip.top >= hd.head.bottom - 0.5 && hd.text.includes("已存 0 / 130 个") && hd.cut === false, `[${tag}] the transfer line sits whole under the header: ${hd.text}`);
    assert(hd.ph === "发消息", `[${tag}] the message box placeholder is short: ${hd.ph}`);
    await page.getByLabel("消息内容").click();
    await check("composer");
    await page.getByRole("button", { name: "会话操作" }).click();
    await page.getByRole("menu", { name: "会话操作" }).waitFor();
    await check("menu");
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "文件", exact: true }).click();
    await page.locator(".side-panel").waitFor();
    await check("files");
    await page.locator(".side-panel").getByRole("button", { name: "关闭" }).click();
    await page.getByRole("button", { name: "会话操作" }).click();
    await page.getByRole("menuitem", { name: "导出 / 智能体" }).click();
    await page.locator("section.agents-here").waitFor();
    await check("agent-panel");
    // On accounts with existing agents these forms can start below the fold.
    for (const selector of [".ingest-streams", ".share-links"]) {
      const fold = page.locator(".side-panel details.panel-fold").filter({ has: page.locator(selector) });
      if (!(await fold.evaluate((el) => el.open))) await fold.locator(":scope > summary").click();
    }
    for (const field of ["接入流名称", "默认来源标识", "接入密钥有效期", "分享链接有效期", "分享备注"]) {
      const input = page.locator(".side-panel").getByLabel(field, { exact: true });
      await input.waitFor();
      const size = await input.boundingBox();
      assert(size && size.height >= 44, `[${tag}] ${field} must have a 44px touch target`);
    }
    await page.locator(".side-panel").getByRole("button", { name: "关闭" }).click();
    await page.goto(`${BASE}/#/search?q=${encodeURIComponent("合成消息")}`);
    await page.locator(".result-list > li").first().waitFor();
    await check("search");
    await page.getByRole("button", { name: /^筛选/ }).click();
    await page.getByLabel("搜索范围").waitFor();
    await check("search-filters");
    for (const t of ["tokens", "steward", "account"]) {
      await page.goto(`${BASE}/#/settings/${t}`);
      await page.locator(".settings-content").waitFor();
      await page.waitForTimeout(600);
      await check(`settings-${t}`);
    }
    await page.goto(`${BASE}/#/`);
    await page.locator(".list-tabs button", { hasText: "任务" }).click();
    await check("tasks");
    await context.close();
  }
  for (const p of problems) console.log("  " + p);
  assert(problems.length === 0, `${problems.length} screen(s) with problems (listed above)`);
  ok(`${VIEWPORTS.length} phone sizes × 15 screens: no overflow, no input under 16px, every control ≥ 40px tall; one column also sideways; the header keeps to one row with the transfer state under it`);
  console.log(`ALL ${step} CHECKS PASSED`);
} finally {
  await A.json("DELETE", `/api/conversations/${conv.id}`).catch(() => {});
  console.log("cleanup: deleted 1 test conversation");
  await browser.close();
}

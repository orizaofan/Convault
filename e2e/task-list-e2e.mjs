// Real sidebar and home controls, synthetic API. Run against a locally served production build.
import assert from "node:assert/strict";
import { chromium, webkit } from "playwright";
import { conversation, conversationResponses, list, message, mockApi, prefix } from "./conversation-fixture.mjs";

const base = process.env.BASE_URL ?? "http://127.0.0.1:5173";
const conv = { ...conversation, title: "发布准备" };
const make = (id, title) => ({
  work_item_id: "wi_" + id, conversation_id: conv.id, conversation_title: conv.title, title,
  created_at: message.created_at, updated_at: message.created_at, status: "in_progress",
  executor: { token_id: "dot", name: "Dot" }, phase: { code: "running" }, action: "follow",
});
const work = Array.from({ length: 62 }, (_, i) => make(i + 1, "整理下季度项目试运行反馈与改进意见 · " + (i + 1)));
work[1] = { ...work[1], executor: null, status: "pending", phase: { code: "unassigned" } };
const cancelled = { ...make("cancel", "暂停整理各项目试运行反馈与改进意见"), status: "cancelled", phase: { code: "cancelled" } };
const recent = ["深圳", "苏州", "广州", "成都", "杭州"].map((city, i) => ({
  ...make("city" + i, "整理各项目试运行改进意见 · " + city), status: "completed",
  phase: { code: "delivered", new_result: false },
  excerpt: { kind: "result", round: 2, text: "已按意见更新第三页，补充了试运行记录和问题清单。" },
}));
const question = { ...make("ask", "核对各地区报名人数第三版"), status: "waiting_for_user",
  phase: { code: "needs_answer" }, action: "answer",
  excerpt: { kind: "question", message_id: "ask", text: "是否按照地区重新统计并合并本季度的反馈意见？" } };
const button = (scope, name) => scope.getByRole("button", { name, exact: true });
const row = (nav, id) => nav.locator('[data-task-id="wi_' + id + '"]');
const relative = el => el.getBoundingClientRect().top - el.closest(".work-list,.return-view").getBoundingClientRect().top;
async function atTop(nav, id) {
  const el = row(nav, id);
  await el.waitFor();
  const y = await el.evaluate(relative);
  assert(y >= -1 && y < 55, "first task on requested page at " + y);
}
async function choose(nav, id) {
  await row(nav, id).evaluate(el => {
    const list = el.closest(".work-list");
    list.scrollTop += el.getBoundingClientRect().top - list.getBoundingClientRect().top + 6;
  });
  await nav.page().evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
  return row(nav, id).evaluate(relative);
}

for (const [engine, width, pane] of [
  [chromium, 1440, 252], [webkit, 1280, 220], [chromium, 1280, 320],
  [chromium, 402], [webkit, 402], [webkit, 320], [chromium, 320],
]) {
  const browser = await engine.launch();
  try {
    const phone = !pane;
    const page = await browser.newPage({ viewport: { width, height: width === 320 ? 640 : 874 },
      locale: "zh-CN", isMobile: phone, hasTouch: phone, serviceWorkers: "block" });
    page.setDefaultTimeout(5500);
    const errors = [];
    page.on("pageerror", e => errors.push(e.message));
    const selected = work[60];
    await mockApi(page, {
      ...conversationResponses(conv, [{ ...message, text: "讨论", attachments: [] }], []),
      "/api/conversations": list([conv]), [prefix + "/work-items"]: list([selected]), [prefix + "/schedules"]: list([]),
      "/api/work-items/wi_61": { work_item: selected, instructions: [], questions: [], results: [], materials: [],
        next_actions: [], runs: [], not_yet_incorporated_seqs: [] },
      "/api/work-items/wi_61/traces": list([]),
    });
    let tasks = work;
    await page.route("**/api/work-items/continue*", route => {
      const pg = Number(new URL(route.request().url()).searchParams.get("in_motion") ?? 1);
      return route.fulfill({ json: { attention: 1, sections: [
        { key: "needs_you", items: [question] },
        { key: "reviews", items: [{ ...recent[0], work_item_id: "wi_review", title: "复核试运行报告" }] },
        { key: "in_motion", page: pg, page_size: 30, total: tasks.length, items: tasks.slice((pg - 1) * 30, pg * 30) },
        { key: "recent", items: [cancelled, ...recent] },
      ] } });
    });
    const queries = [];
    let release;
    const hold = new Promise(resolve => { release = resolve; });
    await page.route("**/api/work-items?*", async route => {
      const params = new URL(route.request().url()).searchParams;
      const q = params.get("q");
      queries.push(q);
      if (q === "慢") await hold;
      if (q === "权限") return route.fulfill({ status: 403, json: { detail: "Forbidden" } });
      const pg = Number(params.get("page"));
      const all = q === "慢" ? [make("late", "迟到的旧结果")] : work;
      const headers = q === "更新" ? { "X-Convault-UI": "/assets/new-version.js" } : {};
      await route.fulfill({ headers, json: { page: pg, total: all.length, page_size: 50, items: all.slice((pg - 1) * 50, pg * 50) } });
    });
    await page.goto(base + "/#/");
    const sidebar = page.locator(".sidebar");
    const nav = sidebar.locator(".work-list");
    const tabs = sidebar.locator(".list-tabs");
    await tabs.waitFor();
    if (pane) await page.evaluate(w => document.querySelector(".layout").style.setProperty("--sidebar-w", w + "px"), pane);
    await button(tabs, "任务").click();
    await row(nav, 1).waitFor();
    const input = sidebar.locator('input[type="search"]');
    await input.fill(" ");
    await row(nav, 1).waitFor();
    assert.equal(await nav.locator(".work-item-row").count(), 38);
    assert.equal(await row(nav, "city0").locator(".task-progress").getAttribute("data-symbol"), "check");
    assert.equal(await row(nav, "city0").locator(".row-unread").count(), 0);
    assert.equal(await row(nav, "cancel").locator("[data-phone-status]").getAttribute("data-phone-status"), "已取消");
    assert.equal(await row(nav, 2).locator(".work-row-where").innerText(), "未指定执行者 · 发布准备");
    for (const id of [1, 2, "ask", "cancel", "city0"]) {
      const aligned = await row(nav, id).evaluate(el => {
        const box = selector => el.querySelector(selector).getBoundingClientRect();
        const title = box(".conv-title");
        const mark = box(".task-progress");
        const source = box(".conv-sub");
        const button = el.nextElementSibling?.matches("button") ? el.nextElementSibling.getBoundingClientRect() : null;
        if (button && (button.top < box(".work-row-excerpt").bottom || button.left < source.right)) return false;
        return mark.width === 14 && mark.right < title.left && title.right <= box(".conv-time").left &&
          Math.abs(source.left - title.left) < 1 && getComputedStyle(el, "::before").borderLeftWidth === "1px" &&
          (!el.querySelector(".work-row-excerpt") || Math.abs(box(".work-row-excerpt").left - title.left) < 1);
      });
      assert(aligned, "status, title, summary, source and action fit in their columns: " + id);
    }
    for (const id of ["ask", "review", "city0"]) {
      assert.equal(await row(nav, id).locator(".work-row-excerpt").evaluate(el => getComputedStyle(el).webkitLineClamp), "2");
    }
    assert.equal(await nav.locator(".task-title-split > span:last-child").evaluateAll(els =>
      els.filter(e => e.scrollWidth > e.clientWidth + 1).length), 0, "district, version and number still fit");
    assert(await nav.evaluate(el => el.scrollWidth <= el.clientWidth + 1), "no horizontal scrolling");
    if (process.env.SHOTS) {
      await row(nav, "city4").scrollIntoViewIfNeeded();
      await nav.screenshot({ path: process.env.SHOTS + "/tasks-" + engine.name() + "-" + (pane ?? width) + ".png" });
    }
    if (phone) await button(nav, "下一页").tap();
    else await button(nav, "下一页").press("Enter");
    await atTop(nav, 31);
    if (!phone) assert(await row(nav, 31).evaluate(el => document.activeElement === el));
    await button(nav, "下一页").click();
    await row(nav, 62).waitFor();
    await button(nav, "上一页").click();
    await atTop(nav, 31);
    const offset = await choose(nav, 42);
    await button(tabs, "会话").click();
    await button(tabs, "任务").click();
    assert(Math.abs(await row(nav, 42).evaluate(relative) - offset) <= 1, "restore after tab change");
    const neighbour = await row(nav, 43).evaluate(relative);
    tasks = [make("new", "刚收到"), ...work.filter(w => w.work_item_id !== "wi_42")];
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await row(nav, 42).waitFor({ state: "detached" });
    assert(Math.abs(await row(nav, 43).evaluate(relative) - neighbour) <= 1, "fallback to visible neighbour");
    tasks = work.filter(w => w.work_item_id !== "wi_42");
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await row(nav, 31).waitFor();
    assert(Math.abs(await row(nav, 43).evaluate(relative) - neighbour) <= 1, "preserve anchor on reordering");
    // Change the page boundary while rows are still moving. Compare with the
    // original anchor every time so a one-pixel loss cannot accumulate.
    if (width === 320) {
      const remaining = tasks;
      for (let i = 0; i < 4; i++) {
        const insert = i % 2 === 0;
        tasks = insert ? [make("new", "刚收到"), ...remaining] : remaining;
        await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
        await row(nav, 30).waitFor({ state: insert ? "visible" : "detached" });
        assert(Math.abs(await row(nav, 43).evaluate(relative) - neighbour) <= 1, "no drift across repeated reordering");
      }
    }
    await input.dispatchEvent("compositionstart");
    await input.fill("zhe");
    await page.waitForTimeout(260);
    assert.deepEqual(queries, []);
    await input.fill("慢");
    await input.dispatchEvent("compositionend");
    await page.waitForRequest(req => new URL(req.url()).searchParams.get("q") === "慢");
    await input.fill("  整理  ");
    await row(nav, 1).waitFor();
    release();
    await button(nav, "下一页").click();
    await atTop(nav, 51);
    assert.equal(await row(nav, "late").count(), 0);
    await row(nav, 61).click();
    await page.locator(".work-title-row").waitFor();
    await page.goBack();
    await input.waitFor();
    await row(nav, 61).waitFor();
    await input.fill("　 ");
    await row(nav, 43).waitFor();
    assert(Math.abs(await row(nav, 43).evaluate(relative) - neighbour) <= 1, "restore after clearing filter");
    assert(queries.includes("整理") && !queries.includes("zhe"));
    await input.fill("权限");
    await sidebar.getByText("暂时无法更新任务列表。", { exact: false }).waitFor();
    assert.equal(await nav.locator(".work-item-row").count(), 0);
    if (phone) {
      await input.fill("更新");
      const toast = page.locator(".update-toast");
      await toast.waitFor();
      const bounds = await nav.boundingBox();
      assert(bounds.y + bounds.height <= (await toast.boundingBox()).y, "update notice covers list");
      await button(nav, "下一页").tap();
      await atTop(nav, 51);
    }
    assert.deepEqual(errors, []);
    console.log("PASS", engine.name(), width, pane ?? "phone", "paging, focus, anchors, IME, stale search, open task 61");
  } finally { await browser.close(); }
}

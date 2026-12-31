// Render real task results with synthetic attachments, including files without a known MIME type.
import assert from "node:assert/strict";
import { chromium, webkit } from "playwright";
import { conversation, conversationResponses, file, list, message, mockApi, prefix } from "./conversation-fixture.mjs";

const base = process.env.BASE_URL ?? "http://127.0.0.1:5173";
const conv = { ...conversation, title: "数据开发考前精讲" };
const kinds = [
  ["web", "数据开发十章手机速记.html", "text/plain"],
  ["pdf", "考点速览.pdf"], ["sheet", "练习题.xlsx"], ["doc", "笔记.docx"], ["slides", "复习.pptx"],
  ["video", "课程录像"], ["image", "流程图.PNG"], ["archive", "练习材料.zip"], ["audio", "讲解.mp3"],
  ["code", "示例.tsx"], ["text", "说明.md"], ["other", "附件.very-long-extension"],
  ["web", "网页", "text/html; charset=utf-8"],
];
const files = kinds.map(([kind, original_name, mime], i) => ({
  attachment_id: i ? "att_" + i : file.id, original_name, mime: mime ?? null, size_bytes: 61440,
  role: "generated", preview: kind === "video" ? "video" : null,
}));
const task = {
  work_item_id: "wi_files", title: "来个网页速记版本 要手机适配", conversation_id: conv.id, conversation_title: conv.title,
  executor: { token_id: "dot", name: "dot" }, status: "completed", action: "follow",
  created_at: message.created_at, updated_at: message.created_at, phase: { code: "delivered", new_result: false },
};
const result = {
  round: 1, message_id: message.id, seq: message.seq, by: { kind: "token", token_name: "dot" },
  text: "十章手机速记网页好了，包含 72 张考点卡和 12 道自测题，支持关键词搜索、章节筛选和已掌握标记。",
  created_at: message.created_at, files,
};
const overview = {
  work_item: task, instructions: [], questions: [], results: [result], latest_result: result, materials: [],
  next_actions: [], not_yet_incorporated_seqs: [], runs: [], current_run: null, relationships: [],
};
for (const [engine, width, colorScheme] of [
  [webkit, 390, "light"], [webkit, 320, "dark"], [chromium, 1280, "light"], [chromium, 390, "dark"],
]) {
  const browser = await engine.launch();
  try {
    const page = await browser.newPage({ viewport: { width, height: 844 }, deviceScaleFactor: 2, colorScheme,
      locale: "zh-CN", reducedMotion: "reduce", isMobile: width < 500, hasTouch: width < 500 });
    // Block registration in the app only. Playwright's global serviceWorkers option
    // also reads navigator.serviceWorker inside the opaque HTML preview frame.
    await page.addInitScript(() => {
      if (window === window.top && "serviceWorker" in navigator) navigator.serviceWorker.register = async () => {};
    });
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on("pageerror", e => errors.push(e.message));
    await mockApi(page, {
      ["/api/attachments/" + file.id + "/revisions"]: {
        linked: false, latest_attachment_id: file.id, versions: [{ ...file, ...files[0], version: 1, seq: 1, available: true }],
      },
      ...conversationResponses(conv, [{ ...message, text: task.title, attachments: [] }], []),
      "/api/conversations": list([conv]), [prefix + "/work-items"]: list([task]), [prefix + "/schedules"]: list([]),
      "/api/work-items/continue": { sections: [{ key: "recent", items: [task] }], attention: 0 },
      "/api/work-items/wi_files": overview, "/api/work-items/wi_files/traces": list([]),
    });
    await page.goto(base + "/#/");
    await page.locator(".sidebar .list-tabs").getByRole("button", { name: "任务", exact: true }).click();
    await page.locator('.work-list [data-task-id="wi_files"]').click();
    const rows = page.locator(".work-detail .is-result .work-file");
    await rows.first().waitFor();
    assert.deepEqual(await rows.locator("svg").evaluateAll(nodes => nodes.map(n => n.dataset.kind)), kinds.map(k => k[0]));
    const tones = await rows.locator(".file-badge").evaluateAll(nodes => nodes.map(n => [
      n.dataset.tone, getComputedStyle(n).color, getComputedStyle(n.querySelector("rect")).fill,
    ]));
    assert.deepEqual(tones.map(([tone]) => tone), [
      "blue", "slate", "green", "slate", "purple", "purple", "purple", "blue", "purple", "blue", "slate", "slate", "blue",
    ]);
    assert.equal(new Set(tones.map(([, ink]) => ink)).size, 4, "four distinct line colors");
    assert.equal(new Set(tones.map(([, , fill]) => fill)).size, 4, "four matching backgrounds");
    assert.ok(await rows.evaluateAll(nodes => nodes.every(row => {
      const badge = row.querySelector(".file-badge");
      const icon = badge.getBoundingClientRect();
      const name = row.querySelector(".work-file-name").getBoundingClientRect();
      const meta = row.querySelector(".work-file-meta").getBoundingClientRect();
      const box = row.getBoundingClientRect();
      return !badge.textContent && !row.querySelector(".file-ext") && icon.width === 32 && icon.height === 32
        && icon.left >= box.left && icon.right < name.left && icon.top >= box.top && icon.bottom <= box.bottom
        && meta.top >= name.bottom && meta.left === name.left && row.scrollWidth <= row.clientWidth + 1;
    })), "text-free icons fit without covering the filename");
    const download = page.locator(".work-detail .is-result .work-file-dl").first();
    assert.equal(await download.getAttribute("download"), files[0].original_name);
    if (process.env.SHOTS) {
      await page.waitForTimeout(350);
      const path = process.env.SHOTS + "/task-" + width + "-" + colorScheme;
      await page.screenshot({ path: path + ".png" });
      const first = await rows.first().locator("..").boundingBox();
      const last = await rows.nth(2).boundingBox();
      await page.screenshot({ path: path + "-files.png", clip: {
        x: first.x - 10, y: first.y - 1, width: first.width + 20, height: last.y + last.height - first.y + 1,
      } });
    }
    await rows.first().click();
    await page.locator('.viewer-head .file-badge[data-kind="web"]').waitFor({ state: "attached" });
    assert.equal(await page.locator(".viewer-name").first().textContent(), files[0].original_name);
    assert.deepEqual(errors, []);
    console.log(engine.name(), width, colorScheme, "OK");
  } finally {
    await browser.close();
  }
}

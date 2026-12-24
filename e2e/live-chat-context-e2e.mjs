// Two existing local test members, as for live-board-e2e. Use a disposable
// project without previous pending mentions. No message APIs are mocked.
import assert from "node:assert/strict";
import { chromium, webkit } from "playwright";

const { BASE_URL: base, BOARD_TEST_SPACE_ID: sid, ADMIN_USERNAME, ADMIN_PASSWORD, BOARD_MEMBER, BOARD_MEMBER_PASSWORD } = process.env;
assert(base && sid && ADMIN_PASSWORD && BOARD_MEMBER && BOARD_MEMBER_PASSWORD);
assert(["localhost", "127.0.0.1", "[::1]"].includes(new URL(base).hostname));
const width = Number(process.env.PHONE_WIDTH ?? 390);
const desktop = await chromium.launch(), mobile = await webkit.launch();
const errors = [];
const button = (page, name) => page.getByRole("button", { name, exact: true });
const space = base + "/#/w/" + sid + "/";
let cleanup;
async function login(browser, username, password, phone = false) {
  const p = await browser.newPage({ locale: "zh-CN", serviceWorkers: "block", isMobile: phone, hasTouch: phone,
    viewport: { width: phone ? width : 1330, height: phone ? 770 : 880 } });
  p.setDefaultTimeout(7500);
  p.on("pageerror", e => errors.push(e.message));
  await p.goto(base);
  await p.locator('input[autocomplete="username"]').fill(username);
  await p.getByLabel("密码").fill(password);
  await button(p, "登录").click();
  await p.locator(".sidebar").waitFor();
  return p;
}

try {
  const sender = await login(desktop, ADMIN_USERNAME || "admin", ADMIN_PASSWORD);
  const pc = await login(desktop, BOARD_MEMBER, BOARD_MEMBER_PASSWORD);
  const phone = await login(mobile, BOARD_MEMBER, BOARD_MEMBER_PASSWORD, true);
  const csrf = (await sender.context().cookies(base)).find(c => c.name.includes("cv_csrf")).value;
  async function api(method, path, data) {
    const response = await sender.request.fetch(base + "/api/" + path, {
      method, data, headers: { "X-CSRF-Token": csrf, "X-Convault-Space": sid },
    });
    assert(response.ok(), method + " " + path + ": " + response.status());
    return response.status() === 204 ? null : response.json();
  }
  const conv = await api("POST", "conversations", { title: "原表复核 · " + width });
  const path = "conversations/" + conv.id;
  cleanup = () => api("DELETE", path);
  const sources = [];
  for (const text of ["原表", "汇总", "复核意见"]) sources.push(await api("POST", path + "/messages", { text }));
  await sender.goto(space + "c/" + conv.id);
  await pc.goto(space);
  await phone.goto(space);
  const input = sender.locator(".composer-box textarea");
  await input.waitFor();
  for (const n of [3, 1, 2]) {
    await sender.locator("#msg-" + n).hover();
    await button(sender, "引用消息 #" + n).click();
  }
  await button(sender, "设为主回复 #1").click();
  await input.fill("为什么差两笔？＠" + BOARD_MEMBER);
  await sender.locator(".member-option").filter({ hasText: BOARD_MEMBER }).waitFor();
  await input.press("Enter");
  await sender.locator(".member-notify").waitFor();
  assert.equal(await input.inputValue(), "为什么差两笔？");
  await sender.goto(space);
  await api("PATCH", "messages/" + sources[0].id, { text: "原表更新", base_revision: 0 });
  await sender.goto(space + "c/" + conv.id);
  await sender.reload();
  await sender.locator(".member-notify").waitFor();
  await sender.locator(".quote-chip").filter({ hasText: "原表更新" }).waitFor();
  assert.equal(await sender.locator(".quote-chip").count(), 3);
  await button(sender, "发送").click();
  await sender.locator("#msg-4 .message-addressees").waitFor();
  const posted = (await api("GET", path + "/messages")).items.at(-1);
  assert.deepEqual(posted.quoted.map(q => q.seq), [1, 3, 2]);
  assert.deepEqual(posted.mentioned_members.map(u => u.username), [BOARD_MEMBER]);
  assert.deepEqual(posted.mention_token_ids, []);
  assert.equal(posted.work, null);
  const notice = p => p.locator(".member-notice").filter({ hasText: conv.title });
  await notice(pc).waitFor();
  await notice(phone).waitFor();
  console.log("Ordered sources, restored draft, explicit member and both notices passed");
  const other = await api("POST", path + "/messages", {
    text: "另一条待核对的记录", mention_user_ids: [posted.mentioned_members[0].user_id],
  });
  await notice(pc).filter({ hasText: "· 2" }).waitFor();
  await notice(phone).tap();
  const question = phone.locator("#msg-4");
  await question.locator(".message-addressees").waitFor();
  await notice(pc).filter({ hasText: "#" + other.seq }).waitFor();
  assert.equal(await question.locator(".msg-quote-item").count(), 1);
  await button(question, "另 2 条依据").tap();
  assert.equal(await question.locator(".msg-quote-item").count(), 3);
  assert(await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
  await notice(pc).click();
  await pc.locator("#msg-" + other.seq + ".highlight").waitFor();
  await notice(pc).waitFor({ state: "detached" });
  console.log("Phone read cleared only the exact notice, desktop read the other, mobile expansion passed", width);
  for (let i = 0; i < 13; i++) await api("POST", path + "/messages", { text: "对照明细 " + i });
  await phone.locator("#msg-18").waitFor();
  await question.evaluate(node => node.scrollIntoView({ block: "start" }));
  for (const seq of [3, 2, 1]) {
    const link = question.locator(".msg-quote-item").filter({ hasText: "#" + seq });
    const before = (await question.boundingBox()).y;
    await link.tap();
    await phone.locator("#msg-" + seq + ".highlight").waitFor();
    await button(phone, "返回消息 #4").tap();
    await phone.waitForTimeout(120);
    assert(Math.abs((await question.boundingBox()).y - before) < 4);
  }
  await api("PATCH", "messages/" + sources[1].id, { text: "汇总已修订", base_revision: 0 });
  await question.locator(".msg-quote-item").filter({ hasText: "汇总已修订" }).waitFor();
  // Wait for the batched SSE reconciliation before reloading. Navigating
  // mid-fetch makes WebKit report aborted reads as page errors.
  const reads = [path, path + "/messages"].map(endpoint => phone.waitForResponse(r =>
    new URL(r.url()).pathname === "/api/" + endpoint && r.status() === 200).then(r => r.finished()));
  await api("DELETE", "messages/" + sources[2].id);
  await question.locator(".msg-quote-item.deleted").waitFor();
  await Promise.all(reads);
  await phone.reload();
  await button(question, "另 2 条依据").tap();
  assert.equal(await question.locator(".msg-quote-item").filter({ hasText: "已编辑" }).count(), 2);
  assert.match(await question.innerText(), /原消息已删除/);
  assert.deepEqual(errors, []);
  console.log("All jumps, exact scroll return, live edit, deletion and reload passed");
} finally {
  try { await cleanup?.(); } finally { await Promise.all([desktop.close(), mobile.close()]); }
}

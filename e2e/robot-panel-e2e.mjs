// BASE_URL=http://127.0.0.1:5173 node e2e/robot-panel-e2e.mjs
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { conversation, list, mockApi, prefix } from './conversation-fixture.mjs';

const base = process.env.BASE_URL ?? 'http://127.0.0.1:5173';
const agent = { id: 'tok_panel', name: '复核助手', active: true, permissions: ['read', 'append_messages', 'upload_attachments', 'execute_work'] };
const ready = {
  export_id: 'exp_panel', status: 'ready', created_at: conversation.updated_at, expires_at: '2026-12-10T12:00:00Z',
  snapshot: { boundary: { max_seq_inclusive: 1 } }, counts: { messages: 1, attachments: 1 }, total_attachment_bytes: 128,
  archive: { size_bytes: 256, sha256: '0'.repeat(64) },
};

function gate() {
  let release;
  const promise = new Promise(resolve => { release = resolve; });
  return { promise, release };
}

async function check(browser, width, hasSummary) {
  const page = await browser.newPage({
    viewport: { width, height: 680 }, isMobile: true, hasTouch: true,
    locale: 'zh-CN', reducedMotion: 'reduce', serviceWorkers: 'block',
  });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.setDefaultTimeout(5000);
  const detail = gate();
  const exports = gate();
  let listAvailable = false;
  try {
    await mockApi(page, {
      '/api/conversations': list(hasSummary ? [conversation] : []),
      '/api/tokens': list([{ ...agent, conversations: [conversation] }]),
      [prefix + '/agent-access']: { tokens: [{ ...agent, has_access: true, via: 'explicit', removable: true, conversation_count: 1 }], claims: [] },
      [prefix + '/executors']: { executors: [{ ...agent, token_id: agent.id, has_access: true }] },
      [prefix + '/ingest-streams']: list([]), [prefix + '/invitations']: list([]), [prefix + '/share-links']: list([]),
    });
    await page.route('**' + prefix, async route => {
      await detail.promise;
      await route.fulfill({ json: conversation });
    });
    await page.route('**' + prefix + '/exports', async route => {
      await exports.promise;
      if (listAvailable) await route.fulfill({ json: list([ready]) });
      else await route.fulfill({ status: 503, json: { detail: '合成导出服务暂不可用' } });
    });
    await page.goto(base + '/#/c/' + conversation.id, { waitUntil: 'domcontentloaded' });
    const mobile = width <= 760;
    const opener = page.getByRole('button', { name: mobile ? '会话操作' : '导出 / 智能体', exact: true });
    async function openPanel() {
      await opener.click();
      if (mobile) await page.getByRole('menuitem', { name: '导出 / 智能体', exact: true }).click();
    }
    if (mobile) detail.release();
    const panel = page.getByRole(mobile ? 'dialog' : 'complementary', { name: '导出与智能体' });
    const close = panel.getByRole('button', { name: '关闭', exact: true });

    // Both requests are held while we open and close the inspector. Timers cannot accidentally satisfy this check.
    await openPanel();
    await panel.getByRole('heading', { name: '导出与智能体' }).waitFor();
    await close.click();
    await panel.waitFor({ state: 'detached' });
    assert.ok(await opener.evaluate(el => el === document.activeElement));

    const composer = page.getByRole('textbox', { name: '消息内容' });
    await composer.fill('@');
    await page.getByRole('option', { name: new RegExp(agent.name) }).waitFor();
    await composer.press('Enter');
    const assignee = page.getByText('派单给「' + agent.name + '」', { exact: true });
    await assignee.waitFor();
    const draft = '核对会议材料，再告诉我有哪几处改动。';
    await composer.fill(draft);

    await openPanel();
    await close.waitFor();
    detail.release();
    const snapshots = panel.locator('section').filter({ has: page.getByRole('heading', { name: '快照导出（ZIP）' }) });
    await panel.locator('summary').filter({hasText: '快照导出（ZIP）'}).click();
    await snapshots.getByRole('status').waitFor();
    assert.equal(await snapshots.getByText('尚无导出').count(), 0);
    await panel.getByRole('option', { name: new RegExp(agent.name) }).waitFor({ state: 'attached' });
    exports.release();
    const failure = snapshots.getByRole('alert');
    await failure.getByText(/合成导出服务暂不可用/).waitFor();
    assert.equal(await snapshots.getByText('尚无导出').count(), 0);
    listAvailable = true;
    await failure.getByRole('button', { name: '重试' }).click();
    await snapshots.getByRole('link', { name: /下载 ZIP/ }).waitFor();
    assert.equal(await failure.count(), 0);

    await close.click();
    await assignee.waitFor();
    assert.equal(await composer.inputValue(), draft);
    await openPanel();
    await panel.getByRole('link', { name: /下载 ZIP/ }).waitFor();
    await page.keyboard.press('Escape');
    await panel.waitFor({ state: 'detached' });
    assert.equal(await composer.inputValue(), draft);
    assert.deepEqual(errors, []);
  } finally {
    detail.release();
    exports.release();
    await page.close();
  }
}

for (const engine of [chromium, webkit]) {
  const browser = await engine.launch();
  try {
    for (const [width, hasSummary] of [[320, false], [484, true], [1280, false]]) {
      await check(browser, width, hasSummary);
      console.log(engine.name(), width, hasSummary ? 'sidebar summary' : 'direct link without summary', 'passed');
    }
  } finally {
    await browser.close();
  }
}

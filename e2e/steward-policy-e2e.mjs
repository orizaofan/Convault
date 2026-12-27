// Synthetic API responses. No agent receives a real assignment.
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { conversation, list, mockApi } from './conversation-fixture.mjs';

const base = process.env.BASE_URL ?? 'http://127.0.0.1:5173';
for (const [engine, width] of [[chromium, 1280], [webkit, 402], [webkit, 320]]) {
  const browser = await engine.launch();
  try {
    const page = await browser.newPage({viewport: {width, height: 850}, locale: 'zh-CN',
      isMobile: width < 500, hasTouch: width < 500, timezoneId: 'Asia/Singapore', serviceWorkers: 'block'});
    page.setDefaultTimeout(4500);
    const errors = [], writes = [];
    page.on('pageerror', e => errors.push(e.message));
    const agents = [{token_id: 'agent123', name: 'Reviewer'}];
    const personal = {executor: null, executor_candidates: agents, actions: {}, paused: true,
      conversations: [], interval_minutes: 1440, preferences: '保留我的偏好'};
    const space = {id: 7, name: 'Shared', role: 'owner', status: 'active', member_count: 2, max_members: 8};
    const shared = {items: [], agents, destinations: [conversation]};
    await mockApi(page, {
      '/api/spaces': list([space]), '/api/conversations': list([conversation]),
      '/api/steward/runs': {runs: []}, '/api/steward/proposals': {proposals: []},
      '/api/steward/memory': {notes: []}, '/api/steward/requests': {requests: []},
    });
    await page.route(/\/api\/(project-steward|schedules\/review|steward)(\?|$)/, async route => {
      const req = route.request(), path = new URL(req.url()).pathname;
      const isPersonal = path === '/api/steward';
      assert.equal(req.headers()['x-convault-space'], isPersonal ? undefined : '7');
      if (req.method() !== 'GET') {
        const body = req.postDataJSON();
        writes.push(body);
        if (!isPersonal) {
          if (req.method() === 'POST') shared.items = [{...body, id: 'review', enabled: true, executor: agents[0],
            conversation_title: 'Team reports', next_run_at: '2026-12-21T01:00:00Z'}];
          if (req.method() === 'PATCH') Object.assign(shared.items[0], body);
          if (req.method() === 'DELETE') shared.items = [];
        }
      }
      return route.fulfill({json: isPersonal ? personal : shared});
    });
    const click = (el, name) => el.getByRole('button', {name, exact: true}).click();
    const fits = async el => assert.ok(await el.evaluate(e => e.scrollWidth <= e.clientWidth + 1), 'overflow ' + width);
    await page.goto(base + '/#/settings/steward');
    const form = page.locator('.steward-config');
    await form.getByLabel('执行者').selectOption('agent123');
    const rule = form.getByPlaceholder('每周归档 60 天无新消息的会话');
    if (width < 500) assert.ok((await rule.boundingBox()).height >= 44);
    await rule.fill(await rule.getAttribute('placeholder'));
    await form.getByText(/管家将改为每周运行.*60/).waitFor();
    for (const bad of ['每周不要归档 60 天没有新消息的会话', '每天归档 6 天未活跃的会话', '每天归档 50 天未活跃的会话并删除附件']) {
      await rule.fill(bad);
      assert.equal(await form.getByText('应用到草稿').count(), 0);
      assert.ok(await form.getByText('保存并启用').isDisabled());
    }
    await rule.fill('Daily, archive conversations inactive for 7 days.');
    await form.getByText(/管家将改为每天运行/).waitFor();
    await rule.fill('每周将超过45天不活跃的会话归档');
    await click(form, '应用到草稿');
    await form.getByText(/超过 45 天没有新消息且没有待办/).waitFor();
    assert.deepEqual(writes, []);
    await fits(form);
    if (process.env.SHOTS_DIR) await form.screenshot({path: process.env.SHOTS_DIR + '/policy-' + width + '.png'});
    await Promise.all([page.waitForResponse(r => r.request().method() === 'PUT'), click(form, '保存并启用')]);
    assert.equal(writes[0].actions.cool_days, 45);
    assert.ok(writes[0].actions.cool);
    assert.equal(writes[0].interval_minutes, 10080);
    assert.equal(writes[0].preferences, personal.preferences);
    assert.equal(writes[0].grant_private, false);
    await page.goto(base + '/#/w/7/settings/steward');
    const project = page.locator('.project-steward');
    await project.locator('select').first().selectOption('agent123');
    await project.locator('select').nth(1).selectOption(conversation.id);
    assert.equal(await project.locator('select').last().inputValue(), 'weekly');
    await project.locator('select').last().selectOption('daily');
    await fits(project);
    if (process.env.SHOTS_DIR) await project.screenshot({path: process.env.SHOTS_DIR + '/project-' + width + '.png'});
    await click(project, '启用定期整理');
    await project.getByText('Team reports').waitFor();
    assert.equal(writes[1].cadence, 'daily');
    assert.equal(writes[1].timezone, 'Asia/Singapore');
    assert.equal(writes[1].conversation_id, conversation.id);
    await click(project, '暂停');
    await project.getByText('已暂停').waitFor();
    assert.ok(await project.getByText('立即派单').isDisabled());
    await click(project, '恢复');
    await project.getByText('暂停', {exact: true}).waitFor();
    await fits(project);
    await click(project, '移除计划');
    await click(page.getByRole('alertdialog'), '移除计划');
    await project.locator('select').first().waitFor();
    assert.deepEqual(errors, []);
    console.log('Steward policy passed', engine.name(), width);
  } finally {
    await browser.close();
  }
}

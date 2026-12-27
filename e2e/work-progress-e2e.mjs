// Synthetic tasks. Check the same record on the home page, card and open inspector.
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { conversation, conversationResponses, list, message, mockApi, prefix } from './conversation-fixture.mjs';

const base = process.env.BASE_URL ?? 'http://127.0.0.1:5173';
const stamp = message.created_at;
const conv = { ...conversation, title: '联合评审', attachment_count: 0 };
const executor = { token_id: 'tok_review', name: '数据分析员', has_webhook: true };
const path = '/api/work-items/wi_review';
const space = { id: 7, name: '产品协作组', role: 'member', status: 'active' };
const make = (code, status = 'pending', extra = {}) => ({
  work_item_id: 'wi_review', title: '核对各地区报名人数', conversation_id: conv.id, conversation_title: conv.title,
  executor, status, created_at: stamp, updated_at: stamp, action: 'follow',
  phase: { code, new_result: false, outstanding_inputs: 0, ...extra },
});
const owner = (id) => make('awaiting_agent_owner', 'pending', { owner_user_id: id });
const notify = ok => make('waiting_claim', 'pending', { wake_receipt: { ok, at: stamp } });
const running = code => make(code, 'in_progress', { claimed_at: stamp, heartbeat_at: stamp, attempt: 2 });
const cases = [
  [make('waiting_claim'), '待领取', /等待.*唤醒回执/, 1],
  [notify(true), '通知已送达 · 待领取', /已送达.*等待.*领取/, 1],
  [notify(false), '唤醒失败 · 待领取', /唤醒失败.*尚未领取/, 1],
  [make('waiting_executor', 'pending', {executor_presence:'connected'}), '已连接 · 待领取', /等待.*领取任务。是否接单由持有者决定/, 1],
  [make('waiting_executor', 'pending', {executor_presence:'connected',wake_receipt:{ok:false,at:stamp}}), '唤醒失败 · 待领取', /唤醒失败/, 1],
  [{...make('waiting_capability'), waiting:{code:'declined',reason:'缺少下周预测资料'}}, '执行者已拒单', /已拒单.*缺少下周预测资料/, 1],
  [make('waiting_capacity'), '名额已满 · 排队中', /等待空出执行名额/, 1],
  [running('running'), '已领取 · 进行中', /正在执行.*最近心跳/, 3],
  [running('stalled'), '可能已中断', /可能已中断.*重新领取/, 3],
  [owner(2), '待持有者放行', /持有者确认放行/, 1],
  [owner(1), '需要你放行', /等待你确认放行/, 1],
];
for (const [engine, width] of [[webkit, 320], [webkit, 402], [chromium, 1280]]) {
  const browser = await engine.launch();
  try {
    const page = await browser.newPage({viewport:{width,height:874},isMobile:width<500,hasTouch:width<500,
      locale:'zh-CN',reducedMotion:'no-preference',serviceWorkers:'block'});
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    const tasks = list([cases[0][0]]);
    const ov = { work_item: tasks.items[0], instructions: [], questions: [], results: [], materials: [],
      next_actions: [], not_yet_incorporated_seqs: [], runs: [], current_run: null, latest_result: null, relationships: [] };
    const inbox = { sections: [{ key: 'in_motion', items: tasks.items }], attention: 0 };
    await mockApi(page, {
      ...conversationResponses(conv, [{...message, text:'请按地区汇总报名数据，并核对合计。', attachments:[]}], []),
      '/api/conversations':list([conv]), '/api/spaces':list([space]), '/api/spaces/7':space,
      [prefix+'/work-items']:tasks, [prefix+'/schedules']:list([]), [prefix+'/executors']:{ executors: [executor] },
      [path]:ov, [path+'/traces']:list([]), '/api/work-items/continue':inbox,
    });
    const inspect = page.locator('.work-detail');
    const motion = scope => scope.locator('.task-orbit').evaluate(el => getComputedStyle(el).animationName);
    const refresh = () => page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    const assertFits = async scope => assert.ok(await scope.evaluate(el => el.scrollWidth <= el.clientWidth + 1),
      'content overflow at ' + width + 'px: ' + (await scope.innerText()).slice(0, 100));
    const shot = async name => {
      if (!process.env.SHOTS) return;
      await page.waitForTimeout(250);
      await page.screenshot({path: process.env.SHOTS + '/' + name + '-' + width + '.png'});
    };
    let traceReads = 0;
    page.on('request', r => { if (r.url().includes('/traces?')) traceReads++; });
    tasks.items[0] = ov.work_item = notify(true);
    await page.goto(base + '/#/w/7/');
    if (width < 500) await page.locator('.sidebar').getByRole('button',{name:'任务',exact:true}).click();
    const row = page.locator(width < 500 ? '.work-list .work-item-row' : '.return-view .work-item-row');
    await row.getByRole('img', {name:'通知已送达 · 待领取'}).waitFor();
    assert.equal(await row.locator('.task-orbit circle').count(), 1, 'a list row needs only one mark');
    await assertFits(row);
    await page.goto(base + '/#/w/7/c/' + conv.id);
    const card = page.locator('.work-strip .work-card');
    await card.getByRole('img', {name:'通知已送达 · 待领取'}).waitFor();
    await assertFits(card);
    const marker = await card.locator('.task-progress').boundingBox();
    const title = await card.locator('.work-card-title').boundingBox();
    assert.ok(marker.x >= title.x + title.width, 'the status sits after the title');
    assert.ok((await card.boundingBox()).height <= 44);
    assert.equal(await card.locator('.task-orbit circle').count(), 1);
    assert.equal(await motion(card), 'none', 'delivery alone does not mean execution');
    assert.equal(await card.locator('.task-progress.is-live').count(), 0);
    const notifiedDot = await card.locator('.task-orbit circle').boundingBox();
    assert.equal(await card.locator('.task-orbit [pathLength]').count(), 0);
    assert.equal(await card.locator('.task-progress').evaluate(el => el.querySelector('.sr-only').offsetWidth), 1);
    await shot('unclaimed');
    assert.equal(traceReads, 0, 'lists must not fetch individual traces');
    await card.click();
    const trigger = inspect.locator('.progress-trigger');
    const info = inspect.locator('.work-status-card');
    await trigger.getByRole('img',{name:'通知已送达 · 待领取'}).waitFor();
    for (const [item, label, description, step] of cases) {
      tasks.items[0] = ov.work_item = item;
      await refresh();
      const ring = trigger.getByRole('img',{name:label,exact:true});
      await ring.waitFor();
      assert.equal(await trigger.getAttribute('aria-expanded'), 'false');
      assert.equal(await info.isVisible(), false);
      assert.equal(await ring.getAttribute('data-stage'), String(step));
      assert.equal(await ring.locator('svg.task-orbit').count(), 1);
      assert.equal(await motion(ring), item.phase.code === 'running' ? 'cv-spin' : 'none', item.phase.code);
      assert.equal(await ring.locator('text').count(), 0);
      assert.equal(await ring.locator('.character').count(), 0);
      if (item.waiting?.code === 'declined') {
        assert.match(await inspect.innerText(), description, 'reason visible before expanding progress');
      }
      if (item.phase.code === 'stalled') assert.equal(await ring.getAttribute('data-symbol'), 'error');
      if (item.phase.owner_user_id === 1) assert.equal(await ring.getAttribute('data-symbol'), 'pause');
      if (item.phase.code === 'waiting_claim') {
        const receipt = item.phase.wake_receipt;
        assert.equal(await ring.getAttribute('data-symbol'), !receipt ? 'hollow' : receipt.ok ? 'dot' : 'error');
      }
      if (['running', 'waiting_capacity'].includes(item.phase.code)) {
        assert.equal(await ring.locator('circle[pathLength]').count(), 1, 'only the inspector shows the milestone arc');
      }
      assert.equal(await inspect.getByRole('button',{name:'放行执行'}).count(), item.phase.owner_user_id === 1 ? 1 : 0);
      await assertFits(inspect.locator('.work-title-row'));
      if (['running','stalled','waiting_capacity'].includes(item.phase.code)) {
        await shot(item.phase.code);
        if (process.env.SHOTS && width === 402) {
          await inspect.locator('.work-title-row').screenshot({path:process.env.SHOTS + '/head-' + item.phase.code + '.png'});
        }
      }
      if (item.phase.owner_user_id === 1) await shot('approval');
      if (width < 500) await trigger.tap();
      else await trigger.press('Enter');
      await inspect.locator('.work-now').filter({hasText:description}).waitFor();
      await assertFits(info);
      if (item.phase.code === 'running') await shot('expanded');
      if (width < 500) await trigger.tap();
      else await trigger.press('Escape');
      await trigger.waitFor();
      assert.equal(await info.isVisible(), false);
    }
    await page.getByRole('button', {name:'关闭任务面板', exact:true}).click();
    tasks.items[0] = ov.work_item = running('running');
    await refresh();
    const bubble = page.locator('.live-work-bubble');
    await bubble.locator('svg.character[data-state="orbit"]').waitFor();
    assert.match(await bubble.getAttribute('aria-label'), /进行中的任务/);
    assert.equal(await bubble.locator('.task-orbit').count(), 0, 'do not repeat the status beside the live agent');
    await card.getByRole('img', { name:'已领取 · 进行中' }).waitFor();
    const badge = card.locator('.task-progress.is-live');
    assert.equal(await badge.innerText(), '进行中');
    await assertFits(badge);
    assert.ok((await card.boundingBox()).height <= 44);
    assert.equal(await motion(card), 'task-breathe');
    await page.emulateMedia({reducedMotion:'reduce'});
    assert.equal(await motion(card), 'none');
    await page.emulateMedia({reducedMotion:'no-preference'});
    assert.equal(await card.locator('.task-orbit circle').count(), 1);
    const runningDot = await card.locator('.task-orbit circle').boundingBox();
    assert.ok(runningDot.width > notifiedDot.width && runningDot.width <= 8, 'distinguish delivery from running without colour');
    await bubble.getByText('已签收，等待首条进展').waitFor();
    const report = async text => {
      tasks.items[0] = ov.work_item = { ...running('running'), excerpt: {kind:'progress', text} };
      await refresh();
      await bubble.getByText(text, {exact:true}).waitFor();
      assert.equal(await bubble.count(), 1);
      await assertFits(bubble);
      await assertFits(page.locator('.live-work-stack'));
    };
    await report('正在核对各地区的报名人数'.repeat(10));
    const note = '正在生成各地区报名汇总表';
    await report(note);
    assert.equal(await bubble.innerText(), note);
    assert.ok((await bubble.boundingBox()).height <= 44);
    await assertFits(card);
    await shot('chat');
    await bubble.click();
    await trigger.getByRole('img', { name:'已领取 · 进行中' }).waitFor();
    assert.equal(await trigger.locator('.is-live').count(), 0, 'keep the detail ring compact');
    assert.equal(await motion(trigger), 'cv-spin');
    await page.emulateMedia({reducedMotion:'reduce'});
    assert.equal(await motion(trigger), 'none');
    await page.emulateMedia({reducedMotion:'no-preference'});
    assert.equal(await info.isVisible(), false);
    await inspect.getByText(note, {exact:true}).waitFor();
    tasks.items[0] = ov.work_item = make('delivered','completed');
    await refresh();
    await trigger.getByRole('img', { name:'已交付' }).waitFor();
    await bubble.waitFor({state:'detached'});
    assert.equal(await inspect.getByText(note, {exact:true}).count(), 0);
    assert.equal(await trigger.locator('.task-progress').getAttribute('data-stage'), '4');
    assert.equal(await info.isVisible(), false);
    assert.equal(await trigger.locator('.task-progress').getAttribute('data-symbol'), 'check');
    assert.equal(await motion(trigger), 'none');
    const avatarFilter = () => inspect.locator('.work-title-row .character').evaluate(el => getComputedStyle(el).filter);
    assert.equal(await avatarFilter(), "none", "automatic colours must also stay unfiltered");
    // Explicit agent colours should look the same in the task header and in chat.
    await page.evaluate(id => localStorage.setItem('convault.appearance.u1',
      JSON.stringify({agentColors:{[id]:'#516e99'}})), executor.token_id);
    tasks.items[0] = ov.work_item = { ...owner(1), title: '核对各地区报名人数与汇总明细'.repeat(4) };
    space.role = 'viewer';
    await page.goto('about:blank');
    await page.goto(base + '/#/w/7/c/' + conv.id + '/w/wi_review');
    await trigger.getByRole('img',{ name:'待持有者放行' }).waitFor();
    assert.equal(await avatarFilter(), 'none');
    await assertFits(inspect.locator('.work-title-row'));
    assert.equal(await inspect.getByRole('button',{ name:'放行执行' }).count(), 0);
    await trigger.click();
    await info.waitFor();
    assert.doesNotMatch(await inspect.innerText(), /你确认放行|需要你放行/);
    space.role = 'member';
    assert.deepEqual(errors, []);
    console.log('PASS',engine.name(),width,'delivery, claim, capacity, interruption, owner, peer and viewer');
  } finally { await browser.close(); }
}

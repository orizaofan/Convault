// Real controls, synthetic conversations. No credentials, dispatch or live API calls.
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { conversation, conversationResponses, list, message, mockApi, prefix } from './conversation-fixture.mjs';

const base = process.env.BASE_URL ?? 'http://127.0.0.1:5173';
const conv = { ...conversation, title: '产品发布计划', attachment_count: 0, attachment_bytes: 0 };
const work = ['核对发布清单', '准备更新说明'].map((title, index) => ({
  work_item_id: 'work_' + index, conversation_id: conv.id, conversation_title: conv.title,
  title, created_at: message.created_at, updated_at: message.created_at, status: 'in_progress',
  excerpt: { kind: 'progress', text: index ? '正在整理本周更新' : '正在核对版本号' },
  phase: { code: 'running' }, executor: { name: index ? 'Muse' : 'Dot', token_id: 't' + index },
}));
const responses = conversationResponses(conv, [{
  ...message, text: '请并行检查本周的发布内容。', attachments: [],
  source: { kind: 'agent', token_id: work[0].executor.token_id, sender: { token_name: work[0].executor.name } },
}], []);
responses[prefix + '/work-items'] = list(work);
responses['/api/conversations'] = list([conv]);
responses['/api/work-items/continue'] = { sections: [{ key: 'in_motion', items: work }], attention: 0 };
const graph = responses[prefix + '/topology'];
Object.assign(graph.counts, { executing_machines: 2, callable_machines: 2, total_groups: 3, open_groups: 2 });
graph.machines = work.map(w => ({...w.executor, state:'executing', role_kind:'executor', has_access:true,
  assignable_by_you:true, presence:'polling', running_here:1, running_elsewhere:0, max_concurrent:1, capabilities:[] }));
graph.task_groups = work.map(w => ({ group_id:w.work_item_id, title:w.title, open:true, dominant_status:w.status,
  executing_machine_count:1, total_branch_count:1, branches:[w], links:[] }));

async function avatarFill(container) {
  // WebKit can report the old SVG fill until the frame after the colour variable changes.
  const body = container.locator('svg.character > rect');
  const { fill, filter } = await body.evaluate(async el => {
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return { fill: getComputedStyle(el).fill, filter: getComputedStyle(el.closest('svg.character')).filter };
  });
  assert.equal(filter, 'none', 'task avatars must not tint the identity colour');
  return fill;
}

async function aligned(group) {
  await group.page().waitForFunction(el => {
    const style = getComputedStyle(el, '::before');
    const button = el.querySelector('button[aria-pressed="true"]');
    return button && style.transform !== 'none' &&
      Math.abs(new DOMMatrix(style.transform).m41 - button.offsetLeft) < 1 &&
      Math.abs(parseFloat(style.width) - button.offsetWidth) < 1;
  }, await group.elementHandle());
}

graph.task_groups.push({ group_id:'done', title:'整理版本记录', open:false, dominant_status:'completed',
  executing_machine_count:0, total_branch_count:1, branches:[{...work[0], work_item_id:'done',
    status:'completed', phase:{code:'delivered'}}], links:[] });

for (const [engine, width, reduce, mode, locale = 'zh-CN', colorScheme = 'light'] of [
  [chromium, 1280, false, 'full'], [webkit, 1280, true, 'full'],
  [webkit, 402, false, 'full'], [chromium, 402, false, 'off'], [chromium, 402, false, 'reduced'],
  [webkit, 320, false, 'full', 'en-US', 'dark'],
]) {
  const browser = await engine.launch();
  try {
    const mobile = width < 500;
    const page = await browser.newPage({ viewport:{width, height:874}, hasTouch:mobile, locale, colorScheme,
      reducedMotion:reduce ? 'reduce' : 'no-preference', serviceWorkers:'block' });
    page.setDefaultTimeout(6000);
    const errors = [];
    page.on('pageerror', e => errors.push(String(e)));
    await page.addInitScript(m => localStorage.setItem('convault.appearance.u1', JSON.stringify({motion:m})), mode);
    await mockApi(page, responses);
    await page.goto(base + '/#/' + (mobile ? '' : 'c/' + conv.id));
    const tabs = page.locator('.list-tabs');
    await tabs.waitFor();
    await aligned(tabs);
    const slow = !reduce && mode === 'full';
    const duration = await tabs.evaluate(el => parseFloat(getComputedStyle(el, '::before').transitionDuration));
    assert.equal(duration > 0.01, slow);
    // Pause the real CSS transition halfway so the assertion doesn't depend on frame timing.
    if (engine === chromium && slow) {
      const midway = await tabs.evaluate(el => {
        const [first, last] = el.querySelectorAll('button');
        last.click();
        return new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => {
          const slide = el.getAnimations({subtree:true}).find(a => a.transitionProperty === 'transform');
          if (!slide) return resolve(false);
          slide.pause();
          slide.currentTime = slide.effect.getTiming().duration / 2;
          const x = new DOMMatrix(getComputedStyle(el, '::before').transform).m41;
          slide.play();
          resolve(x > first.offsetLeft && x < last.offsetLeft);
        })));
      });
      assert.ok(midway, 'selection travels between buttons');
    } else await tabs.getByRole('button').last().click();
    await aligned(tabs);
    const sidebarFill = await avatarFill(page.locator('.sidebar .work-item-row').filter({ hasText: work[0].title }));
    await tabs.evaluate(el => {
      const [left, right] = el.querySelectorAll('button');
      left.click(); right.click(); left.click();
    });
    await aligned(tabs);
    if (mobile) await page.locator('.conv-item').first().click();
    await page.locator('.live-work-bubble').nth(1).waitFor();
    for (const item of work) {
      const activity = page.locator('.live-work-bubble').filter({hasText:item.title});
      assert.deepEqual(await activity.locator('bdi').allTextContents(), [item.title, item.excerpt.text]);
    }
    const chatFill = await avatarFill(page.locator('#msg-1'));
    assert.equal(sidebarFill, chatFill, 'running task matches the same agent in chat');
    assert.equal(await avatarFill(page.locator('.work-card').filter({ hasText: work[0].title })), chatFill);
    assert.equal(await avatarFill(page.locator('.live-work-bubble').filter({ hasText: work[0].title })), chatFill);
    if (process.env.SHOTS && mode === 'full' && !reduce) {
      await page.screenshot({path: process.env.SHOTS + '/parallel-' + width + '.png'});
    }
    const marks = page.locator('.work-strip .task-orbit');
    assert.deepEqual(await marks.evaluateAll(els => els.map(el => getComputedStyle(el).animationName)),
      Array(mobile ? 1 : 2).fill(slow ? 'task-breathe' : 'none'));
    const badges = page.locator('.work-strip .task-progress.is-live');
    assert.deepEqual(await badges.allInnerTexts(), Array(mobile ? 1 : 2).fill(locale === 'en-US' ? 'In progress' : '进行中'));
    assert.ok(await badges.evaluateAll(els => els.every(el => {
      const card = el.closest('.work-card');
      return card.scrollWidth <= card.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1;
    })), 'running labels fit beside the task titles');
    const editor = page.locator('.composer-box textarea');
    await editor.fill('保留这份草稿');
    assert.equal(await page.locator('button.send').isEnabled(), true);
    if (!mobile) {
      const view = page.locator('.conv-view-switch');
      await aligned(view);
      await view.getByRole('button').last().click();
      await aligned(view);
      const filter = page.locator('.topo-seg.sliding-group');
      await filter.waitFor();
      const machine = page.locator('.topo-machine-node').filter({ hasText: work[0].executor.name });
      assert.equal(await avatarFill(machine), chatFill, 'DAG and chat use the same agent colour');
      const done = page.locator('.topo-group-node').filter({ hasText:'整理版本记录' });
      assert.equal(await done.count(), 0);
      await filter.getByRole('button').last().click();
      await done.waitFor();
      await aligned(filter);
      await view.getByRole('button').first().click();
      await aligned(view);
      assert.equal(await editor.inputValue(), '保留这份草稿');
    }
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1), false);
    assert.deepEqual(errors, []);
    console.log('PASS', engine.name(), width, reduce, mode);
  } finally { await browser.close(); }
}

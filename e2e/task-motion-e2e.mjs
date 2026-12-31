// A task whose state changes glides to its new group, is marked once, and rests. Synthetic data, no backend.
//   BASE_URL=http://127.0.0.1:5173 node task-motion-e2e.mjs
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { conversation, conversationResponses, list, message, mockApi, prefix } from './conversation-fixture.mjs';

const base = process.env.BASE_URL ?? 'http://127.0.0.1:5173';
const conv = { ...conversation, title: '短片发布准备' };
const work = (id, title, status, code) => ({
  work_item_id: id, conversation_id: conv.id, conversation_title: conv.title, title, status, phase: { code },
  created_at: message.created_at, updated_at: message.created_at, executor: { name: '剪辑助手', token_id: 'tok_' + id },
});
const before = [work('w1', '排版片尾字幕', 'in_progress', 'running'), work('w2', '选择封面', 'in_progress', 'running'), work('w3', '整理要点', 'completed', 'delivered')];
const after = [before[0], work('w2', '选择封面', 'waiting_for_user', 'needs_answer'), before[2]];
const sections = items => ({ attention: 0, sections: [
  { key: 'needs_you', items: items.filter(w => w.status === 'waiting_for_user') },
  { key: 'in_motion', items: items.filter(w => w.status === 'in_progress') },
  { key: 'recent', items: items.filter(w => w.status === 'completed') },
] });

// Records what each row animates; the finished state is checked separately.
const record = () => {
  window.moves = [];
  const animate = Element.prototype.animate;
  Element.prototype.animate = function (frames, options) {
    const row = this.closest('[data-motion-id]');
    // Continuous avatar animation is independent of row movement and status highlights.
    if (row && (this === row || this.matches('.task-progress'))) window.moves.push({ id: row.dataset.motionId, mark: this !== row, props: Object.keys(frames[0]) });
    return animate.call(this, frames, options);
  };
};

for (const engine of [chromium, webkit]) {
  const browser = await engine.launch();
  try {
    for (const [width, motion, reduced] of [[1280, 'full', false], [402, 'full', false], [1280, 'off', false], [402, 'full', true]]) {
      for (const place of ['panel', 'list']) {
        const page = await browser.newPage({ viewport: { width, height: 874 }, hasTouch: width < 500, isMobile: width < 500,
          locale: 'zh-CN', serviceWorkers: 'block', reducedMotion: reduced ? 'reduce' : 'no-preference' });
        page.setDefaultTimeout(8000);
        const errors = [];
        page.on('pageerror', e => errors.push(e.message));
        await page.addInitScript(m => localStorage.setItem('convault.appearance.u1', JSON.stringify({ motion: m })), motion);
        await page.addInitScript(record);
        const now = { items: before };
        await mockApi(page, { ...conversationResponses(conv, [message], []), '/api/conversations': list([conv]), [prefix + '/schedules']: list([]) });
        await page.route('**/api/work-items/continue*', r => r.fulfill({ json: sections(now.items) }));
        await page.route('**' + prefix + '/work-items*', r => r.fulfill({ json: list(now.items) }));
        await page.goto(base + '/#/' + (place === 'panel' ? 'c/' + conv.id : ''));
        if (place === 'panel') {
          await page.locator('.work-toggle').click();
          const back = page.getByRole('button', { name: '返回任务列表' });
          if (await back.isVisible()) await back.click();
        } else await page.locator('.list-tabs').getByRole('button', { name: '任务' }).click();
        const box = page.locator(place === 'panel' ? '.work-panel' : '.sidebar');
        const row = id => box.locator(`[data-motion-id="${id}"]`);
        await row('w2').waitFor();
        await page.waitForTimeout(300);
        assert.deepEqual(await page.evaluate(() => window.moves), [], 'opening a list must not move its rows');
        now.items = after;
        await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
        const group = place === 'panel' ? 'attention' : 'needs_you';
        await box.locator(`[data-section="${group}"] [data-motion-id="w2"][data-motion-state="等你回答"]`).waitFor();
        await page.evaluate(() => Promise.all(document.getAnimations().filter(a => a.effect.getTiming().iterations !== Infinity).map(a => a.finished.catch(() => {}))));
        // The home page beside the sidebar shows the same tasks, so ask only whether each kind happened.
        const moves = await page.evaluate(() => window.moves);
        const did = (id, prop, mark = false) => moves.some(m => m.id === id && m.mark === mark && m.props.includes(prop));
        if (motion === 'full' && !reduced) {
          assert.ok(did('w2', 'translate') && did('w2', 'backgroundColor') && did('w2', 'scale', true), 'changed task moves and is marked: ' + JSON.stringify(moves));
          assert.ok(!did('w3', 'backgroundColor') && !did('w1', 'backgroundColor'), 'unchanged tasks are not marked');
        } else assert.deepEqual(moves, []);
        assert.ok((await row('w2').boundingBox()).y < (await row('w1').boundingBox()).y);
        assert.deepEqual(errors, []);
        if (process.env.SHOTS_DIR) await page.screenshot({ path: `${process.env.SHOTS_DIR}/motion-${place}-${width}.png` });
        await page.close();
      }
      console.log('PASS', engine.name(), width, motion, reduced ? 'reduced' : '');
    }
  } finally { await browser.close(); }
}

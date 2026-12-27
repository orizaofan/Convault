// Synthetic events against the production UI, including mobile WebKit.
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { conversation, conversationResponses, list, message, mockApi, prefix } from './conversation-fixture.mjs';

const base = process.env.BASE_URL ?? 'http://127.0.0.1:5173';
const msgs = Array.from({ length: 30 }, (_, i) => ({
  ...message, attachments: [], id: 'm'+(i+1), seq: i+1, text: '第 '+(i+1)+' 条，核对项目第三版统计表。',
  source: { kind: 'agent', token_id: 'agent8', sender: { token_name: 'Dot' } },
}));
const conv = { ...conversation, last_seq: 30, message_count: 30, title: '项目复核' };
const settle = page => page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
const position = el => {
  const top = el.getBoundingClientRect().top;
  const row = [...el.querySelectorAll('[data-msg-id]')].find(x => x.getBoundingClientRect().bottom > top + 1);
  return { id: row?.id, offset: row?.getBoundingClientRect().top - top, gap: el.scrollHeight - el.scrollTop - el.clientHeight };
};
for (const [engine, width] of [[chromium, 1440], [chromium, 320], [webkit, 402], [webkit, 320]]) {
  const browser = await engine.launch();
  try {
    const phone = width < 500;
    const page = await browser.newPage({ viewport: {width, height: 800}, isMobile: phone, hasTouch: phone,
      locale: 'zh-CN', serviceWorkers: 'block' });
    page.setDefaultTimeout(6500);
    const errors = [];
    page.on('pageerror', err => errors.push(err.message));
    await page.addInitScript(id => {
      window.EventSource = class extends EventTarget {
        constructor() {
          super();
          window.emit = (kind = 'message', action = kind === 'work' ? 'claimed' : 'posted') => this.dispatchEvent(new MessageEvent('change',
            { data: JSON.stringify({kind, action, conversation_id:id}) }));
          queueMicrotask(() => this.onopen?.());
        }
        close() {}
      };
    }, conv.id);
    const data = conversationResponses(conv, msgs, []);
    await mockApi(page, {...data, '/api/conversations':list([conv]), [prefix+'/work-items']:list([]), [prefix+'/schedules']:list([])});
    const tasks = [];
    await page.route('**'+prefix+'/work-items', route => route.fulfill({json:list(tasks)}));
    let seq = 30;
    await page.route('**/messages?after_seq=*', route => {
      const n = Number(new URL(route.request().url()).searchParams.get('after_seq'));
      const items = n < seq ? [{...msgs[0], id:'m'+seq, seq, text:'本轮结果\n'+'• 新增一条项目校验记录。\n'.repeat(12)}] : [];
      return route.fulfill({json:{items,has_more:false}});
    });
    await page.goto(base+'/#/c/'+conv.id);
    await page.locator('#msg-30').waitFor();
    const stream = page.locator('.stream');
    const pill = page.locator('button.scroll-bottom-btn');
    async function append() {
      seq++;
      await page.evaluate(() => window.emit());
      await page.locator('#msg-'+seq).waitFor();
      await settle(page);
    }
    for (const gap of [0, 80, 160]) {
      await stream.evaluate((el, n) => { el.scrollTop = el.scrollHeight - el.clientHeight - n; }, gap);
      await settle(page);
      const before = await stream.evaluate(position);
      assert.ok(Math.abs(before.gap-gap) <= 4);
      const check = async () => {
        await settle(page);
        const now = await stream.evaluate(position);
        if (!gap) assert.ok(Math.abs(now.gap) <= 4, 'follow bottom');
        else {
          assert.equal(now.id, before.id);
          assert.ok(Math.abs(now.offset - before.offset) <= 4, JSON.stringify({before, now}));
        }
      };
      await append();
      await check();
      if (gap) {
        await append();
        await check();
        assert.equal(await pill.count(), 1);
        if (phone) {
          const box = await pill.boundingBox();
          const area = await stream.boundingBox();
          assert.ok(box.y >= area.y + area.height - 1 && box.height >= 44, 'jump action clears the reading area');
        }
        assert.match(await pill.innerText(), /2 条新消息/);
      }
      if (gap === 80) {
        tasks.push({work_item_id:'wi_running', conversation_id:conv.id, title:'核对统计表', status:'in_progress',
          executor:{token_id:'agent8',name:'Dot'}, phase:{code:'running'}, updated_at:message.created_at, created_at:message.created_at});
        await page.evaluate(() => window.emit('work'));
        await page.locator('.live-work-bubble').waitFor();
        await check();
        const text = '正在核对统计表的合计';
        tasks[0].excerpt = {kind:'progress', text};
        await page.evaluate(() => window.emit('work', 'progress'));
        await page.locator('.live-work-bubble').getByText(text).waitFor();
        assert.match(await pill.innerText(), /2 条新消息/);
        await check();
        tasks[0] = {...tasks[0], status:'completed', phase:{code:'delivered'}};
        await page.evaluate(() => window.emit('work'));
        await page.locator('.live-work-bubble').waitFor({state:'detached'});
        await check();
      }
      // Reproduce a late intrinsic image size above the current passage.
      await page.locator('#msg-2').evaluate(node => { node.style.minHeight = '380px'; });
      await check();
      await page.locator('#msg-2').evaluate(node => { node.style.minHeight = ''; });
      await check();
      await page.setViewportSize({width, height: 510});
      await check();
      await page.setViewportSize({width, height: 800});
      await check();
      if (gap === 80) await pill.click();
      if (gap === 160) await stream.evaluate(el => { el.scrollTop = el.scrollHeight; });
      await pill.waitFor({state:'hidden'});
      assert.ok(Math.abs((await stream.evaluate(position)).gap) <= 4);
    }
    await append();
    assert.ok(Math.abs((await stream.evaluate(position)).gap) <= 4);
    assert.deepEqual(errors, []);
    console.log('PASS',engine.name(), width, 'bottom, 80/160px, long replies, resize, resume');
  } finally { await browser.close(); }
}

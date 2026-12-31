// Visit a conversation with two deliveries. Only the version actually read in chat is consumed.
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { conversation, conversationResponses, list, message, mockApi, prefix } from './conversation-fixture.mjs';

const base = process.env.BASE_URL ?? 'http://127.0.0.1:5173';
for (const [engine, width] of [[chromium, 1280], [webkit, 390], [webkit, 320]]) {
  const browser = await engine.launch();
  try {
    const phone = width < 500;
    const page = await browser.newPage({ viewport: {width, height: 720}, locale: 'zh-CN',
      isMobile: phone, hasTouch: phone, reducedMotion: 'reduce', serviceWorkers: 'block' });
    page.setDefaultTimeout(6000);
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    const conv = { ...conversation, title: '结果已读', last_seq: 40, message_count: 40, attachment_count: 0 };
    const messages = Array.from({length:40}, (_, i) => ({
      ...message, id: 'm'+(i+1), seq: i+1, attachments: [], text: '讨论记录 '+(i+1),
    }));
    const items = [1,40].map(seq => {
      const id = 'wi_'+seq;
      const m = messages[seq-1];
      Object.assign(m, { text: '交付 '+seq, source: { kind: 'agent', token_id:'worker', sender:{token_name:'助理'} },
        work: {kind:'result',work_item_id:id,material_ids:[],round:1} });
      return { work_item_id:id, conversation_id:conv.id, conversation_title:conv.title, title:'任务 '+seq,
        status:'completed', latest_result_message_id:m.id, created_at:m.created_at, updated_at:m.created_at,
        outstanding_inputs:0, phase:{code:'result_new',new_result:true,outstanding_inputs:0} };
    });
    const inbox = { sections: [{key:'new_results',items}], attention:0 };
    await mockApi(page, {
      ...conversationResponses(conv,messages,[]), '/api/conversations':list([conv]),
      [prefix+'/work-items']:list(items), [prefix+'/schedules']:list([]), '/api/work-items/continue':inbox,
    });
    const reads = [];
    await page.route('**/api/work-items/*/seen', async route => {
      const result = route.request().postDataJSON().result_message_id;
      const item = items.find(i => i.latest_result_message_id === result);
      assert.ok(item && route.request().url().endsWith('/'+item.work_item_id+'/seen'));
      reads.push(result);
      item.phase = {...item.phase,code:'delivered',new_result:false};
      inbox.sections = ['new_results','recent'].map(key => ({ key,
        items: items.filter(i => i.phase.new_result === (key === 'new_results')) }));
      await route.fulfill({json:item});
    });
    const row = page.locator('.sidebar a[href="#/c/'+conv.id+'"]');
    const check = row.locator('.conv-work-pill [data-symbol="check"]');
    await page.goto(base+'/#/');
    await check.waitFor();
    await row.click();
    await page.locator('#msg-40').waitFor();
    await page.waitForFunction(() => !document.querySelector('.sidebar .conv-work-pill.result'));
    await page.waitForTimeout(750);
    assert.deepEqual(reads,['m40'], 'only visible delivery should be read');
    await page.goto(base+'/#/');
    await page.reload();
    await row.waitFor();
    const tabs = page.locator('.sidebar .list-tabs');
    await tabs.getByRole('button',{name:'任务',exact:true}).click();
    const unread = page.locator('.sidebar .work-item-row').filter({hasText:'任务 1'});
    await unread.locator('[data-symbol="check"]').waitFor();
    await unread.locator('.row-unread').waitFor();
    await tabs.getByRole('button',{name:'会话',exact:true}).click();
    await row.waitFor();
    assert.equal(await check.count(),0,'a visit clears the conversation notice but keeps offscreen tasks unread');
    await row.click();
    await page.locator('#msg-1').scrollIntoViewIfNeeded();
    await page.waitForTimeout(750);
    assert.deepEqual(reads,['m40','m1']);
    await page.locator('.work-toggle').click();
    await page.locator('.work-row[data-work-id="wi_1"]').waitFor();
    assert.equal(await page.locator('.work-row .task-progress').count(),0);
    await page.goto(base+'/#/');
    await row.waitFor();
    Object.assign(items[1], {latest_result_message_id:'next-round',phase:{code:'result_new',new_result:true,outstanding_inputs:0}});
    inbox.sections = [{key:'new_results',items:[items[1]]}];
    await page.reload();
    await check.waitFor();
    assert.deepEqual(errors,[]);
    console.log('PASS',engine.name(),width,'visit, visible result, offscreen history, reload, task list, new round');
  } finally { await browser.close(); }
}

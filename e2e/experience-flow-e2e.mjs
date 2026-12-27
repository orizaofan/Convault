// Local frontend with synthetic failures, task questions and two participants.
import assert from 'node:assert/strict';
import { webkit, chromium } from 'playwright';
import { draftIs, mockApi, conversation, conversationResponses, list, message, prefix } from './conversation-fixture.mjs';

const base = process.env.BASE_URL || 'http://localhost:56123';
const chat = base + '/#/c/' + conversation.id;
const title = '联合评审上线方案';
const agents = ['数据分析员', '产品评审员'].map((name, i) => ({
  token_id: 'bot' + i, name, permissions: ['read', 'execute_work'], has_access: true, has_webhook: true,
}));
const question = { ...message, seq: 2, id: 'ask', text: '是否需要分地区统计？', attachments: [],
  source: { kind: 'agent', token_id: 'bot0' }, work: { kind: 'question', work_item_id: 'task' } };
const task = { work_item_id: 'task', conversation_id: conversation.id, title, executor: agents[0],
  status: 'waiting_for_user', created_at: message.created_at, updated_at: message.created_at };
const overview = { work_item: task, open_question: { message_id: 'ask', seq: 2, text: question.text } };
const button = (p, name) => p.getByRole('button', {name, exact:true});
for (const [engine,width] of [[webkit,320],[webkit,402],[chromium,1280]]) {
  const browser = await engine.launch();
  try {
    const page = await browser.newPage({viewport:{width,height:874}, isMobile:width<500,
      hasTouch:width<500, locale:'zh-CN', serviceWorkers:'block'});
    page.setDefaultTimeout(7500);
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    const conv = {...conversation, title, last_seq:2, message_count:2};
    const space = {id:7, role:'member', name:'研发协作组', status:'active'};
    await mockApi(page, {...conversationResponses(conv,[{...message,text:'上线前核对本周数据',attachments:[]},question],[]),
      '/api/conversations':list([conv]), '/api/spaces':list([space]), '/api/spaces/7':space,
      [prefix+'/schedules']:list([]), [prefix+'/work-items']:list([task]), '/api/work-items/task':overview});
    let offline = true;
    await page.route('**/api/work-items/continue', r=>offline ? r.fulfill({status:503,json:{detail:'offline'}}) : r.fallback());
    await page.route('**/api/conversations?*', r=>offline ? r.fulfill({status:503,json:{detail:'offline'}}) : r.fallback());
    await page.goto(base+'/#/');
    const sidebar = page.locator('.sidebar');
    await button(sidebar,'重试').waitFor();
    offline=false;
    await button(sidebar,'重试').click();
    await sidebar.locator('.conv-item').waitFor();
    if (width>500) {
      await button(page.locator('main'),'重试').click();
      await page.locator('main [role=alert]').waitFor({state:'detached'});
    }
    // Slower task data: a cancelled reply must not claim the restored draft when the open question loads late.
    if (width>500) await page.route(/\/api\/.*(work-items|executors)/, async r=>{
      await new Promise(done=>setTimeout(done,150));
      return r.fallback();
    });
    let failed = true;
    await page.route('**'+prefix+'/executors', r=>r.fulfill(failed
      ? {status:503,json:{detail:'unavailable'}} : {json:{executors:agents}}));
    await page.goto(chat);
    const input=page.locator('.composer-box textarea');
    const goal='分别核对本周数据与用户反馈，汇总上线建议';
    await input.fill(goal);
    if (width < 500) assert.ok(await input.evaluate(el=>el.clientWidth>innerWidth*0.8));
    assert.equal(await page.locator('#msg-2 .msg-fold-toggle').count(),0);
    await page.keyboard.insertText('@');
    const menu=page.locator('.mention-menu');
    await menu.getByRole('alert').waitFor();
    assert.equal(await menu.getByRole('link').count(),0);
    failed=false;
    await button(menu,'重试').click();
    await menu.getByRole('option').first().waitFor();
    assert.ok(await menu.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
    if (process.env.SHOTS_DIR) await page.screenshot({path:process.env.SHOTS_DIR+'/assign-'+width+'.png'});
    await button(menu,'多人协作').click();
    const form=page.locator('.work-create');
    assert.equal(await form.getByRole('textbox').inputValue(),goal);
    assert.equal(await form.getByRole('textbox').count(),1);
    for(const a of agents) await form.getByLabel(a.name,{exact:true}).check();
    assert.ok(await button(form,'开始协作').isEnabled());
    await form.locator('.dispatch-review dt').filter({ hasText: /^汇总$/ }).locator('xpath=following-sibling::dd[1]').filter({hasText:'数据分析员'}).waitFor();
    if (process.env.SHOTS_DIR) {
      await page.locator('.notices > *').first().waitFor({state:'detached'});
      await page.screenshot({path:process.env.SHOTS_DIR+'/team-'+width+'.png'});
    }
    await button(page,'关闭任务面板').click();
    await input.fill('另一条普通消息');
    await page.keyboard.insertText('＠');
    await button(menu,'任务草稿').click();
    assert.equal(await form.getByRole('textbox').inputValue(),goal);
    await button(page,'关闭任务面板').click();
    await page.locator('.work-strip .work-card').first().click();
    await page.locator('.reply-bar').waitFor();
    assert.equal(await input.inputValue(),'');
    await button(page,'取消回复（草稿保留）').click();
    assert.equal(await input.inputValue(),'另一条普通消息');
    // Append the trigger to the restored draft, as a user does after leaving reply mode.
    await input.press('End');
    await page.keyboard.insertText('@');
    assert.equal(await input.inputValue(),'另一条普通消息@');
    await menu.getByRole('option').first().click();
    await page.locator('.work-strip .work-card').first().click();
    await page.locator('.reply-bar').waitFor();
    await input.fill('未完成的回答');
    await button(page,'取消回复（草稿保留）').click();
    await button(page,'取消派单').waitFor();
    assert.equal(await input.inputValue(),'另一条普通消息');
    const attempts=[];
    await page.route('**/api/work-items/task/inputs',r=>{
      attempts.push(r.request().postDataJSON());
      return r.fulfill(attempts.length===1 ? {status:503,json:{detail:'retry'}} :
        {json:{message:{...message,seq:3,id:'answer',text:'按地区统计',attachments:[]}}});
    });
    await page.locator('.work-strip .work-card').first().click();
    await page.locator('.reply-bar').waitFor();
    assert.equal(await input.inputValue(),'未完成的回答');
    await input.fill('按地区统计');
    await button(page,'发送回答').click();
    await page.locator('.composer [role=alert]').first().waitFor();
    await draftIs(page, '按地区统计');
    await button(page,'发送回答').click();
    await page.locator('.reply-bar').waitFor({state:'detached'});
    assert.equal(await input.inputValue(),'另一条普通消息');
    await button(page,'取消派单').click();
    assert.equal(attempts.length,2);
    assert.deepEqual(attempts[0],attempts[1]);
    assert.equal(attempts[0].text,'按地区统计');
    assert.equal(attempts[0].question_id,'ask');
    await page.route('**'+prefix+'/executors',r=>r.fulfill({json:{executors:[]}}));
    await page.goto(base+'/#/w/7/c/'+conversation.id);
    await page.waitForFunction(()=>document.querySelector('.mobile-back')?.getAttribute('href')?.includes('/w/7') ||
      document.querySelector('.space-switcher-name')?.textContent.includes('研发协作组'));
    await input.fill('@');
    const link=menu.getByRole('link',{name:'查看空间智能体'});
    assert.equal(await link.getAttribute('href'),'#/w/7/settings/space');
    assert.deepEqual(errors,[]);
    console.log(engine.name(), width,'retry, collaboration draft, reply isolation and space navigation passed');
  } finally { await browser.close(); }
}

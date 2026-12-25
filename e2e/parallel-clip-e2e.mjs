import { chromium, webkit } from 'playwright';
import assert from 'node:assert/strict';
import { conversation, message, mockApi, prefix } from './conversation-fixture.mjs';

for (const [engine,width] of [[webkit,402],[chromium,1280]]) {
  const browser = await engine.launch();
  try {
    const page = await browser.newPage({viewport:{width,height:874},hasTouch:width===402,locale:'zh-CN',serviceWorkers:'block'});
    page.setDefaultTimeout(5000);
    const agents = Array.from({length:6}, (_,i)=>({token_id:'tok'+i,name:'Bot'+i,permissions:['read','execute_work'],has_access:true}));
    await mockApi(page,{[prefix+'/schedules']:{items:[]},[prefix+'/executors']:{executors:agents}});
    const writes = [];
    await page.route('**/api/clip/url', route => {
      writes.push(route.request().postDataJSON());
      return route.fulfill({json:{conversation_id:conversation.id,message}});
    });
    await page.goto((process.env.BASE_URL || 'http://localhost:56123')+'/#/c/'+conversation.id);
    const input = page.locator('.composer-box textarea');
    await input.fill('https://example.com');
    assert.equal(writes.length,0);
    await page.locator('.clip-shortcut').click();
    await page.waitForFunction(()=>document.querySelector('.composer-box textarea')?.value==='');
    assert.equal(writes.length,1);
    assert.equal(writes[0].conversation_id,conversation.id);
    await page.getByRole('button',{name:'会话操作'}).click();
    await page.getByRole('menuitem',{name:/^任务/}).click();
    await page.getByRole('button',{name:'新建任务',exact:true}).click();
    const help = page.locator('.panel-head .help-btn:visible').last();
    const icon = await help.locator('svg').boundingBox();
    assert.ok(icon.width<=15 && icon.height<=15);
    if (width===402) assert.ok((await help.boundingBox()).width>=40);
    const form = page.locator('.work-create');
    await form.getByLabel('任务名称').fill('Review');
    await form.getByLabel('要做什么').fill('Check the task');
    await form.getByRole('button',{name:'独立作答', exact:true}).click();
    const submit = form.getByRole('button',{name:'并行指派'});
    assert.ok(await submit.isDisabled());
    for (const agent of agents.slice(0,5)) await form.locator('.agent-option').filter({hasText:agent.name}).click();
    assert.ok(await form.getByLabel('Bot5').isDisabled());
    await page.route('**/parallel-work', r=>r.fulfill({status:503,json:{detail:'retry'}}));
    const req = page.waitForRequest('**/parallel-work');
    await submit.click();
    const body = (await req).postDataJSON();
    assert.deepEqual(body.executor_token_ids,agents.slice(0,5).map(x=>x.token_id));
    assert.ok(body.client_message_id);
    const items = agents.slice(0,5).map((executor,i)=>({
      work_item_id:'wi_'+i, parallel_group_id:'wi_0', conversation_id:conversation.id, executor,
      status:'pending', phase:{code:'waiting_executor'}, title:body.title, updated_at:message.created_at,created_at:message.created_at,
    }));
    const overview = work_item => ({work_item, instructions:[],questions:[],results:[],runs:[],
      materials:[],next_actions:[],not_yet_incorporated_seqs:[]});
    await page.route('**'+prefix+'/work-items',r=>r.fulfill({json:{items}}));
    await page.route('**/api/work-items/wi_*/traces*',r=>r.fulfill({json:{items:[]}}));
    await page.route('**/api/work-items/wi_*',r=>r.fulfill({json:overview(items[Number(r.request().url().slice(-1))])}));
    await page.route('**/parallel-work',r=>{
      assert.deepEqual(r.request().postDataJSON(),body);
      return r.fulfill({status:201,json:overview(items[0])});
    });
    await form.getByRole('button', { name: '原样重试' }).click();
    const nav = page.locator('.parallel-nav');
    await nav.waitFor();
    assert.equal(await nav.locator('button').count(),5);
    await nav.getByText(/Bot4/).click();
    await nav.locator('[aria-current=true]').filter({hasText:'Bot4'}).waitFor();
    console.log(engine.name(),width,'passed');
  } finally { await browser.close(); }
}

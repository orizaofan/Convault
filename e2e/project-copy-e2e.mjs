import { chromium, webkit } from 'playwright';
import assert from 'node:assert/strict';
import { mockApi, conversation } from './conversation-fixture.mjs';

for (const [engine,width] of [[webkit,402],[chromium,1280]]) {
  const browser=await engine.launch();
  try {
    const page=await browser.newPage({viewport:{width,height:874},locale:'zh-CN',serviceWorkers:'block'});
    page.setDefaultTimeout(6000);
    const space={id:7,name:'项目',status:'active',role:'member',members:[{user_id:1,username:'Alice'}]};
    await mockApi(page,{'/api/spaces':{items:[space]},'/api/spaces/7':space, '/api/spaces/7/copy-targets':{conversations:[{id:conversation.id,title:'现有协作'}],agents:[{id:'tok_test',name:'协作智能体'}]}});
    // The application initially knows no projects. The copy dialog sees a fresh membership.
    let lists = 0;
    await page.route('**/api/spaces', r => r.fulfill({json:{items: ++lists === 1 ? [] : [space]}}));
    const requests=[];
    await page.route('**/api/spaces/7/copy', route=>{
      requests.push(route.request().postDataJSON());
      return route.fulfill(requests.length===1 ? {status:503,json:{detail:'retry'}} : {status:201,json:{id:conversation.id}});
    });
    await page.goto((process.env.BASE_URL || 'http://localhost:56123')+'/#/c/'+conversation.id);
    if (width < 760) await page.locator('.msg .bubble').first().click();
    else await page.locator('.msg').first().hover();
    await page.getByRole('button',{name:'消息 #1 的更多操作'}).click();
    await page.getByText('复制到项目',{exact:true}).click();
    const dialog=page.locator('dialog.project-copy');
    await dialog.getByLabel('选择项目').selectOption('7');
    await dialog.getByText(/Alice/).waitFor();
    await dialog.getByRole('textbox').fill('副本');
    await dialog.getByLabel('目标会话').selectOption(conversation.id);
    await dialog.getByText(/协作智能体/).waitFor();
    await dialog.getByRole('checkbox').uncheck();
    assert(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth && el.getBoundingClientRect().width<=innerWidth));
    const submit=dialog.getByRole('button',{name:'复制到项目'});
    await submit.click();
    await dialog.getByRole('alert').waitFor();
    await submit.click();
    await page.waitForURL('**/#/w/7/c/'+conversation.id);
    await page.locator('.msg').first().waitFor();
    assert(new URL(page.url()).hash.startsWith('#/w/7/c/'));
    await page.goBack();
    await page.waitForURL('**/#/c/'+conversation.id);
    await page.goForward();
    await page.waitForURL('**/#/w/7/c/'+conversation.id);
    await page.locator('.msg').first().waitFor();
    // Leave the SPA while request interception is still installed. Closing the
    // context immediately after a hash change can let pending fetches escape.
    await page.goto('about:blank');
    assert.deepEqual(requests[0],requests[1]);
    assert.equal(requests[0].target_conversation_id,conversation.id);
    assert.deepEqual(requests[0].messages[0].attachment_ids,[]);
    console.log(engine.name(),width,'passed');
  } finally {await browser.close();}
}

import { chromium, webkit } from 'playwright';
import assert from 'node:assert/strict';
import { conversation, mockApi } from './conversation-fixture.mjs';

const base = process.env.BASE_URL || 'http://localhost:56123';
for (const [engine,width] of [[webkit,402],[chromium,1280]]) {
  const browser = await engine.launch();
  try {
    const page = await browser.newPage({viewport:{width,height:874},locale:'zh-CN',serviceWorkers:'block'});
    page.setDefaultTimeout(6000);
    const space = {id:7,name:'项目'.repeat(15),status:'active',role:'member',member_count:2,max_members:8};
    await mockApi(page,{'/api/spaces':{items:[space]},'/api/spaces/7':space});
    let sections = [];
    await page.route('**/api/work-items/continue*',r => r.fulfill({json:{sections,attention:0}}));
    await page.route('**/api/clip/url*',r => r.fulfill({status:201,json:{conversation_id:conversation.id}}));
    const home = base + '/#/w/7/';
    await page.goto(home);
    const clip = page.getByRole('button',{name:'剪藏网页',exact:true});
    await clip.click();
    const dialog = page.locator('.web-clip-dialog');
    await dialog.locator('input[type=url]').fill('https://example.com/');
    await dialog.locator("summary").click();
    const note = dialog.locator('textarea');
    await note.fill('保留备注');
    await note.focus();
    sections = [{key:'in_motion',items:[{
      work_item_id:'wi_1',conversation_id:conversation.id,status:'pending',title:'Review',
      updated_at:new Date().toISOString(),phase:{code:'waiting_executor'},
    }]}];
    await page.evaluate(() => {
      window.dispatchEvent(new Event('focus'));
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await page.locator('.return-view').waitFor({state:'attached'});
    assert.equal(await dialog.locator('input[type=url]').inputValue(),'https://example.com/');
    assert.equal(await note.inputValue(),'保留备注');
    assert.equal(await note.evaluate(el => document.activeElement === el), true);
    await page.evaluate(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true, cancelable: true })));
    assert.equal(await dialog.isVisible(), true);
    const sent = page.waitForRequest('**/api/clip/url*');
    await dialog.getByText('抓取并归档',{exact:true}).click();
    assert.equal((await sent).headers()['x-convault-space'],'7');
    await page.waitForURL(home + 'c/' + conversation.id);
    sections = [];
    for (const [role,archived] of [['viewer',false],['owner',true]]) {
      Object.assign(space,{role,archived});
      const restricted = await browser.newPage({viewport:{width,height:874},locale:'zh-CN',serviceWorkers:'block'});
      await mockApi(restricted,{'/api/spaces':{items:[space]},'/api/spaces/7':space});
      await restricted.goto(home);
      await restricted.locator('.empty-welcome').waitFor({state:'attached',timeout:6000});
      assert.equal(await restricted.getByRole('button',{name:'剪藏网页',exact:true}).count(),0);
      await restricted.close();
    }
    console.log(engine.name(),width,'home clip passed');
  } finally { await browser.close(); }
}

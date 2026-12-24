// Slow evidence links should not make the last few sources unreachable on Back.
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { conversation, list, mockApi, message } from './conversation-fixture.mjs';

const base = process.env.BASE_URL || 'http://127.0.0.1:5173';
for (const [engine,width] of [[chromium,1280],[webkit,402],[webkit,320]]) {
  const browser = await engine.launch();
  try {
    const page = await browser.newPage({viewport:{width,height:640},locale:'zh-CN',
      hasTouch:width<500,isMobile:width<500,serviceWorkers:'block'});
    page.setDefaultTimeout(6000);
    const conclusion = {state:'adopted', title:'上线评审',by:'确认人',at:message.created_at};
    const result = {type:'message',conversation_id:conversation.id,conversation_title:'发布记录',
      message_id:'msg_final',message_seq:26,excerpt_parts:[['同意上线',true]],timestamp:message.created_at,conclusion};
    await mockApi(page,{'/api/search':list([result])});
    let reads = 0;
    await page.route('**/api/messages/msg_final/conclusion',async route=>{
      reads++;
      await new Promise(resolve=>setTimeout(resolve,180));
      await route.fulfill({json:{...result,links:Array.from({length:24},(_,i)=>({
        kind:'material',text:'第 '+(i+1)+' 份材料',seq:i+1,
      }))}});
    });
    const searches = [];
    page.on('request',request=>{
      const url = new URL(request.url());
      if (url.pathname === '/api/search') searches.push([url.searchParams.get('q'),url.searchParams.get('adopted_only')]);
    });
    await page.goto(base+'/#/search?q=初稿');
    await page.getByRole('button',{name:'查看依据'}).waitFor();
    searches.length = 0;
    // The filter should not briefly submit the previous word with the new scope.
    await page.getByLabel('搜索关键词').fill('上线');
    await page.getByRole('button',{name:'采用记录'}).click();
    await page.waitForTimeout(450);
    assert.deepEqual(searches,[['上线','true']]);
    await page.getByRole('button',{name:'查看依据'}).click();
    const source = page.locator('.conclusion-links a').nth(20);
    await source.evaluate(el=>el.scrollIntoView({block:'center'}));
    const y = await source.evaluate(el=>el.getBoundingClientRect().top);
    // Go to a different app view after activation without loading synthetic chat history.
    await page.evaluate(()=>document.addEventListener('click', e=>{
      if (e.target.closest('.conclusion-links a')) {
        e.preventDefault();
        location.hash='#/';
      }
    },{once:true}));
    await source.click();
    await source.waitFor({state:'detached'});
    await page.goBack();
    await source.waitFor({state:'attached'});
    await page.waitForTimeout(450);
    const delta = await source.evaluate((el,old)=>Math.abs(el.getBoundingClientRect().top-old),y);
    console.log(engine.name(),width,'position drift',delta,'detail reads',reads);
    assert(delta<4);
    assert(await source.evaluate(el=>el===document.activeElement));
    assert.equal(reads,2);
  } finally { await browser.close(); }
}

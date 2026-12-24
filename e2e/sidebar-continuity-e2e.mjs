// A new message must not push a reader back to page one of the conversation list.
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { conversation, list, mockApi } from './conversation-fixture.mjs';

const base = process.env.BASE_URL || 'http://127.0.0.1:5173';
for (const [engine,width] of [[chromium,1280],[webkit,402],[webkit,320]]) {
  const browser = await engine.launch();
  try {
    const page = await browser.newPage({viewport:{width,height:780},locale:'zh-CN',
      hasTouch:width<500,isMobile:width<500,serviceWorkers:'block'});
    page.setDefaultTimeout(5500);
    await page.addInitScript(()=>{
      window.EventSource = class extends EventTarget {
        constructor() {
          super();
          window.emit = (kind, action) => this.dispatchEvent(new MessageEvent('change',{
            data:JSON.stringify({kind,action,conversation_id:'c005'}),
          }));
          queueMicrotask(()=>this.onopen?.());
        }
        close() {}
      };
    });
    await mockApi(page);
    const rows = Array.from({length:235},(_,i)=>({...conversation,
      id:'c'+String(i).padStart(3,'0'),title:'联调记录 '+i}));
    let tasks = 0, lists = 0, slow = false;
    page.on('request',req=>{
      if (new URL(req.url()).pathname==='/api/work-items/continue') tasks++;
    });
    await page.route('**/api/conversations?*',async route=>{
      lists++;
      const params = new URL(route.request().url()).searchParams;
      const start = Number(params.get('cursor') || 0);
      const end = start+Number(params.get('limit'));
      const matches = rows.filter(r=>r.title.includes(params.get('q') || ''));
      const items = matches.slice(start,end);
      if (start || slow) await new Promise(resolve=>setTimeout(resolve,start ? 350 : 520));
      await route.fulfill({json:{...list(items),next_cursor:end<matches.length ? String(end) : null}});
    });
    await page.goto(base+'/#/');
    const nav = page.locator('.sidebar .conv-list');
    const more = nav.getByRole('button',{name:'加载更多'});
    await more.click();
    await nav.locator('a[href="#/c/c165"]').waitFor({state:'attached'});
    const row = nav.locator('a[href="#/c/c152"]');
    const locate = () => row.evaluate(el=>el.getBoundingClientRect().top);
    await row.evaluate(el=>el.scrollIntoView({block:'center'}));
    const y = await locate(), before = tasks;
    rows.unshift(rows.splice(214,1)[0]);
    await page.evaluate(()=>window.emit('message','posted'));
    await page.waitForFunction(()=>document.querySelector('.conv-list a')?.getAttribute('href')==='#/c/c214');
    console.log(engine.name(),width,'after chat',await nav.locator('.conv-item').count(),'rows,',tasks-before,'task reads');
    assert.equal(await row.count(),1);
    assert(Math.abs(await locate()-y)<3,'reader lost their place');
    assert.equal(tasks,before);
    await more.click();
    await page.evaluate(()=>{window.emit('message','posted');window.emit('work','question');window.emit('message','posted');});
    await nav.locator('a[href="#/c/c234"]').waitFor({state:'attached'});
    await page.waitForTimeout(700);
    assert.equal(await nav.locator('.conv-item').count(),235);
    assert.equal(tasks,before+1);
    assert.equal(await more.count(),0);
    // The two requests for the loaded range take longer than the SSE batch
    // window. A live stream cannot keep invalidating every response.
    slow = true;
    rows.unshift(rows.splice(210,1)[0]);
    await page.evaluate(()=>{
      window.emit('message','posted');
      window.burst = setInterval(()=>window.emit('message','posted'),100);
    });
    await page.waitForFunction(()=>document.querySelector('.conv-list a')?.getAttribute('href')==='#/c/c209',null,{timeout:2200});
    await page.evaluate(()=>clearInterval(window.burst));
    assert.equal(tasks,before+1);
    console.log('PASS',engine.name(),width,'retained pages, mixed batch',lists,'list reads');
  } finally {await browser.close();}
}

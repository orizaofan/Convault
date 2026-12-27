import {chromium,webkit} from 'playwright';
import assert from 'node:assert/strict';
import {mockApi,conversation} from './conversation-fixture.mjs';
const base=process.env.BASE_URL || 'http://localhost:56123';
for(const engine of [chromium,webkit]){
 const browser=await engine.launch();try{
 const page=await browser.newPage({viewport:{width:402,height:874},locale:'zh-CN',serviceWorkers:'block',hasTouch:true});page.setDefaultTimeout(7000);const errors=[];page.on('pageerror',e=>errors.push(String(e)));
 const sp={id:1,name:'共享空间测试名称较长验证',role:'owner',member_count:2,max_members:8,archived:false};
 await mockApi(page,{'/api/spaces':{items:[sp]},'/api/spaces/1':sp,'/api/conversations':{items:Array.from({length:30},(_,i)=>({...conversation,id:'conv_'+i,title:'会话 '+i})),total:30,next_cursor:null},'/api/work-items':{items:[]}});
 await page.goto(base+'/#/');await page.getByRole('button',{name:'账户：mobile-reader'}).click();await page.getByRole('menuitem',{name:'使用帮助'}).waitFor();await page.keyboard.press('Escape');
 await page.setViewportSize({width:320,height:640});
 const spaceName = page.locator('.space-switcher-name');
 assert.equal(await spaceName.innerText(), '我的空间');
 assert.ok(await spaceName.evaluate(el => el.scrollWidth <= el.clientWidth + 1), 'personal space name fits');
 await page.setViewportSize({width:402,height:874});
 await page.locator('.space-switcher-btn').click();await page.getByRole('menuitemradio',{name:/共享空间测试/}).click();await page.waitForFunction(()=>location.hash.includes('/w/1'));await page.locator('.space-switcher-name').filter({hasText:'共享空间测试'}).waitFor();
 assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
 await page.getByLabel('搜索会话名称').fill('会话');await page.locator('.conv-list').evaluate(el=>el.scrollTop=400);await page.waitForTimeout(250);assert(await page.getByLabel('搜索会话名称').isVisible());
 await page.getByRole('button',{name:'任务',exact:true}).click();await page.getByLabel('按名称筛选任务').waitFor();assert.equal(await page.getByLabel('按名称筛选任务').inputValue(),'会话');
 await page.screenshot({path:'/tmp/dag-sidebar-'+engine.name()+'.png'});assert.deepEqual(errors,[]);console.log(engine.name(),'mobile account, space switch, search, work tab passed');
 }finally{await browser.close();}
}

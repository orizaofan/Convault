// Start the frontend, then run BASE_URL=http://127.0.0.1:5173 node e2e/mobile-interactions-e2e.mjs.
// API responses are synthetic; these assertions cover the mobile acceptance regressions.
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { mkdir, writeFile } from 'node:fs/promises';
import { mockApi, message, prefix, file, conversation } from './conversation-fixture.mjs';

const out=process.env.OUTPUT_DIR ?? '/tmp/cv-mobile-regression';
const base=process.env.BASE_URL ?? 'http://127.0.0.1:5173';
await mkdir(out,{recursive:true});
const results=[];
for (const [engine,type] of Object.entries({chromium,webkit})) {
 const browser=await type.launch({headless:true});
 try {
 async function pageFor(text='普通消息，点击查看操作') {
  const page=await browser.newPage({viewport:{width:402,height:874},isMobile:true,hasTouch:true,locale:"zh-CN",serviceWorkers:"block"});
  page.setDefaultTimeout(5000);
  await mockApi(page,{'/api/conversations':{items:Array.from({length:70},(_,i)=>({...conversation,id:i?'conv_'+i:conversation.id,title:'测试会话 '+i})),next_cursor:null,total:70},[prefix+'/agent-access']:{tokens:Array.from({length:20},(_,i)=>({id:'tok'+i,name:'协作智能体 '+i,active:true,has_access:true,permissions:['read']})),claims:[]},[prefix+'/messages']:{items:[{...message,text,attachments:[]}],has_more:false}});
  return page;
 }
 {
  const page=await pageFor('```js\nconsole.log("hello");\n```');
  const errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.goto(base+'/#/c/conv_mobile');
  await page.locator('.msg-code-block').waitFor();
  assert.deepEqual(errors,[]);
  assert.match(await page.locator('.msg-code-block').innerText(),/console.log/);
  results.push({engine,scenario:'code block',errors,body:(await page.locator('body').innerText()).slice(-1400)});
  await page.screenshot({path:out+'/'+engine+'-code.png'});
  await page.close();
 }
 {
  const page=await pageFor();
  const uploads=[];const sessions=new Map();let seq=0;
  await page.route('**'+prefix+'/upload-sessions',route=>{
   uploads.push(route.request().postDataJSON());
   sessions.set('review-'+(seq+1),uploads.at(-1));
   return route.fulfill({json:{upload_id:'review-'+(++seq),status:'pending',received_bytes:0,declared_size_bytes:1024}});
  });
  await page.route('**/api/upload-sessions/*/chunks/*',route=>route.fulfill({json:{received_bytes:1024}}));
  await page.route('**/api/upload-sessions/*/complete',route=>{const id=new URL(route.request().url()).pathname.split('/').at(-2);return route.fulfill({json:{attachment:{...file,id,message_id:null,original_name:sessions.get(id).filename,detected_mime:'image/png',kind:'image',size_bytes:1024}}});});
  await page.route('**'+prefix+'/topology', async route=>{
   const fixture = {conversation,counts:{callable_machines:1},machines:[],task_groups:[]};
   await route.fulfill({json:fixture});
  });
  await page.goto(base+'/#/c/conv_mobile');
  await page.getByLabel('消息内容').waitFor();
  const msg=page.locator('[data-msg-id="msg_mobile"]');
  const action=msg.locator('.msg-actions');
  const state=()=>action.evaluate(e=>({opacity:getComputedStyle(e).opacity,pointer:getComputedStyle(e).pointerEvents,open:e.closest('.msg').classList.contains('actions-open'),focus:document.activeElement?.outerHTML.slice(0,150)}));
  // WebKit can expose a partially faded toolbar during the initial render.
  // Wait for the actual transition, then check the same opacity endpoints.
  const settled=async()=>{
   await action.evaluate(async el=>{
    await new Promise(resolve=>requestAnimationFrame(resolve));
    await Promise.all(el.getAnimations().filter(a=>a.transitionProperty==='opacity').map(a=>a.finished.catch(()=>{})));
   });
   return state();
  };
  const initial=await settled();
  assert.equal(initial.pointer,'none');
  await msg.locator('.msg-text').tap({position:{x:4,y:20}});const first=await settled();
  await msg.locator('.msg-text').tap({position:{x:4,y:20}});const second=await settled();
  await page.getByLabel('消息内容').click();const outside=await settled();
  results.push({engine,scenario:'tap actions',initial,first,second,outside});
  assert.equal(initial.opacity,'0');
  assert.equal(first.opacity,'1');
  assert.equal(second.opacity,'0','Second tap must hide toolbar');
  assert.equal(outside.opacity,'0');
  for(let i=0;i<2;i++) {
   await msg.locator('.msg-text').evaluate(el=>{
    const text=el.firstChild;
    text.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,composed:true}));
    text.dispatchEvent(new MouseEvent('click',{bubbles:true,composed:true}));
   });
   assert.equal((await settled()).opacity,i===0?'1':'0','Text-node pointer targets must toggle like element targets');
  }

  await msg.evaluate(el=>el.focus());
  // WebKit uses Option+Tab to include buttons in keyboard navigation.
  for(let i=0;i<12 && !await action.evaluate(el=>el.contains(document.activeElement));i++) await page.keyboard.press(engine==='webkit' ? 'Alt+Tab' : 'Tab');
  assert.equal(await action.evaluate(el=>el.contains(document.activeElement)),true,'Keyboard can reach message actions');
  assert.equal((await settled()).opacity,'1','Keyboard actions remain visible');
  await page.getByLabel('消息内容').click();
  const hashes=[];
  for(const color of ['red','blue','blue']) {
   hashes.push(await page.getByLabel('消息内容').evaluate(async(el,color)=>{
    const canvas=document.createElement('canvas');canvas.width=8;canvas.height=8;
    const ctx=canvas.getContext('2d');ctx.fillStyle=color;ctx.fillRect(0,0,8,8);
    const raw=await (await new Promise(resolve=>canvas.toBlob(resolve))).arrayBuffer();const bytes=new Uint8Array(1024);bytes.set(new Uint8Array(raw));
    const hash=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))).map(x=>x.toString(16).padStart(2,'0')).join('');
    const transfer=new DataTransfer();transfer.items.add(new File([bytes],color+'.png',{type:'image/png'}));
    el.dispatchEvent(new ClipboardEvent('paste',{clipboardData:transfer,bubbles:true,cancelable:true}));return hash;
   },color));
   await page.waitForTimeout(300);
  }
  assert.equal(uploads.length,2,'Only truly identical image is deduplicated');
  assert.equal(await page.locator('.pending').count(),2);
  assert.notEqual(hashes[0],hashes[1]);
  assert.equal(hashes[1],hashes[2]);
  results.push({engine,scenario:'distinct equal-size PNG paste',hashes,uploads,pending:await page.locator('.pending').count(),body:(await page.locator('body').innerText()).slice(-700)});
  await page.screenshot({path:out+'/'+engine+'-paste.png'});
  await page.getByLabel('消息内容').fill('＠');
  await page.getByRole('button',{name:'仅通知'}).tap();
  await page.setViewportSize({width:402,height:260});
  await page.getByLabel('消息内容').fill('键盘弹起后的输入测试');
  const bounds=await page.getByLabel('消息内容').boundingBox();
  assert(bounds.y>=0 && bounds.y+bounds.height<=260);
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
  results.push({engine,scenario:'small visual viewport',editor:await page.getByLabel('消息内容').boundingBox(),overflow:await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth)});
  await page.setViewportSize({width:402,height:874});
  await page.getByRole('button',{name:'会话操作',exact:true}).click();
  await page.getByRole('menuitem',{name:'机器与任务拓扑图',exact:true}).click();
  await page.locator('.topo-shell').waitFor();
  const graph=await page.locator('.topo-shell').boundingBox();
  assert(graph.width>=380 && graph.x>=0 && graph.y>=0 && graph.y+graph.height<=875 && graph.height>700);
  results.push({engine,scenario:'mobile topology',bounds:await page.locator('.topo-shell').boundingBox()});
  await page.locator('.header-actions .topology-toggle').click();
  await page.getByLabel('消息内容').waitFor();
  await writeFile(out+'/results.json',JSON.stringify(results,null,2));
  await page.goto(base+'/');
  await page.waitForTimeout(700);
  await page.screenshot({path:out+'/'+engine+'-sidebar.png'});

  await page.getByRole('button',{name:'会话',exact:true}).click();
  await page.locator('.sidebar .conv-item').first().waitFor();
  await page.locator('.sidebar .conv-list').evaluate(e=>{e.scrollTop=300});
  await page.waitForTimeout(400);
  const down=await page.locator('.sidebar').getAttribute('class');
  await page.locator('.sidebar .conv-list').evaluate(e=>{e.scrollTop=220});
  await page.waitForTimeout(400);
  assert.equal(await page.locator('.sidebar .conv-list').evaluate(e=>e.scrollTop),220);
  assert.ok(await page.getByLabel('搜索会话名称').evaluate(e=>e.getBoundingClientRect().top>=0));
  results.push({engine,scenario:'sidebar scroll',down,up:await page.locator('.sidebar').getAttribute('class')});
  await page.close();
 }
 // iPhone Mirroring and narrow desktop windows can expose a fine, hovering pointer.
 {
  const page=await browser.newPage({viewport:{width:402,height:874},locale:'zh-CN',serviceWorkers:'block'});
  await mockApi(page,{[prefix+'/messages']:{items:[{...message,text:'窄屏指针操作测试',attachments:[]}],has_more:false}});
  await page.goto(base+'/#/c/conv_mobile');
  const bubble=page.locator('[data-msg-id="msg_mobile"] .msg-text');
  const actions=page.locator('[data-msg-id="msg_mobile"] .msg-actions');
  await bubble.click({position:{x:4,y:20}});
  await page.waitForTimeout(200);
  assert.equal(await actions.evaluate(el=>getComputedStyle(el).opacity),'1');
  await bubble.click({position:{x:4,y:20}});
  await page.waitForTimeout(200);
  assert.equal(await actions.evaluate(el=>getComputedStyle(el).opacity),'0','Narrow-screen pointer hover must not override tap-to-close');
  // External keyboards can leave the message container focus-visible after a pointer interaction.
  await page.keyboard.press('ArrowRight');
  await page.locator('[data-msg-id="msg_mobile"]').focus();
  await page.waitForTimeout(200);
  assert.equal(await actions.evaluate(el=>getComputedStyle(el).opacity),'0','Container focus must not reopen dismissed actions');
  await page.setViewportSize({width:1280,height:900});
  await bubble.hover();
  await page.waitForTimeout(200);
  assert.equal(await actions.evaluate(el=>getComputedStyle(el).opacity),'1','Desktop hover remains available');
  await page.close();
 }
 console.log(engine, 'mobile interactions passed');
 } finally { await browser.close(); }
}
await writeFile(out+'/results.json',JSON.stringify(results,null,2));
console.log('Detailed results:',out+'/results.json');

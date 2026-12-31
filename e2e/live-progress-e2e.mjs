// Synthetic work events with the real SSE listeners, task cache and animation scheduler.
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { conversation, conversationResponses, list, message, mockApi, prefix } from './conversation-fixture.mjs';

const base = process.env.BASE_URL ?? 'http://127.0.0.1:5173';
async function test(engine,width,stream) {
  const browser = await engine.launch();
  try {
    const page = await browser.newPage({ viewport:{width,height:840}, locale:'zh-CN',
      hasTouch:width<500, serviceWorkers:'block', colorScheme:width<500?'dark':'light' });
    page.setDefaultTimeout(9500);
    const errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    await page.addInitScript(open=>{
      window.EventSource=class extends EventTarget {
        constructor(){super(); window.stream=this; if(open)queueMicrotask(()=>this.onopen?.());}
        close(){}
      };
    },stream);
    const stamp=message.created_at;
    const task={work_item_id:'wi_live',conversation_id:conversation.id,executor:{token_id:'dot1',name:'Antigravity'},
      title:'双布偶 · 个性与节奏',status:'in_progress',created_at:stamp,updated_at:stamp,
      phase:{code:'running',attempt:1,claimed_at:stamp,heartbeat_at:stamp},outstanding_inputs:0};
    await mockApi(page,{...conversationResponses(conversation,[{...message,attachments:[]}],[]),
      [prefix+'/work-items']:list([task]),[prefix+'/schedules']:list([])});
    await page.goto(base+'/#/c/'+conversation.id);
    const bubble=page.locator('.live-work-bubble');
    await bubble.getByText('已签收，等待首条进展').waitFor();
    const notify=async action=>page.evaluate(data=>window.stream.dispatchEvent(new MessageEvent('change',{data:JSON.stringify(data)})),
      {kind:'work',conversation_id:conversation.id,work_item_id:task.work_item_id,action});
    task.phase.heartbeat_at=new Date(Date.parse(stamp)+15000).toISOString();
    const started=Date.now();
    if(stream)await notify('trace');
    await bubble.getByText('已收到心跳，等待首条进展').waitFor();
    const latency=Date.now()-started;
    assert.ok(latency<(stream?2000:7000),'first refresh took '+latency);
    const note='正在核对两只布偶的起跳和落地节奏';
    task.excerpt={kind:'progress',text:note};
    if(stream)await notify('progress');
    await bubble.getByText(note,{exact:true}).waitFor();
    const names=()=>bubble.locator('.live-note-text').evaluate(el=>getComputedStyle(el).animationName);
    assert.match(await names(),/note-light/);
    const clock=bubble.locator('.work-contact');
    await clock.waitFor({timeout:11000});
    assert.equal(await clock.getAttribute('datetime'),task.phase.heartbeat_at);
    assert.ok(await bubble.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
    if(process.env.SHOTS_DIR)await bubble.screenshot({path:process.env.SHOTS_DIR+'/progress-'+width+'.png'});
    await page.emulateMedia({reducedMotion:'reduce'});
    assert.equal(await names(),'none');
    task.status='waiting_for_user';
    task.phase={code:'needs_answer'};
    await notify('waiting');
    await bubble.waitFor({state:'detached'});
    assert.deepEqual(errors,[]);
    console.log('PASS',engine.name(),width,stream?'event':'fallback',latency+'ms','heartbeat, text, motion, quiet and wait');
  } finally {await browser.close();}
}
await Promise.all([test(chromium,1280,true),test(webkit,320,false)]);

// Use a fresh context and synthetic API data. Fetch only public UI assets from BASE_URL.
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { list, mockApi, message, conversation, conversationResponses } from './conversation-fixture.mjs';

const base = process.env.BASE_URL || 'http://127.0.0.1:15291';
const agent = { id:'tok_avatar', name:'Reviewer', active:true, permissions:['read'], conversations:[] };
const bot = { ...message, attachments:[], text:'头像显示检查', source:{kind:'agent',token_id:agent.id,sender:{token_name:agent.name}} };
for (const [engine,width] of [[chromium,1280],[webkit,402]]) {
  const browser = await engine.launch();
  try {
    const page = await browser.newPage({ viewport:{width,height:874}, locale:'zh-CN', serviceWorkers:'block', hasTouch:width<500 });
    page.setDefaultTimeout(20000);
    const writes = [];
    const errors = [];
    page.on('pageerror', e=>errors.push(e.message));
    page.on('request', req=>{ if(req.method()!=='GET') writes.push(req.method()); });
    await mockApi(page, { '/api/tokens':list([agent]), ...conversationResponses(conversation,[bot],[]) });
    await page.addInitScript(() => {
      localStorage.setItem('convault.appearance.u1',JSON.stringify({agents:{tok_avatar:'visor'},agentColors:{tok_avatar:'p:red'}}));
    });
    await page.goto(base + '/#/c/' + conversation.id, {waitUntil:'domcontentloaded',timeout:40000});
    const face = page.locator('#msg-1 svg.character.persona-visor');
    await face.waitFor();
    await face.locator('path[d]').waitFor({state:'attached'});
    assert.ok(await face.evaluate(el=>el.getBBox().width>15 && el.querySelector('path').getAttribute('d')?.length>2));
    if (process.env.SHOTS_DIR) await face.screenshot({path:process.env.SHOTS_DIR+'/face-'+width+'.png'});
    await page.evaluate(()=>location.hash='#/settings/appearance');
    const grid = page.locator('.character-grid');
    await grid.locator('.character-option').first().waitFor();
    assert.equal(await grid.locator('svg.character').count(),10);
    for (const svg of await grid.locator('svg.character').all()) {
      await svg.scrollIntoViewIfNeeded();
      await svg.locator('path[d]').waitFor({state:'attached'});
    }
    assert.equal(new Set(await grid.locator('path[d]').evaluateAll(paths=>paths.map(p=>p.getAttribute('d')))).size,10);
    if(process.env.SHOTS_DIR) await grid.screenshot({path:process.env.SHOTS_DIR+'/grid-'+width+'.png'});
    assert.deepEqual(writes,[]);
    assert.deepEqual(errors,[]);
    console.log('PASS',engine.name(),width,'existing persona, bot message, ten geometric badges, zero writes');
  } finally { await browser.close(); }
}

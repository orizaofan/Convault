// An already-read group needs its own faces even with an empty task inbox.
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { conversation, conversationResponses, list, message, mockApi } from './conversation-fixture.mjs';

const base = process.env.BASE_URL ?? 'http://127.0.0.1:5173';
for (const [engine, width] of [[chromium,1280], [webkit,390], [webkit,320]]) {
  const browser = await engine.launch();
  try {
    const page = await browser.newPage({viewport:{width,height:840}, locale:'zh-CN', colorScheme:'light',
      isMobile:width<500, hasTouch:width<500, serviceWorkers:'block'});
    page.setDefaultTimeout(6500);
    const errors = [];
    page.on('pageerror', e=>errors.push(e.message));
    page.on('request', r=>{ if (r.method()!=='GET') errors.push(r.method()); });
    const members = ['violet','two','three','four','five'];
    const group = {...conversation,title:'协作评审',avatar_token_ids:members};
    const rows = [group, {...conversation,id:'pair',avatar_token_ids:['left','right']},
      {...conversation,id:'one',avatar_token_ids:['violet']},
      ...Array.from({length:20}, (_,i)=>({...conversation,id:'plain'+i}))];
    await page.addInitScript(()=>localStorage.setItem('convault.appearance.u1',
      JSON.stringify({agentColors:{violet:'p:indigo',left:'p:green',right:'p:amber'}})));
    await mockApi(page,{'/api/conversations':list(rows),
      ...conversationResponses(group,[{...message,attachments:[],text:'已完成'}],[])});
    const avatars = page.locator('.sidebar [data-conversation-id] .conv-avatar');
    const faces = target=>target.locator('svg.character').evaluateAll(els=>els.map(el=>el.querySelector('rect').getAttribute('fill')));
    await page.goto(base+'/#/');
    await avatars.nth(2).waitFor();
    const start = await faces(avatars.first());
    assert.equal(start.length,3);
    assert.equal(new Set(start).size,3);
    assert.equal(start[0],'#5766cf');
    assert.deepEqual((await faces(avatars.nth(1))).sort(),['#16c072','#f69312']);
    assert.deepEqual(await faces(avatars.nth(2)),['#5766cf']);
    const plain = (await faces(avatars)).slice(6);
    assert.equal(plain.length,20);
    assert.equal(new Set(plain).size,8);
    assert.ok(plain.every((shape,i)=>shape!==plain[i-1]));
    assert.ok(await avatars.evaluateAll(els=>els.every(el=>el.offsetWidth===36 && el.offsetHeight===36)));
    members.reverse();
    await page.reload();
    await avatars.first().waitFor();
    assert.deepEqual(await faces(avatars.first()),start);
    await page.locator('[data-conversation-id="'+group.id+'"]').first().click();
    const header = page.locator('.conv-header .conv-avatar');
    await header.locator('svg.character').nth(2).waitFor();
    assert.deepEqual(await faces(header),start);
    assert.ok(await header.locator('.badge-active').count()<=1);
    await page.emulateMedia({reducedMotion:'reduce'});
    assert.ok(await header.locator('svg.character').evaluateAll(els => els.every(el => !el.getAnimations({subtree:true}).length)));
    assert.deepEqual(errors,[]);
    console.log('PASS',engine.name(),width,'completed group, pinned agent, pair, ordinary, reload and header');
  } finally {await browser.close();}
}

// Synthetic API test: a chunk completes after navigation; subsequent chunks, completion,
// errors and persisted drafts must stay with the initiating workspace.
// BASE_URL=http://127.0.0.1:5215 node e2e/upload-space-isolation-e2e.mjs
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { mockApi, conversation, conversationResponses, list, file } from './conversation-fixture.mjs';
const base = process.env.BASE_URL ?? 'http://127.0.0.1:5215';
for (const [engineName, engine] of [['chromium', chromium], ['webkit', webkit]]) {
  const browser = await engine.launch();
  try {
    for (const originSpace of [null, 7]) for (const fail of [false, true]) {
      const context = await browser.newContext({viewport:{width:402,height:874},locale:'zh-CN',serviceWorkers:'block'});
      const page = await context.newPage(); page.setDefaultTimeout(8000);
      // WebKit reports any same-origin request that a reload cancels in these words; it is not an app error.
      const cancelled = m => engineName === 'webkit' && m.includes('/api/') && m.endsWith('due to access control checks.');
      const errors = []; page.on('pageerror', e => { if (!cancelled(e.message)) errors.push(e.message); });
      const origin = {...conversation,title:'Upload origin'};
      const other = {...conversation,id:'conv_other',title:'Other space'};
      const attachment = {...file,id:'att_scope',conversation_id:origin.id,message_id:null,original_name:'scope.txt',size_bytes:5};
      await mockApi(page, {
        ...conversationResponses(origin,[],[]), ...conversationResponses(other,[],[]),
        '/api/spaces':{items:[{id:7,name:'Test space',description:'',status:'ready',role:'owner',member_count:1,max_members:100,storage_quota_bytes:null,archived:false,created_at:conversation.created_at}]},
        '/api/conversations':list([origin,other]), '/api/attachments/att_scope':attachment,
        '/api/config':{max_message_chars:50000,max_attachments_per_message:32,max_upload_bytes:1000000,upload_chunk_bytes:3},
      });
      let holdChunk, received = 0;
      const requests = [];
      const session = {upload_id:'upl_scope',status:'pending',received_bytes:0};
      await page.route('**/api/**', async r => {
        const u = new URL(r.request().url());
        if (!u.pathname.includes('/upload-sessions')) return r.fallback();
        requests.push([u.pathname,u.searchParams.get('space_id'),r.request().headers()['x-convault-space'] ?? null]);
        if (u.pathname.endsWith('/upload-sessions')) return r.fulfill({json:session});
        if (u.pathname.endsWith('/chunks/0')) {holdChunk = r; return;}
        if (u.pathname.endsWith('/chunks/3')) {received = 5; return r.fulfill({json:{...session,received_bytes:5}});}
        // If the browser loses a chunk's reply, the client asks the server how far it got.
        if (u.pathname.endsWith('/upl_scope') && r.request().method() === 'GET') return r.fulfill({json:{...session,received_bytes:received}});
        if (u.pathname.endsWith('/complete')) return r.fulfill(fail
          ? {status:400,json:{detail:'Synthetic upload failure'}}
          : {json:{...session,status:'complete',received_bytes:5,attachment}});
        throw new Error('Unexpected upload request: ' + u.pathname);
      });
      const originHash = `#/${originSpace ? 'w/7' : 'personal'}/c/${origin.id}`;
      const otherHash = `#/${originSpace ? 'personal' : 'w/7'}/c/${other.id}`;
      await page.goto(base + '/' + originHash);
      await page.locator('.conv-header h2',{hasText:origin.title}).waitFor();
      await page.locator('input[type=file]').first().setInputFiles({name:'scope.txt',mimeType:'text/plain',buffer:Buffer.from('hello')});
      for (let i=0;i<80 && !holdChunk;i++) await page.waitForTimeout(100);
      assert.ok(holdChunk,'first chunk is in flight');
      await page.evaluate(hash => {location.hash=hash},otherHash);
      await page.locator('.conv-header h2',{hasText:other.title}).waitFor();
      received = 3;
      await holdChunk.fulfill({json:{...session,received_bytes:3}});
      const draftKey = `convault.draft.u1.${originSpace ? 's7.' : ''}uploads:${origin.id}`;
      await page.waitForFunction(({key,fail}) => {
        const v=JSON.parse(localStorage.getItem(key) ?? 'null')?.v?.[0];
        return fail ? v?.error?.includes('Synthetic upload failure') : v?.attachment?.id==='att_scope';
      },{key:draftKey,fail});
      const paths = requests.map(([path]) => path), upload = '/api/upload-sessions/upl_scope';
      assert.deepEqual([...new Set(paths.filter(path => path !== upload))], [
        `/api/conversations/${origin.id}/upload-sessions`, upload + '/chunks/0', upload + '/chunks/3', upload + '/complete']);
      // Without a lost reply there is no recovery, and no request is sent twice.
      if (!paths.includes(upload)) assert.equal(requests.length,4);
      for (const [path,query,header] of requests) {
        assert.equal(query,originSpace ? '7' : null,path);
        assert.equal(header,originSpace ? '7' : null,path);
      }
      const otherKey = `convault.draft.u1.${originSpace ? '' : 's7.'}uploads:${origin.id}`;
      assert.equal(await page.evaluate(key => localStorage.getItem(key),otherKey),null);
      // The restored upload can render before the sidebar GET finishes. Reloading
      // then aborts that unrelated request in WebKit. Still switch during chunk 0.
      const listReady = page.waitForResponse(response => {
        const url = new URL(response.url());
        return url.pathname === '/api/conversations' &&
          url.searchParams.get('space_id') === (originSpace ? String(originSpace) : null);
      });
      await page.evaluate(hash => {location.hash=hash},originHash);
      await page.locator(fail ? '.pending.error' : '.pending.done').waitFor();
      const response = await listReady;
      assert.ok(response.ok());
      assert.equal(await response.finished(), null);
      await page.reload();
      await page.locator(fail ? '.pending.error' : '.pending.done').waitFor();
      assert.deepEqual(errors,[]);
      await context.close();
      console.log(`${engineName}: ${originSpace ? 'shared' : 'personal'} upload ${fail ? 'failure' : 'success'} survives switch and reload`);
    }
  } finally {await browser.close();}
}

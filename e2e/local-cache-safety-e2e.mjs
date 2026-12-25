/** Regression coverage for directory writes, account cancellation, DB upgrades and Office routing.
 * Run against Vite: BASE_URL=http://127.0.0.1:5208 node e2e/local-cache-safety-e2e.mjs
 */
import assert from 'node:assert/strict';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const base = process.env.BASE_URL || 'http://127.0.0.1:5208';
const browser = await chromium.launch();
const deadline = setTimeout(() => void browser.close(), 90_000);
try {
  // Office links are offered only on macOS and Windows, so the result must not depend on the test machine.
  const context = await browser.newContext({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36' });
  await context.route('**/qa-cache-blank', r => r.fulfill({contentType:'text/html',body:'<html><body></body></html>'}));
  const page = await context.newPage();
  await page.goto(`${base}/qa-cache-blank`);
  const files = await page.evaluate(async () => {
    const scope = await import('/src/storageScope.ts');
    const cache = await import('/src/localFileCache.ts');
    scope.setStorageUserId(99124);
    cache.setLocalCachePrefs({clearOnLogout:true});
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle('qa-bound-directory', {create:true});
    window.showDirectoryPicker = async () => dir;
    await cache.bindLocalDirectory();
    const originalFetch = window.fetch.bind(window);
    window.fetch = async (url, opts) => String(url).includes('/api/attachments/qa-')
      ? new Response(String(url).includes('qa-first')?'FIRST FILE':'SECOND FILE', {headers:{'content-type':'text/plain'}})
      : originalFetch(url, opts);
    const a = {attachmentId:'qa-first',sha256:'a',originalName:'report.txt',conversationId:'conv-first',conversationTitle:'研发项目',sizeBytes:10,mime:'text/plain'};
    const b = {...a,attachmentId:'qa-second',sha256:'b',conversationId:'conv-second'};
    async function fileAt(path) {
      const [folder, name] = path.split('/');
      return (await dir.getDirectoryHandle(folder)).getFileHandle(name);
    }
    const first = await cache.syncAttachmentToBoundDirectory(a);
    const repeat = await cache.syncAttachmentToBoundDirectory(a);
    const firstFile = await fileAt(first.relativePath);
    const edit = await firstFile.createWritable(); await edit.write('LOCAL USER EDIT'); await edit.close();
    const second = await cache.syncAttachmentToBoundDirectory(b);
    const sameConversation = await cache.syncAttachmentToBoundDirectory({...b,conversationId:a.conversationId});
    const resaved = await cache.syncAttachmentToBoundDirectory(a);
    const editKept = await (await firstFile.getFile()).text();
    const replacement = await (await (await fileAt(resaved.relativePath)).getFile()).text();
    let anchorDownloads = 0;
    HTMLAnchorElement.prototype.click = () => {anchorDownloads++;};
    const cancellations = [];
    for (const scenario of ['logout-directory', 'logout-write', 'unbind-write', 'account-roundtrip', 'clear-write']) {
      scope.setStorageUserId(99124);
      await cache.bindLocalDirectory();
      await cache.cacheAttachmentToLocal(a);
      let started, resume;
      const gate = new Promise(r => resume=r), reached = new Promise(r=>started=r);
      const proto = FileSystemDirectoryHandle.prototype;
      const original = proto.getDirectoryHandle;
      const writeProto = FileSystemWritableFileStream.prototype;
      const originalWrite = writeProto.write;
      let touched;
      if (scenario === 'logout-directory') {
        proto.getDirectoryHandle = async function(name, opts) {
          if (this.name === dir.name) {touched=name;started();await gate;}
          return original.call(this,name,opts);
        };
      } else {
        writeProto.write = async function(data) {started();await gate;return originalWrite.call(this,data);};
      }
      const before = new Set();
      async function paths() {
        const out=[];
        for await (const [name, sub] of dir.entries()) if(sub.kind==='directory') {
          for await (const [f,h] of sub.entries()) if(h.kind==='file') out.push(`${name}/${f}`);
        }
        return out;
      }
      for (const path of await paths()) before.add(path);
      const saving = cache.saveAttachmentToDisk({...a,conversationTitle:scenario,conversationId:scenario});
      await reached;
      if (scenario==='unbind-write') await cache.unbindLocalDirectory();
      else if (scenario==='clear-write') await cache.clearAllLocalCache(99124);
      else {
        scope.setStorageUserId(null);
        if(scenario==='account-roundtrip') scope.setStorageUserId(99124);
      }
      resume(); await saving;
      proto.getDirectoryHandle = original;
      writeProto.write = originalWrite;
      cancellations.push({scenario, newFiles:(await paths()).filter(p=>!before.has(p))});
    }
    // A picker returned after logout must not restore the old account's binding.
    scope.setStorageUserId(99124);
    let releasePicker, pickerStarted;
    const picked = new Promise(r=>pickerStarted=r);
    window.showDirectoryPicker = () => {pickerStarted();return new Promise(r=>releasePicker=r);};
    const binding = cache.bindLocalDirectory();
    await picked; scope.setStorageUserId(null); releasePicker(dir); await binding;
    const staleBinding = await cache.getBoundDirectoryName(99124);
    await cache.clearAllLocalCache(99124);
    await root.removeEntry('qa-bound-directory',{recursive:true});
    return {distinct:first.relativePath!==second.relativePath,
      distinctInSameConversation:first.relativePath!==sameConversation.relativePath,
      reused:first.relativePath===repeat.relativePath,
      resavedSeparately:resaved.relativePath!==first.relativePath, editKept,replacement,
      cancellations,anchorDownloads,staleBinding};
  });
  assert.equal(files.distinct,true);assert.equal(files.distinctInSameConversation,true);
  assert.equal(files.reused,true);assert.equal(files.resavedSeparately,true);
  assert.equal(files.editKept,'LOCAL USER EDIT');assert.equal(files.replacement,'FIRST FILE');
  for(const c of files.cancellations) assert.deepEqual(c.newFiles,[],c.scenario);
  assert.equal(files.anchorDownloads,0);assert.equal(files.staleBinding,null);
  console.log('PASS folder identity, unchanged reuse, preserve local edits, cancellation at directory/write/picker boundaries');

  const office = await page.evaluate(async()=>{
    const scope=await import('/src/storageScope.ts'),api=await import('/src/api.ts'),cache=await import('/src/localFileCache.ts');
    scope.setStorageUserId(99125);
    const requests=[],launches=[];
    HTMLAnchorElement.prototype.click=function(){launches.push(this.href);};
    window.fetch=async(url,opts)=>{requests.push({space:opts.headers['X-Convault-Space']??null,url:String(url)});return new Response(JSON.stringify({url:'/dl/cvd_test'}),{headers:{'Content-Type':'application/json'}});};
    for(const [active, entry] of [[null,42],[77,42],[77,null]]) {
      api.setActiveSpaceId(active);
      await cache.openInLocalOfficeApp('office-test','shared.docx',null,entry);
      if(api.getActiveSpaceId()!==active)throw new Error('global workspace changed');
    }
    api.setActiveSpaceId(42);scope.setStorageSpaceId(42);
    const downloading = cache.saveAttachmentToDisk({attachmentId:'uncached',sha256:'x',originalName:'file.txt',sizeBytes:1});
    api.setActiveSpaceId(77);scope.setStorageSpaceId(77);
    await downloading;
    const downloadWorkspace = new URL(launches.pop()).searchParams.get('space_id');
    // Logout during URL grant must not launch the old account's document.
    window.fetch=async()=>{scope.setStorageUserId(null);return new Response(JSON.stringify({url:'/dl/cvd_old'}),{headers:{'Content-Type':'application/json'}});};
    let cancelled=false;
    try {await cache.openInLocalOfficeApp('office-test','shared.docx',null,42);}catch(e){cancelled=e.name==='AbortError';}
    return {requests,launches,cancelled,downloadWorkspace};
  });
  assert.deepEqual(office.requests.map(r=>r.space),['42','42',null]);
  assert.deepEqual(office.requests.map(r=>new URL(r.url,base).searchParams.get('space_id')),['42','42',null]);
  assert.equal(office.launches.length,3);assert.equal(office.cancelled,true);assert.equal(office.downloadWorkspace,'42');
  console.log('PASS Office explicit shared/personal workspace and logout cancellation');
  await context.close();

  const upgradeContext = await browser.newContext();
  await upgradeContext.route('**/qa-cache-blank',r=>r.fulfill({contentType:'text/html',body:'<html><body></body></html>'}));
  const old = await upgradeContext.newPage();await old.goto(`${base}/qa-cache-blank`);
  await old.evaluate(()=>new Promise((resolve,reject)=>{
    const req=indexedDB.open('convault_local_cache_v1',1);
    req.onupgradeneeded=()=>{for(const name of ['entries','blobs'])req.result.createObjectStore(name,{keyPath:'cacheKey'}).createIndex('by_user','userId');};
    req.onsuccess=()=>{window.legacyDb=req.result;resolve();};req.onerror=()=>reject(req.error);
  }));
  const upgraded=await upgradeContext.newPage();await upgraded.goto(`${base}/qa-cache-blank`);
  const blocked=await upgraded.evaluate(async()=>{
    const scope=await import('/src/storageScope.ts'),cache=await import('/src/localFileCache.ts');scope.setStorageUserId(99126);
    const result=await Promise.race([cache.getBoundDirectoryName().then(()=> 'settled'),new Promise(r=>setTimeout(()=>r('hung'),1500))]);
    return {result,notice:cache.localCacheStorageNotice()};
  });
  assert.equal(blocked.result,'settled');assert.ok(blocked.notice);
  // A second new tab queues behind the first blocked upgrade; it may never get onblocked.
  const queued = await upgradeContext.newPage(); await queued.goto(`${base}/qa-cache-blank`);
  const queuedWait = await queued.evaluate(async()=>{
    const scope=await import('/src/storageScope.ts'),cache=await import('/src/localFileCache.ts');scope.setStorageUserId(99127);
    return await Promise.race([cache.getBoundDirectoryName().then(()=>cache.localCacheStorageNotice()),new Promise(r=>setTimeout(()=>r('hung'),3500))]);
  });
  assert.ok(queuedWait); assert.notEqual(queuedWait,'hung');
  // Exercise the actual settings component's recovery notice too.
  await upgraded.evaluate(async()=>{
    const RefreshRuntime=(await import('/@react-refresh')).default;
    RefreshRuntime.injectIntoGlobalHook(window);
    window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>type=>type;window.__vite_plugin_react_preamble_installed__=true;
    const React=(await import('/node_modules/.vite/deps/react.js')).default;
    const ReactDOM=(await import('/node_modules/.vite/deps/react-dom_client.js')).default;
    const {default:Manager}=await import('/src/components/LocalCacheManager.tsx');
    ReactDOM.createRoot(document.body).render(React.createElement(Manager));
  });
  await upgraded.getByRole('status').filter({hasText:blocked.notice}).waitFor();
  await old.evaluate(()=>window.legacyDb.close());
  await upgraded.waitForFunction(async()=>(await import('/src/localFileCache.ts')).localCacheStorageNotice()===null);
  await upgraded.getByRole('status').filter({hasText:blocked.notice}).waitFor({state:'detached'});
  await queued.waitForFunction(async()=>(await import('/src/localFileCache.ts')).localCacheStorageNotice()===null);
  // A subsequent upgrade must not be blocked by this new release's connection.
  await old.evaluate(()=>new Promise((resolve,reject)=>{
    const req=indexedDB.open('convault_local_cache_v1',3);
    req.onsuccess=()=>{req.result.close();resolve();};req.onerror=()=>reject(req.error);
  }));
  console.log('PASS IndexedDB legacy blocked upgrade notice, automatic recovery and versionchange connection closure');
  await upgradeContext.close();
} finally { clearTimeout(deadline); await browser.close(); }

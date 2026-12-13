import assert from 'node:assert/strict';
import {chromium} from 'playwright';
const browser=await chromium.launch();
const base=process.env.BASE_URL||'http://127.0.0.1:5209';
try {
 const ctx=await browser.newContext();
 await ctx.route('**/qa-blank',r=>r.fulfill({contentType:'text/html',body:'<body></body>'}));
 const pages=await Promise.all([ctx.newPage(),ctx.newPage()]);
 await Promise.all(pages.map(p=>p.goto(base+'/qa-blank')));
 await pages[0].evaluate(async()=>{
  const scope=await import('/src/storageScope.ts'), cache=await import('/src/localFileCache.ts'); scope.setStorageUserId(71123);
  const root=await navigator.storage.getDirectory();
  window.showDirectoryPicker=async()=>root.getDirectoryHandle('race-root',{create:true});
  await cache.bindLocalDirectory();
 });
 let arrived=0,release; const gate=new Promise(r=>release=r);
 await ctx.exposeBinding('beforeFileCreate',async()=>{if(++arrived===2)release(); await gate;});
 const timeout=setTimeout(()=>release(),5000);
 const results=await Promise.all(pages.map((p,i)=>p.evaluate(async i=>{
  const scope=await import('/src/storageScope.ts'), cache=await import('/src/localFileCache.ts');scope.setStorageUserId(71123);
  const nativeFetch=fetch;window.fetch=(u,o)=>String(u).includes('/api/attachments/')?Promise.resolve(new Response('DOCUMENT-'+i)):nativeFetch(u,o);
  const get=FileSystemDirectoryHandle.prototype.getFileHandle;
  FileSystemDirectoryHandle.prototype.getFileHandle=async function(n,o){if(n==='report.txt'&&o?.create)await window.beforeFileCreate();return get.call(this,n,o);};
  try{return await cache.syncAttachmentToBoundDirectory({attachmentId:'race-'+i,sha256:String(i),originalName:'report.txt',conversationId:'same-thread',conversationTitle:'Same title',sizeBytes:10,mime:'text/plain'});}catch(e){return {error:String(e)};}
 },i)));
 clearTimeout(timeout);
 assert.ok(results.every(r=>r?.relativePath),'Both saves must succeed: '+JSON.stringify(results));
 assert.notEqual(results[0].relativePath,results[1].relativePath,'Concurrent saves must not overwrite or delete each other');
 for(let i=0;i<2;i++){
  const content=await pages[0].evaluate(async path=>{let d=await (await navigator.storage.getDirectory()).getDirectoryHandle('race-root');let parts=path.split('/');d=await d.getDirectoryHandle(parts[0]);return (await (await d.getFileHandle(parts[1])).getFile()).text();},results[i].relativePath);
  assert.equal(content,'DOCUMENT-'+i);
 }
 console.log('PASS concurrent tabs preserve both different files');
}finally{await browser.close();}

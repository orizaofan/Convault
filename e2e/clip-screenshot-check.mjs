import assert from "node:assert/strict";

export async function checkScreenshot({page, open, until, clips, uploads, shots, worker, testCapture}) {
  await page.evaluate(() => {
    document.body.innerHTML = '<div style="height:100vh;background:#fa3232"></div><div style="height:100vh;background:#23bb44"></div><div style="height:162px;background:#3761dc"></div>';
    document.body.style.margin = "0";
    window.scrollTo(0, 105);
  });
  const popup = await open();
  const run = popup.evaluate;
  const visible = 'document.querySelector(\'[data-mode="screenshot"]\').click()';
  async function capture(action) {
    await run(action);
    await until(() => run('document.querySelector("#shot-info.err") || document.querySelector("#shot-image").naturalWidth > 0 ? true : false'));
    assert.equal(await run('!!document.querySelector("#shot-info.err")'), false, await run('document.body.innerText'));
    assert(await run('document.querySelector("#btn-clip:enabled").getBoundingClientRect().bottom <= innerHeight'));
    assert(await run('document.querySelector("#shot-download").href.startsWith("blob:")'));
  }
  const start = clips.length;
  assert.equal(await run('document.querySelector("#shot-image").hasAttribute("src")'),false);
  if (!testCapture) {
    await run(visible);
    await until(() => run('!!document.querySelector("#shot-info.err")'));
    assert.match(await run('document.body.innerText'),/浏览器工具栏/);
    assert(await run('document.querySelector("#btn-clip").disabled'));
    assert.equal(shots.files.length,0);
    await popup.close();
    return;
  }
  await capture(visible);
  const {width,height} = page.viewportSize();
  assert.equal(await run('document.querySelector("#shot-image").naturalHeight'),height);
  assert.equal(shots.files.length,0);
  assert.equal(clips.length,start);
  shots.failUpload=true;
  const trySave=async () => {
    await run('document.querySelector("#btn-clip").click()');
    await until(()=>run('!document.querySelector("#btn-clip").disabled'));
    assert(await run('!!document.querySelector("#clip-status.err")'));
    assert.equal(clips.length,start);
  };
  await trySave();
  shots.failUpload=false;
  shots.failWrite=true;
  await trySave();
  assert.equal(shots.files.length,1);
  shots.failWrite=false;
  const first = await popup.save();
  assert.equal(shots.files.length,1);
  assert.equal(first.url,page.url());
  assert.equal(first.markdown,"");
  assert.equal(first.selection,"");
  assert.deepEqual(first.attachment_ids,["attachment_"+uploads.length]);
  assert.match(uploads.at(-1),/screenshot-ordinary.test-\d+\.png/);
  await capture('document.querySelector("#shot-full").click()');
  assert.equal(await page.evaluate(()=>scrollY),105);
  await run('document.querySelector("#conv-select").value="__new__";document.querySelector("#new-conv-title").value="Screenshots";document.querySelector("#clip-note").value="Whole page"');
  const long = await popup.save();
  assert.notEqual(first.request_id,long.request_id);
  assert.equal(long.note,"Whole page");
  assert.equal(long.conversation_id,"conv_new");
  assert.match(uploads.at(-1),/conv_new\/upload/);
  assert.equal(shots.files.length,2);
  const png = shots.files[1];
  assert.equal(png.toString("ascii",1,4),"PNG");
  assert.equal(png.readUInt32BE(16),width);
  assert.equal(png.readUInt32BE(20),2*height+162);
  const pixels = await page.evaluate(async ({data,height})=>{
    const img = new Image();
    img.src = "data:image/png;base64,"+data;
    await img.decode();
    const canvas=document.createElement("canvas");
    canvas.width=img.width;
    canvas.height=img.height;
    const ctx=canvas.getContext("2d");
    ctx.drawImage(img,0,0);
    return [0,height-1,height,2*height-1,2*height,2*height+161].map(y=>[...ctx.getImageData(30,y,1,1).data].slice(0,3));
  },{data:png.toString("base64"),height});
  assert.deepEqual(pixels,[[250,50,50],[250,50,50],[35,187,68],[35,187,68],[55,97,220],[55,97,220]]);
  await run('document.querySelector(\'[data-mode="bookmark"]\').click()');
  assert(!await run('document.querySelector("#shot-image").hasAttribute("src")'));
  assert.deepEqual((await popup.save()).attachment_ids,[]);
  await page.evaluate(()=>history.pushState({}, "", "/changed"));
  await run(visible);
  await until(()=>run('!!document.querySelector("#shot-info.err")'));
  assert.match(await run('document.body.innerText'),/网页或标签页已变化/);
  assert(await run('document.querySelector("#btn-clip").disabled'));
  assert.equal(shots.files.length,2);
  assert(!await worker.evaluate(async()=>/image\/png;base64|blob:chrome-extension/.test(JSON.stringify(await chrome.storage.session.get(null)))));
  await popup.close();
  console.log("Screenshot: visible PNG, full height, seam pixels, scroll restoration, upload error, retry and mode change passed");
}

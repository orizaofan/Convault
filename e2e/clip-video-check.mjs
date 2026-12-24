import assert from "node:assert/strict";

// Real content script, popup and transfer tab. Google, X CDN and Convault are isolated fixtures.
export async function checkVideo({page, context, card, open, clips, worker}) {
  const lookups = [];
  await context.route("https://cdn.syndication.twimg.com/tweet-result?*", async route => {
    const req = route.request();
    const params = new URL(req.url()).searchParams;
    assert(params.get("token"));
    assert(!req.headers().authorization && !req.headers().cookie && !req.headers().referer);
    const id = params.get("id");
    lookups.push(id);
    if (id === "912") return route.fulfill({status:404, body:""});
    const variants = [{content_type:"application/x-mpegURL",url:"https://video.twimg.com/live.m3u8"}];
    if (id === "911") variants.push(
      {content_type:"video/mp4",bitrate:300,url:"https://video.twimg.com/vid/640x360/b.mp4"},
      {content_type:"video/mp4",bitrate:900,url:"https://video.twimg.com/vid/1920x1080/a.mp4?test=1"},
      {content_type:"video/mp4",bitrate:999,url:"https://example.org/other.mp4"},
    );
    await route.fulfill({json:{__typename:"Tweet",id_str:id,mediaDetails:[
      {type:"video",media_url_https:"https://pbs.twimg.com/amplify_video_thumb/789/img/a.jpg",video_info:{variants}}
    ]}});
  });
  const quote = card("bob", "912", "Secondary", '<video src="blob:https://x.com/blob"></video>');
  const videoPost = card("cam", "911", "Lake", '<video poster="https://pbs.twimg.com/amplify_video_thumb/789/img/b.jpg" src="blob:https://x.com/lake"></video>' + quote);
  await page.locator("main").evaluate((el, html) => el.insertAdjacentHTML("beforeend", html), videoPost);
  const popup = await open(6);
  const initial = clips.length;
  assert.match(await popup.evaluate("document.body.innerText"), /2 个视频 · 下一步自动查找公开 MP4/);
  assert.deepEqual(lookups, []);
  assert.equal(await popup.evaluate('document.getElementById("x-video").checked'), false);
  const tabPromise = context.waitForEvent("page");
  await popup.evaluate('document.getElementById("x-video").click();document.getElementById("btn-clip").click()');
  const video = await tabPromise;
  video.on("pageerror", err => console.error("transfer tab", err.message));
  await video.locator("#videos select").nth(1).waitFor();
  assert.deepEqual(lookups.sort(), ["911","912"]);
  assert.deepEqual(await video.locator("#videos select").first().locator("option").allTextContents(),
    ["直接下载 · 1080p","直接下载 · 360p","选择本地 MP4","使用 Drive 链接","仅保留原帖链接"]);
  const matching = await video.evaluate(() => {
    const variants = [{content_type:"video/mp4",url:"https://video.twimg.com/second.mp4"}];
    const second = {media_url_https:"https://pbs.twimg.com/ext_tw_video_thumb/222/img/b.jpg",video_info:{variants}};
    const first = {media_url_https:"https://pbs.twimg.com/ext_tw_video_thumb/111/img/a.jpg",video_info:{
      variants:[{content_type:"video/mp4",url:"https://video.twimg.com/first.mp4"}]
    }};
    const player = {thumb:"222",playerCount:2};
    return [
      publicMp4s(player, [first, second]),
      publicMp4s({playerCount:2}, [first, second]),
      publicMp4s(player, [first]),
      publicMp4s(player, [{...second,additional_media_info:{allow_download:false}}]),
      publicMp4s(player, [{...second,ext_media_availability:{status:"Unavailable"}}]),
    ];
  });
  assert.deepEqual(matching, [["https://video.twimg.com/second.mp4"], [], [], [], []]);
  assert.equal(await video.locator("#videos select").first().inputValue(), "direct");
  assert.equal(await video.locator("#videos select").last().inputValue(), "file");
  assert.equal(await video.locator("#btn-clip").isDisabled(), true);
  assert.equal(clips.length, initial);
  assert.equal(await video.locator("#client,#redirect,#cfg-token,#connect").count(), 0);
  await video.evaluate(() => {
    const realFetch = window.fetch;
    const trace = window.trace = { puts: [], folders: [], files: [], cdn: 0, posts: [] };
    window.failStage = "download";
    const objects = new Map();
    const result = (id, extra={}) => ({id, ownedByMe:true, shared:false, trashed:false, ...extra});
    let meta;
    let received = 0;
    window.fetch = async (input, init) => {
      const url = new URL(input);
      if (url.hostname === "127.0.0.1") {
        trace.posts.push(JSON.parse(init.body));
        if (trace.posts.length === 1) return new Response("retry",{status:503});
        return realFetch(input, init);
      }
      if (url.hostname === "video.twimg.com") {
        if (init.credentials !== "omit" || init.headers?.Authorization || url.pathname !== "/vid/1920x1080/a.mp4") throw Error("CDN");
        if (window.failStage === "download") return new Response(null, {status:403});
        trace.cdn++;
        const bytes = new Uint8Array(8 * 1024 * 1024 + 42);
        bytes.set(new TextEncoder().encode("ftypisom"),4);
        return new Response(bytes, {headers:{"Content-Type":"video/mp4"}});
      }
      if (url.hostname !== "www.googleapis.com" || init.headers.Authorization !== "Bearer fake-only") throw Error("unexpected fetch");
      if (url.pathname.endsWith("/about")) return Response.json({user:{permissionId:"abc",emailAddress:"fixture@example.com"}});
      if (url.pathname.endsWith("/generateIds")) return Response.json({ids:["video_" + trace.files.length]});
      if (url.pathname === "/drive/v3/files") {
        if (window.failStage === "drive") return new Response(null, {status:403});
        if (init.method === "POST") {
          const data = JSON.parse(init.body);
          trace.folders.push(data.name);
          const folder = result("dir_" + trace.folders.length);
          objects.set(data.name,folder);
          return Response.json(folder);
        }
        const q = url.searchParams.get("q");
        const files = [...objects.entries()].filter(([key])=>q.includes("'" + key + "'")).map(([,obj])=>obj);
        return Response.json({files});
      }
      if (url.pathname !== "/upload/drive/v3/files") throw Error("unexpected path");
      if (init.method === "POST") {
        meta = JSON.parse(init.body);
        trace.files.push(meta.name);
        received = 0;
        return new Response(null,{headers:{Location:"https://www.googleapis.com/upload/drive/v3/files?upload_id=fake"}});
      }
      const range = init.headers["Content-Range"];
      trace.puts.push(range);
      const total = Number(range.split("/")[1]);
      received += init.body.size;
      if (trace.puts.length === 1) throw new TypeError("lost response");
      if (received < total) return new Response(null,{status:308,headers:{Range:"bytes=0-"+(received-1)}});
      if (received !== total) throw Error("repeated bytes");
      const file = result(meta.id,{size:String(total)});
      objects.set(meta.appProperties.convaultVideo,file);
      return Response.json(file);
    };
  });
  const file = video.locator('input[type="file"]').last();
  await file.setInputFiles({name:"quote.mp4",mimeType:"video/mp4",buffer:Buffer.from("0000ftypisom0000")});
  const settingTab = context.waitForEvent("page");
  await video.locator("#drive-settings").click();
  const settings = await settingTab;
  await settings.locator("#client").waitFor();
  assert.match(settings.url(), /settings.html#drive$/);
  assert(await settings.locator("#cfg-token").isHidden());
  assert(await settings.locator("#redirect").inputValue());
  if (process.env.SETTINGS_SCREENSHOT) await settings.screenshot({path:process.env.SETTINGS_SCREENSHOT,fullPage:true});
  await settings.evaluate(() => {
    let attempt = 0;
    chrome.identity.launchWebAuthFlow = async ({url}) => {
      const q = new URL(url).searchParams;
      if (q.get("scope") !== "https://www.googleapis.com/auth/drive.file") throw Error("scope");
      const state = ++attempt === 1 ? "wrong" : q.get("state");
      return q.get("redirect_uri") + "#" + new URLSearchParams({access_token: "fake-only", scope:q.get("scope"), expires_in:"3600", state});
    };
    window.fetch = async (input, init) => {
      if (new URL(input).pathname !== "/drive/v3/about" || init.headers.Authorization !== "Bearer fake-only") throw Error("unexpected fetch");
      return Response.json({user:{permissionId:"abc",emailAddress:"fixture@example.com"}});
    };
  });
  await settings.locator("#client").fill("local-test.apps.googleusercontent.com");
  await settings.locator("#connect").click();
  await settings.getByText("未获得 Google Drive 文件授权", {exact:false}).waitFor();
  await settings.locator("#connect").click();
  await settings.getByText("fixture@example.com").waitFor();
  await video.getByText(/fixture@example.com/).waitFor();
  assert(await video.locator("#btn-clip").isEnabled());
  await settings.locator("#disconnect").click();
  await video.getByText(/上传视频前/).waitFor();
  assert(await video.locator("#btn-clip").isDisabled());
  await settings.locator("#connect").click();
  await video.getByText(/fixture@example.com/).waitFor();
  await settings.close();
  await video.bringToFront();
  assert.equal(await file.evaluate(el => el.files[0].name),"quote.mp4");
  if (process.env.CLIP_SCREENSHOT) await video.screenshot({path: process.env.CLIP_SCREENSHOT,fullPage:true});
  await video.locator("#btn-clip").click();
  await video.getByText("下载 MP4 · 失败", {exact:true}).waitFor();
  await video.evaluate(() => { window.failStage = "drive"; });
  await video.locator("#btn-clip").click();
  await video.getByText("上传到 Google Drive · 失败", {exact:true}).waitFor();
  assert.equal(clips.length, initial);
  await video.evaluate(() => { window.failStage = null; });
  await file.setInputFiles({name:"invalid.mp4",mimeType:"video/mp4",buffer:Buffer.from("bad")});
  await video.locator("#btn-clip").click();
  await video.getByText("读取本地文件 · 失败", {exact:true}).waitFor();
  assert.equal(clips.length, initial);
  await file.setInputFiles({name:"quote.mp4",mimeType:"video/mp4",buffer:Buffer.from("0000ftypisom0000")});
  await video.locator("#btn-clip").click();
  await video.getByText(/剪藏失败.*503/).waitFor({timeout:10000}).catch(async e => {
    console.error(await video.locator("body").innerText());
    throw e;
  });
  assert.equal(clips.length, initial);
  await video.locator("#btn-clip").click();
  await video.locator("#clip-done").waitFor();
  const trace = await video.evaluate(() => window.trace);
  assert.deepEqual(trace.folders, ["Convault", "X", "2026-11"]);
  assert.deepEqual(trace.files, ["@cam_911.mp4", "@bob_912.mp4"]);
  assert.deepEqual(trace.puts, ["bytes 0-8388607/8388650","bytes */8388650","bytes 8388608-8388649/8388650","bytes 0-15/16"]);
  assert.deepEqual(trace.posts[0],trace.posts[1]);
  assert.equal(trace.cdn, 2);
  assert.equal(clips.length, initial+1);
  const saved = clips.at(-1);
  assert.equal(saved.url, "https://x.com/cam/status/911");
  assert.match(saved.markdown,/drive.google.com\/file\/d\/video_0\/view/);
  assert.match(saved.markdown,/drive.google.com\/file\/d\/video_1\/view/);
  assert.doesNotMatch(JSON.stringify(saved),/twimg|fake-only|upload_id|视频请在原帖中查看/);
  assert.doesNotMatch(await worker.evaluate(async () => JSON.stringify(await chrome.storage.local.get(null))), /fake-only/);
  const session = await worker.evaluate(async () => {
    const { driveGrant, ...rest } = await chrome.storage.session.get(null);
    return { active: !!driveGrant?.expiresAt, rest: JSON.stringify(rest) };
  });
  assert(session.active);
  assert.doesNotMatch(session.rest, /fake-only|upload_id|vid\/a\.mp4/);
  await video.close();
  await page.bringToFront();
  // No OAuth required to attach a user-supplied file link. Never resolve a
  // player marked no-download or a third-party host.
  const restricted = card("cam", "913", "Alpine",
    '<video controlslist="nodownload" src="https://video.twimg.com/vid/b.mp4"></video>' +
    '<video src="https://example.org/b.mp4"></video>');
  await page.locator("main").evaluate((el, html) => el.insertAdjacentHTML("beforeend", html), restricted);
  const second = await open(7);
  assert.match(await second.evaluate("document.body.innerText"), /2 个视频 · 无 MP4 直链/);
  const manualPromise = context.waitForEvent("page");
  await second.evaluate('document.getElementById("x-video").click();document.getElementById("btn-clip").click()');
  const manual = await manualPromise;
  const menus = manual.locator("#videos select");
  await menus.nth(1).waitFor();
  assert(!lookups.includes("913"));
  await manual.getByText(/fixture@example.com/).waitFor();
  await worker.evaluate(async () => {
    const {driveGrant} = await chrome.storage.session.get("driveGrant");
    await chrome.storage.session.set({driveGrant:{...driveGrant, expiresAt:Date.now()-1000}});
  });
  await manual.getByText(/上传视频前/).waitFor();
  assert(await manual.locator("#btn-clip").isDisabled());
  await menus.first().selectOption("link");
  await menus.last().selectOption("skip");
  assert(await manual.locator("#drive").isHidden());
  const input = manual.locator('input[type="url"]').first();
  await input.fill("https://example.org/file/d/no/view");
  await manual.locator("#btn-clip").click();
  await manual.getByText(/请输入形如/).waitFor();
  assert.equal(clips.length,initial+1);
  await input.fill("https://drive.google.com/file/d/manual_file/view?usp=sharing");
  await manual.locator("#btn-clip").click();
  await manual.locator("#clip-done").waitFor();
  assert.match(clips.at(-1).markdown,/manual_file\/view\)/);
  assert.doesNotMatch(clips.at(-1).markdown,/usp=sharing/);
  await manual.close();
  await page.bringToFront();
  // A streaming-only post must never imply a file was uploaded.
  const stream = card("openai", "914", "Streaming", '<video src="blob:https://x.com/stream"></video>');
  await page.locator("main").evaluate((el, html) => el.insertAdjacentHTML("beforeend", html), stream);
  const third = await open(8);
  assert.match(await third.evaluate("document.body.innerText"), /1 个视频 · 下一步自动查找公开 MP4/);
  const streamPromise = context.waitForEvent("page");
  await third.evaluate('document.getElementById("x-video").click();document.getElementById("btn-clip").click()');
  const archive = await streamPromise;
  await archive.locator(".no-direct").waitFor();
  assert(lookups.includes("914"));
  assert(await archive.locator('option[value="direct"]').isDisabled());
  assert.equal(await archive.locator("#videos select").inputValue(), "file");
  assert(await archive.locator("#btn-clip").isDisabled());
  if (process.env.STREAM_SCREENSHOT) await archive.screenshot({path: process.env.STREAM_SCREENSHOT, fullPage:true});
  await archive.locator(".skip-video").click();
  assert(await archive.locator('#drive').isHidden());
  assert(await archive.locator('input[type="file"]').isHidden());
  assert.equal(clips.length, initial+2);
  await archive.getByRole("button", {name:"剪藏帖子（不上传视频）"}).click();
  await archive.getByText("已剪藏帖子，未附视频").waitFor();
  assert.equal(clips.length, initial+3);
  assert.match(clips.at(-1).markdown, /https:\/\/x.com\/openai\/status\/914/);
  assert.doesNotMatch(JSON.stringify(clips.at(-1)), /drive.google.com|blob:|\.mp4/);
  await archive.close();
  await page.bringToFront();
  console.log("Drive video: direct, local, quote, consent, resumable upload, retry, manual link and streaming-only post passed");
}

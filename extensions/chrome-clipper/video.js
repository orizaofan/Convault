function videoName(v) {
  const handle = (v.handle || v.parent.handle || "X").replace(/[^a-z0-9_]/gi, "_");
  const id = v.id || v.parent.id + "_quote";
  const suffix = v.index ? "_" + (v.index + 1) : "";
  const date = /^\d{4}-\d{2}-/.test(v.date) ? v.date : new Date().toISOString();
  return { ...v, month: date.slice(0, 7), name: `@${handle}_${id}${suffix}.mp4` };
}

async function readMP4(source) {
  let file = source;
  if (typeof source === "string") {
    if (!xMp4Url(source)) {
      throw new Error("没有可用的 MP4 直链，请选择已下载的文件。");
    }
    const response = await fetch(source, {
      credentials: "omit", referrerPolicy: "no-referrer", redirect: "error",
      signal: AbortSignal.timeout(600000),
    });
    if (response.status !== 200 || !/^(video\/mp4|application\/octet-stream)\b/i.test(response.headers.get("Content-Type") || "")) {
      throw new Error("下载失败，请在 X 查看能否下载并改选本地 MP4。");
    }
    file = await response.blob();
    const size = Number(response.headers.get("Content-Length"));
    if (size && size !== file.size) throw new Error("下载不完整，请重试。");
  }
  if (!file || file.size < 12 || await file.slice(4, 8).text() !== "ftyp") {
    throw new Error("文件缺少 MP4 容器标记，请重新选择。");
  }
  return file;
}

function videoRow(video, refresh) {
  const node = $("video-template").content.firstElementChild.cloneNode(true);
  const select = node.querySelector("select");
  const file = node.querySelector('[type="file"]');
  const link = node.querySelector('[type="url"]');
  const progress = node.querySelector(".progress");
  const hint = node.querySelector(".no-direct");
  const original = node.querySelector(".original");
  node.querySelector(".file-name").textContent = (video.quote ? "引用帖 · " : "") + video.name;
  original.href = video.url || video.parent.url;
  for (const [i, url] of (video.variants || []).entries()) {
    const size = new URL(url).pathname.match(/\/(\d{2,5})x(\d{2,5})\//);
    const quality = size ? Math.min(Number(size[1]), Number(size[2])) + "p" : "画质 " + (i + 1);
    if (i === 0) select.options[0].textContent = "直接下载 · " + quality;
    else select.add(new Option("直接下载 · " + quality, "variant-" + i), i);
  }
  select.options[0].disabled = !video.src;
  select.value = video.src ? "direct" : "file";
  function sync() {
    hint.classList.toggle("hidden", !!video.src || select.value === "skip");
    file.classList.toggle("hidden", select.value !== "file");
    link.classList.toggle("hidden", select.value !== "link");
    progress.replaceChildren();
  }
  select.addEventListener("change", () => { sync(); refresh(); });
  node.querySelector(".skip-video").addEventListener("click", () => {
    select.value = "skip";
    sync();
    refresh();
    select.focus();
  });
  file.addEventListener("change", () => progress.replaceChildren());
  link.addEventListener("input", () => progress.replaceChildren());
  sync();
  $("videos").append(node);
  return { video, select, file, link, progress };
}

async function initVideo() {
  const key = "video-" + location.hash.slice(1);
  const fail = (message) => showMsg($("clip-status"), message, "err");
  const job = (await chrome.storage.session.get(key))[key];
  if (!job || job.account !== await accountKey(state.config)) return fail("剪藏已失效或账号已更改，请从原帖重新打开。");
  const tab = await chrome.tabs.getCurrent();
  await chrome.storage.session.set({ ["video-tab-" + tab.id]: key });
  const { form } = job;
  state.tabId = job.tabId;
  form.target = job.target;
  $("title").textContent = form.title;
  $("target").textContent = `保存到${form.convId ? "会话" : "新会话"}「${job.target}」`;
  $("source").href = form.ex.url;
  if (form.ex.videos.some(v => v.lookup && v.id)) {
    $("btn-clip").textContent = "正在从 X 查找公开 MP4…";
    await resolveXVideos(form.ex.videos);
  }
  let drive = null;
  let busy = false;
  const rows = form.ex.videos.map((v) => videoRow(videoName(v), refresh));
  const completed = new Map();
  const needsDrive = () => rows.some((r) => !["link", "skip"].includes(r.select.value));
  function refresh() {
    const upload = needsDrive();
    $("drive").classList.toggle("hidden", !upload);
    $("account").textContent = drive ? "Google Drive · " + (drive.user.emailAddress || drive.user.displayName || "已连接") : "上传视频前，请连接 Google Drive";
    $("drive-settings").textContent = drive ? "设置 ↗" : "前往设置 ↗";
    $("consent").classList.toggle("hidden", !upload);
    $("btn-clip").textContent = upload ? "保存视频并剪藏"
      : rows.some(r => r.select.value === "link") ? "剪藏帖子和 Drive 链接" : "剪藏帖子（不上传视频）";
    $("btn-clip").disabled = busy || (upload && !drive);
  }
  $("editor").disabled = false;
  refresh();
  watchDrive((active) => {
    drive = active;
    if (!busy) refresh();
  });

  $("btn-clip").addEventListener("click", async () => {
    const destination = drive;
    busy = true;
    $("editor").disabled = $("btn-clip").disabled = true;
    hideMsg($("clip-status"));
    let complete = false;
    try {
      const actions = rows.map(({ video, select, file, link, progress }) => {
        const variant = select.value.match(/^variant-(\d+)$/);
        const mode = variant ? "direct" : select.value;
        if (mode === "file" && !file.files[0]) throw new Error(`请为 ${video.name} 选择 MP4，或改用 Drive 链接、仅保留原帖链接。`);
        const url = mode === "link" ? driveLink(link.value) : null;
        const source = mode === "file" ? file.files[0] : variant ? video.variants[variant[1]] : video.src;
        return { video, mode, url, source, progress };
      });
      const links = [];
      for (const { video, mode, url, source, progress } of actions) {
        if (mode === "skip") continue;
        if (!url && (!destination || drive !== destination || Date.now() >= destination.expiresAt)) {
          throw new Error("网盘连接已变化，请确认账号后重试。");
        }
        let href = url;
        // Keep completed transfers even if the next upload or Convault write fails.
        const cached = completed.get(video.key);
        if (!href && cached?.source === source && cached?.owner === destination?.user.permissionId) {
          href = cached.href;
        }
        if (!href) {
          const report = (msg) => { progress.textContent = msg; };
          let stage = mode === "direct" ? "下载 MP4" : "读取本地文件";
          try {
            report(`正在${stage}…`);
            const file = await readMP4(source);
            stage = "上传到 Google Drive";
            href = await destination.upload(file, video, report);
            completed.set(video.key, { source, owner: destination.user.permissionId, href });
          } catch (err) {
            report(`${stage} · 失败`);
            throw new Error(`${video.name} · ${err.message}`);
          }
        }
        const a = document.createElement("a");
        a.href = href;
        a.target = "_blank";
        a.rel = "noreferrer";
        a.textContent = url ? "查看 Drive 文件 ↗" : "已存入 Drive · 打开视频 ↗";
        progress.replaceChildren(a);
        links.push(`- [${video.name}](${href}) · [${video.quote ? "引用来源" : "原帖"}](${video.url || video.parent.url})`);
      }
      if (needsDrive() && drive !== destination) throw new Error("网盘连接已变化，请确认账号后重试。");
      const active = await chrome.storage.local.get(["serverUrl", "token"]);
      if (cleanBase(active.serverUrl) !== state.config.serverUrl || active.token?.trim() !== state.config.token) {
        throw new Error("Convault 账号配置已更改，请从原帖重新剪藏。已上传的文件保留在 Drive。");
      }
      const ex = { ...form.ex };
      if (links.length) {
        if (links.length === rows.length) ex.markdown = ex.markdown.replaceAll("（视频请在原帖中查看）", "");
        // Convault excerpts very long posts, so keep the links at the front.
        ex.markdown = "### Google Drive 视频\n\n" + links.join("\n") + "\n\n" + ex.markdown;
      }
      complete = await clipHere({ ...form, ex });
      if (complete) {
        if (!links.length) $("clip-done").querySelector("span").textContent = "已剪藏帖子，未附视频";
        $("btn-clip").classList.add("hidden");
        $("consent").classList.add("hidden");
        await chrome.storage.session.remove(key);
      }
    } catch (err) {
      fail(err.message);
    } finally {
      if (!complete) {
        busy = false;
        $("editor").disabled = false;
        refresh();
      }
    }
  });
}

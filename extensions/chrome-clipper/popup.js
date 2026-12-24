const $ = (id) => document.getElementById(id);

const state = {
  serverUrl: "",
  token: "",
  lastConvId: "",
  conversations: [],
  mode: "article",
  tabId: null,
  extracted: null,
};

function cleanBase(url) {
  return (url || "").trim().replace(/\/+$/, "");
}

function showMsg(el, text, kind = "ok") {
  el.textContent = text;
  el.className = `msg ${kind}`;
  el.classList.remove("hidden");
}

function hideMsg(el) {
  el.classList.add("hidden");
}

async function apiReq(path, { method = "GET", body, contentType } = {}) {
  const headers = { Authorization: `Bearer ${state.token}` };
  let payload = body;
  if (body && !(body instanceof Blob) && !(body instanceof ArrayBuffer)) {
    headers["Content-Type"] = "application/json";
    payload = JSON.stringify(body);
  } else if (contentType) {
    headers["Content-Type"] = contentType;
  }
  const resp = await fetch(`${state.serverUrl}${path}`, { method, headers, body: payload });
  const text = await resp.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch {}
  if (!resp.ok) {
    const detail = Array.isArray(data?.detail)
      ? data.detail.map((d) => d?.msg || JSON.stringify(d)).join("; ")
      : data?.detail;
    throw new Error(detail || `HTTP ${resp.status}`);
  }
  return data;
}

function setView(name) {
  $("view-setup").classList.toggle("hidden", name !== "setup");
  $("view-clip").classList.toggle("hidden", name !== "clip");
}

function renderConversations(filter = "") {
  const select = $("conv-select");
  const q = filter.trim().toLowerCase();
  const matched = state.conversations.filter((c) => !q || (c.title || "").toLowerCase().includes(q));
  select.innerHTML = "";
  $("conv-filter").classList.toggle("hidden", state.conversations.length < 6 && !q);
  const optNew = document.createElement("option");
  optNew.value = "__new__";
  optNew.textContent = "+ 新建会话保存";
  select.appendChild(optNew);
  for (const c of matched) {
    const opt = document.createElement("option");
    opt.value = c.id;
    opt.textContent = c.title;
    select.appendChild(opt);
  }
  if (state.lastConvId && matched.some((c) => c.id === state.lastConvId)) {
    select.value = state.lastConvId;
  } else if (matched.length > 0 && state.lastConvId !== "__new__") {
    select.value = matched[0].id;
  } else {
    select.value = "__new__";
  }
  syncNewConvInput();
}

function syncNewConvInput() {
  const isNew = $("conv-select").value === "__new__";
  $("new-conv-wrap").classList.toggle("hidden", !isNew);
}

function updateMeta(ex) {
  const count = ex.images.length;
  const selected = state.mode === "selection";
  const date = ex.posts?.find((p) => p.link.url === ex.url)?.date?.slice(0, 10);
  const photos = count > 12 ? `${count} 张图，仅上传前 12 张` : `${count} 张图片`;
  const summary = state.mode === "screenshot" ? "截图和来源链接" :
    state.mode === "bookmark" ? "仅保存链接" :
    ex.x && !selected ? `${date || "帖子"} · ${photos}` :
    selected ? `选中 ${ex.selection.length} 字` : `约 ${ex.markdown.length} 字 · ${count} 张图片`;
  $("clip-meta").textContent = `${ex.siteName || new URL(ex.url).hostname} · ${summary}`;
  $("img-toggle-row").classList.toggle("hidden", state.mode !== "article" || !count);
  $("img-toggle-sub").textContent = count > 12 ? `共 ${count} 张，仅上传前 12 张` :
    `将 ${count} 张图片作为附件存档`;
}

function updateXPreview(ex) {
  const article = state.mode === "article";
  const selection = state.mode === "selection";
  const checked = new Set([...$("x-list").querySelectorAll("input:checked")].map((el) => el.value));
  const posts = (ex.posts || []).filter((p) => p.link.url === ex.url || checked.has(p.link.id));
  ex.markdown = posts.map((p) => p.markdown).join("\n\n---\n\n");
  ex.images = [...new Map(posts.flatMap((p) => p.images).map((i) => [i.url, i])).values()];
  const unique = new Map();
  for (const p of posts) {
    for (const v of p.videos || []) {
      const key = [v.id || p.link.id + "-quote", v.index].join("-");
      if (!unique.has(key)) unique.set(key, { ...v, key, parent: p.link });
    }
  }
  ex.videos = article ? [...unique.values()] : [];
  const direct = ex.videos.filter((v) => v.src).length;
  $("x-video-row").classList.toggle("hidden", !ex.videos.length);
  if (!ex.videos.length) $("x-video").checked = false;
  $("x-video-info").textContent = ex.videos.some(v => v.lookup && v.id)
    ? `${ex.videos.length} 个视频 · 下一步自动查找公开 MP4`
    : direct
    ? `${ex.videos.length} 个视频 · ${direct} 个可尝试下载`
    : `${ex.videos.length} 个视频 · 无 MP4 直链，可选本地文件或 Drive 链接`;
  updateClipButton();
  $("x-panel").classList.toggle("hidden", state.mode === "screenshot" || (!ex.warning && !selection && !article));
  $("x-preview").textContent = selection ? ex.selection : article ? posts.map((p) => p.preview).join("\n\n") : "";
  $("x-thread").classList.toggle("hidden", !article || !(ex.posts?.length > 1));
  $("x-thread-label").textContent = `选择串文 · 已选 ${posts.length}/${ex.posts?.length || 0} 条`;
  $("x-prompts").classList.toggle("hidden", !article && !selection);
  const warning = $("x-warning");
  warning.textContent = ex.warning || "";
  const truncated = posts.find((p) => p.truncatedUrl);
  if (article && truncated) {
    warning.textContent = "含未展开内容，只会保存可见部分。请展开后再剪藏。";
    const link = document.createElement("a");
    link.href = truncated.truncatedUrl;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.textContent = "打开原帖 ↗";
    warning.append(link);
  }
  warning.classList.toggle("hidden", !warning.textContent);
}

function updateClipButton() {
  $("btn-clip").textContent = state.mode === "screenshot" ? "保存截图到 Convault" :
    $("x-video").checked ? "下一步 · 保存视频和帖子" : "剪藏到 Convault";
}

function setupX(ex) {
  const button = document.querySelector('[data-mode="article"]');
  button.textContent = "X 帖子";
  const row = document.createElement("div");
  row.className = "x-meta";
  const meta = $("clip-meta");
  meta.replaceWith(row);
  const toggle = $("img-toggle-row");
  toggle.querySelector("strong").textContent = "上传配图";
  row.append(meta, toggle);
  button.disabled = !!ex.warning;
  for (const p of ex.posts || []) {
    const label = document.createElement("label");
    const box = document.createElement("input");
    box.type = "checkbox";
    box.value = p.link.id;
    box.checked = box.disabled = p.link.url === ex.url;
    label.append(box, (box.checked ? "当前 · " : "") + p.preview.slice(0, 120));
    $("x-list").append(label);
  }
  $("x-list").addEventListener("change", () => setMode("article"));
  for (const promptBtn of $("x-prompts").querySelectorAll("button")) {
    promptBtn.addEventListener("click", () => {
      const note = $("clip-note");
      note.value = [note.value.trim(), `请根据以上内容${promptBtn.textContent}。`].filter(Boolean).join("\n");
    });
  }
}

function setMode(mode) {
  const ex = state.extracted;
  if (!ex) return;
  const changed = mode !== state.mode;
  state.mode = mode;
  document.querySelectorAll(".seg button").forEach((b) => {
    b.classList.toggle("active", b.dataset.mode === mode);
    b.setAttribute("aria-pressed", String(b.dataset.mode === mode));
  });
  if (ex.x) updateXPreview(ex);
  updateMeta(ex);
  updateClipButton();
  if (changed) {
    hideMsg($("clip-status"));
    $("clip-done").classList.add("hidden");
    screenshot.mode(mode === "screenshot");
  }
}

async function loadConversations() {
  const res = await apiReq("/api/conversations?limit=100");
  state.conversations = (res && res.items) || [];
  renderConversations($("conv-filter").value);
}

async function extractCurrentTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !tab.id || !/^https?:\/\//i.test(tab.url || "")) {
    $("clip-meta").textContent = "当前标签页不是普通网页，无法提取正文。";
    $("btn-clip").disabled = true;
    return;
  }
  state.tabId = tab.id;
  state.page = { id: tab.id, windowId: tab.windowId, url: tab.url };
  $("clip-title").value = tab.title || "";
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      files: ["extract.js"],
    });
    const ex = results && results[0] && results[0].result;
    if (!ex) throw new Error("未能读取页面内容");
    state.extracted = ex;
    $("clip-title").value = ex.title || tab.title || "";
    if (ex.x) setupX(ex);
    document.querySelector('[data-mode="selection"]').disabled = !ex.selection;
    const key = `pendingMode-${tab.id}`;
    const preferred = (await chrome.storage.session.get(key))[key];
    if (preferred) await chrome.storage.session.remove(key);
    if (ex.selection && preferred !== "article") setMode("selection");
    else setMode(ex.warning ? "bookmark" : "article");
  } catch (err) {
    state.extracted = { url: tab.url, title: tab.title || tab.url, siteName: new URL(tab.url).hostname, markdown: "", selection: "", images: [] };
    setMode("bookmark");
    $("clip-meta").textContent = "未能读取正文，可保留链接或尝试截图。";
    document.querySelectorAll('[data-mode="article"], [data-mode="selection"]').forEach((b) => { b.disabled = true; });
  } finally {
    $("btn-clip").disabled = !state.extracted;
    document.querySelector('[data-mode="screenshot"]').disabled = !state.extracted;
  }
}

async function fetchImageBytesInTab(imgUrl) {
  // First try fetching inside the page tab so authenticated cookies & Referer are included.
  try {
    const res = await chrome.scripting.executeScript({
      target: { tabId: state.tabId },
      args: [imgUrl],
      func: async (url) => {
        try {
          const r = await fetch(url, { credentials: "include" });
          if (!r.ok) return null;
          const ct = r.headers.get("content-type") || "";
          if (!ct.toLowerCase().startsWith("image/")) return null;
          const buf = await r.arrayBuffer();
          if (buf.byteLength === 0 || buf.byteLength > 10 * 1024 * 1024) return null;
          const bytes = new Uint8Array(buf);
          let bin = "";
          for (let i = 0; i < bytes.length; i += 8192) {
            bin += String.fromCharCode(...bytes.subarray(i, i + 8192));
          }
          return { b64: btoa(bin), mime: ct.split(";")[0].trim() };
        } catch {
          return null;
        }
      },
    });
    const out = res && res[0] && res[0].result;
    if (out && out.b64) {
      const raw = atob(out.b64);
      const arr = new Uint8Array(raw.length);
      for (let i = 0; i < raw.length; i++) arr[i] = raw.charCodeAt(i);
      return { blob: new Blob([arr], { type: out.mime }), mime: out.mime };
    }
  } catch {}
  // Fallback: fetch from extension popup context without leaking cross-origin cookies.
  try {
    const r = await fetch(imgUrl, { credentials: "omit", referrerPolicy: "no-referrer" });
    if (!r.ok) return null;
    const ct = (r.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
    if (!ct.startsWith("image/")) return null;
    const blob = await r.blob();
    if (blob.size === 0 || blob.size > 10 * 1024 * 1024) return null;
    return { blob, mime: ct };
  } catch {
    return null;
  }
}

function guessImgName(imgUrl, mime, idx) {
  try {
    const seg = new URL(imgUrl).pathname.split("/").pop() || "";
    const clean = seg.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 64);
    if (clean && clean.includes(".")) return clean;
  } catch {}
  const ext = (mime.split("/")[1] || "jpg").replace("jpeg", "jpg").replace(/[^a-z0-9]/g, "") || "jpg";
  return `clip_img_${idx + 1}.${ext}`;
}

function clipForm() {
  const ex = { ...state.extracted };
  const shot = state.mode === "screenshot" ? screenshot.value : null;
  if (state.mode === "screenshot") {
    if (!shot) throw new Error("请先完成截图。");
    ex.url = state.page.url;
    ex.author = null;
    ex.videos = [];
  }
  if (!ex.url) throw new Error("没有可剪藏的网页信息");
  const title = $("clip-title").value.trim() || ex.title || ex.url;
  const target = $("conv-select").value;
  if (!target) throw new Error("请等待会话列表加载完成，再选择保存位置。");
  return {
    ex, mode: state.mode, title, note: $("clip-note").value.trim(), shot,
    convId: target === "__new__" ? null : target,
    newTitle: $("new-conv-title").value.trim() || title,
    wantImages: state.mode === "article" && $("clip-images").checked && ex.images?.length > 0,
  };
}

async function configFingerprint() {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([state.serverUrl, state.token])));
  return Array.from(new Uint8Array(digest)).join("-");
}

async function openVideoTab(form) {
  const id = crypto.randomUUID();
  const key = "video-" + id;
  delete form.ex.posts;
  await chrome.storage.session.set({ [key]: {
    form, tabId: state.tabId, account: await configFingerprint(),
    target: form.convId ? $("conv-select").selectedOptions[0].textContent : form.newTitle,
  } });
  try {
    await chrome.tabs.create({ url: chrome.runtime.getURL("video.html#" + id) });
  } catch (err) {
    await chrome.storage.session.remove(key);
    throw err;
  }
}

async function performClip(videoForm) {
  const statusEl = $("clip-status");
  hideMsg(statusEl);
  $("clip-done").classList.add("hidden");
  const btn = $("btn-clip");
  const modes = $("clip-modes");
  if (modes) modes.inert = true;
  btn.disabled = true;

  try {
    const form = videoForm || clipForm();
    if (!videoForm && form.ex.videos?.length && $("x-video").checked) {
      await openVideoTab(form);
      return;
    }
    const { ex, mode, title, note, wantImages, newTitle, shot } = form;
    if (shot) screenshot.lock(true);
    let { convId } = form;
    // Keep only a digest, retry id and uploaded ids across popup restarts.
    const input = JSON.stringify([state.serverUrl, state.token, ex.url, title, note, convId, newTitle,
      mode, ex.siteName, ex.author, shot ? shot.digest : mode === "article" ? ex.markdown : ex.selection || ex.markdown,
      wantImages ? ex.images.slice(0, 12) : []]);
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
    const key = "clip-" + Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
    const pending = (await chrome.storage.session.get(key))[key] ||
      { id: crypto.randomUUID(), attachments: [], ready: false };
    const saveProgress = () => chrome.storage.session.set({ [key]: pending });
    await saveProgress();
    const attachmentIds = pending.attachments;

    if (!convId && (wantImages || shot)) {
      showMsg(statusEl, "正在创建新会话…");
      const created = await apiReq("/api/clip/conversations", {
        method: "POST",
        body: { title: newTitle, request_id: pending.id + "-conversation" },
      });
      convId = created.id;
    }

    if (shot && !attachmentIds.length) {
      showMsg(statusEl, "正在上传截图…");
      const up = await apiReq(
        `/api/clip/conversations/${encodeURIComponent(convId)}/upload?filename=${encodeURIComponent(shot.name)}`,
        { method: "POST", body: shot.blob, contentType: "image/png" },
      );
      if (!up?.attachment_id) throw new Error("未收到截图附件编号，请重试。");
      attachmentIds.push(up.attachment_id);
      await saveProgress();
    }

    if (wantImages && convId && !pending.ready) {
      const imgs = ex.images.slice(0, 12);
      for (let i = pending.next || 0; i < imgs.length; i++) {
        showMsg(statusEl, `正在上传正文图片（${i + 1}/${imgs.length}）…`);
        const img = imgs[i];
        let fetched = await fetchImageBytesInTab(img.url);
        if (!fetched && img.fallback && img.fallback !== img.url) {
          fetched = await fetchImageBytesInTab(img.fallback);
        }
        if (!fetched) continue;
        try {
          const fname = guessImgName(imgs[i].url, fetched.mime, i);
          const up = await apiReq(
            `/api/clip/conversations/${encodeURIComponent(convId)}/upload?filename=${encodeURIComponent(fname)}`,
            { method: "POST", body: fetched.blob, contentType: fetched.mime },
          );
          if (up && up.attachment_id) attachmentIds.push(up.attachment_id);
        } catch {
          // Skip individual image errors so the article still archives cleanly.
        }
        pending.next = i + 1;
        await saveProgress();
      }
    }

    showMsg(statusEl, "正在写入 Convault…");
    pending.ready = true;
    await saveProgress();
    const payload = {
      request_id: pending.id,
      url: ex.url,
      title,
      site_name: ex.siteName || null,
      author: ex.author || null,
      note: note || null,
      markdown: mode === "article" ? (ex.markdown || "") : "",
      selection: mode === "selection" ? (ex.selection || ex.markdown || "") : "",
      conversation_id: convId,
      new_conversation_title: convId ? null : newTitle,
      attachment_ids: attachmentIds,
    };
    const res = await apiReq("/api/clip/content", { method: "POST", body: payload });
    state.lastConvId = res.conversation_id;
    await chrome.storage.local.set({ lastConvId: res.conversation_id });

    if (wantImages && attachmentIds.length < Math.min(12, ex.images.length)) {
      showMsg(statusEl, `正文已保存，图片仅成功上传 ${attachmentIds.length}/${Math.min(12, ex.images.length)} 张。`, "err");
    } else {
      hideMsg(statusEl);
    }
    const hash = res.web_url ? new URL(res.web_url, state.serverUrl).hash : "#/c/" + res.conversation_id;
    $("open-conv-link").href = state.serverUrl + "/" + hash;
    await chrome.storage.session.remove(key);
    $("clip-done").classList.remove("hidden");
    return true;
  } catch (err) {
    showMsg(statusEl, `剪藏失败：${err.message}`, "err");
  } finally {
    if (modes) modes.inert = false;
    btn.disabled = false;
    if (!videoForm && state.mode === "screenshot") screenshot.lock(false);
  }
}

async function init() {
  const saved = await chrome.storage.local.get(["serverUrl", "token", "lastConvId"]);
  state.serverUrl = cleanBase(saved.serverUrl || "");
  state.token = (saved.token || "").trim();
  state.lastConvId = saved.lastConvId || "";
  if (location.pathname.endsWith("/video.html")) {
    return initVideo().catch((err) => showMsg($("clip-status"), err.message, "err"));
  }

  for (const id of ["btn-settings", "open-settings"]) {
    $(id).addEventListener("click", () => chrome.runtime.openOptionsPage());
  }

  screenshot.init();
  document.querySelectorAll(".seg button").forEach((b) => {
    b.addEventListener("click", () => setMode(b.dataset.mode));
  });
  $("conv-filter").addEventListener("input", (e) => renderConversations(e.target.value));
  $("conv-select").addEventListener("change", syncNewConvInput);
  $("x-video").addEventListener("change", updateClipButton);
  $("btn-clip").addEventListener("click", () => performClip());

  if (!state.serverUrl || !state.token) {
    setView("setup");
    return;
  }

  setView("clip");
  await Promise.all([
    extractCurrentTab(),
    loadConversations().catch((err) => showMsg($("clip-status"), `无法加载会话列表：${err.message}`, "err")),
  ]);
}

init();

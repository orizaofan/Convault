const $ = (id) => document.getElementById(id);

const state = {
  config: { serverUrl: "", token: "" },
  mode: "article",
  tabId: null,
  source: "",
  extracted: null,
  job: null, // The save shown in the footer. Editing anything puts it away.
};

// ---------------------------------------------------------------- messages

function showMsg(el, text, kind = "ok", action) {
  el.textContent = text;
  el.className = `msg ${kind}`;
  if (action) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = action.label;
    button.addEventListener("click", action.run);
    el.append(button);
  }
}

function hideMsg(el) {
  el.classList.add("hidden");
}

function showError(error, prefix = "没存上：", target = $("clip-status")) {
  showMsg(target, prefix + (error.text || error.message), "err",
    error.settings ? { label: "去设置", run: () => chrome.runtime.openOptionsPage() } : null);
}

function setView(name) {
  for (const view of ["setup", "empty", "clip"]) $("view-" + view).classList.toggle("hidden", name !== view);
}

// ---------------------------------------------------------------- where to save

const picker = (() => {
  const items = new Map();
  let cursor = null;
  let query = "";
  let run = 0;
  let timer = null;
  let loading = false;
  let enter = false; // Enter pressed before the results for the typed text arrived.

  function pick(id, title) {
    $("conv-select").value = id;
    $("new-conv-title").value = id === "__new__" ? title : "";
    const name = $("conv-name");
    name.classList.remove("loading");
    name.textContent = id === "__new__" ? `新会话${title ? `「${title}」` : "（用页面标题）"}` : title;
    state.target = title;
  }

  function option(id, label, title) {
    const el = document.createElement("div");
    el.id = "conv-option-" + id;
    el.className = "option" + (id === "__new__" ? " new" : "");
    el.setAttribute("role", "option");
    el.setAttribute("aria-selected", String($("conv-select").value === id));
    el.textContent = label;
    el.addEventListener("click", () => {
      pick(id, title);
      edited();
      toggle(false);
    });
    return el;
  }

  function highlight(el) {
    $("conv-list").querySelector(".current")?.classList.remove("current");
    if (!el) return;
    el.classList.add("current");
    el.scrollIntoView({ block: "nearest" });
    $("conv-filter").setAttribute("aria-activedescendant", el.id);
  }

  function draw() {
    const list = $("conv-list");
    const top = list.scrollTop;
    const found = [...items].map(([id, title]) => option(id, title || "未命名会话", title));
    const create = option("__new__", query ? `新建会话「${query}」` : "新建会话（用页面标题）", query);
    list.replaceChildren(create, ...found);
    if (query && !found.length && !loading) {
      const none = document.createElement("p");
      none.className = "hint";
      none.textContent = "没有找到同名会话";
      list.append(none);
    }
    list.scrollTop = top;
    highlight(query && found.length ? found[0] : list.querySelector('[aria-selected="true"]') || create);
  }

  // The server searches every conversation this token may read, not just the page already loaded.
  async function load(more = false) {
    const mine = ++run;
    loading = true;
    const params = new URLSearchParams({ limit: "50" });
    if (query) params.set("q", query);
    if (more) params.set("cursor", cursor);
    try {
      const res = await clipApi(state.config, "/api/conversations?" + params);
      if (mine !== run) return;
      if (!more) items.clear();
      for (const c of res?.items || []) items.set(c.id, c.title);
      cursor = res?.next_cursor || null;
      hideMsg($("picker-status"));
    } catch (err) {
      if (mine !== run) return;
      enter = false;
      throw err;
    } finally {
      if (mine === run) {
        loading = false;
        draw();
        if (enter && !$("conv-panel").classList.contains("hidden")) $("conv-list").querySelector(".current")?.click();
        enter = false;
      }
    }
  }
  const search = (more) => load(more).catch((err) => showError(err, "没能读取会话：", $("picker-status")));

  function toggle(open) {
    $("conv-panel").classList.toggle("hidden", !open);
    $("conv-button").classList.toggle("hidden", open);
    $("conv-button").setAttribute("aria-expanded", String(open));
    if (open) {
      draw();
      $("conv-filter").focus();
      return;
    }
    // A just-cleared filter has no value but still needs its unfiltered request.
    const pending = timer !== null;
    clearTimeout(timer);
    timer = null;
    enter = false;
    if (pending || $("conv-filter").value) {
      query = $("conv-filter").value = "";
      search();
    }
    $("conv-button").focus();
  }

  async function init() {
    $("conv-button").addEventListener("click", () => toggle(true));
    $("conv-filter").addEventListener("input", (event) => {
      event.stopPropagation(); // Searching is not an edit of the clip.
      // Invalidate the previous search now, before the debounce timer fires.
      ++run;
      query = $("conv-filter").value.trim();
      items.clear();
      cursor = null;
      $("conv-list").replaceChildren();
      $("conv-filter").removeAttribute("aria-activedescendant");
      loading = true;
      enter = false;
      clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        search();
      }, 180);
    });
    $("conv-filter").addEventListener("keydown", (event) => {
      if (event.isComposing) return;
      const options = [...$("conv-list").querySelectorAll(".option")];
      const at = options.findIndex((el) => el.classList.contains("current"));
      if (event.key === "ArrowDown") highlight(options[Math.min(at + 1, options.length - 1)]);
      else if (event.key === "ArrowUp") highlight(options[Math.max(at - 1, 0)]);
      else if (event.key === "Enter" && loading) enter = true;
      else if (event.key === "Enter") options[at]?.click();
      else if (event.key === "Escape") toggle(false);
      else return;
      event.preventDefault();
    });
    $("conv-list").addEventListener("scroll", ({ target }) => {
      if (cursor && !loading && target.scrollTop + target.clientHeight > target.scrollHeight - 60) search(true);
    });
    document.addEventListener("pointerdown", (event) => {
      if (!$("picker").contains(event.target) && !$("conv-panel").classList.contains("hidden")) toggle(false);
    });
    const { lastConvId, lastConvTitle } = await chrome.storage.local.get(["lastConvId", "lastConvTitle"]);
    try {
      await load();
    } catch (err) {
      $("conv-name").textContent = "没能读取会话";
      $("conv-name").classList.remove("loading");
      throw err;
    }
    if ($("conv-select").value) return; // A restored draft already chose.
    if (items.has(lastConvId)) pick(lastConvId, items.get(lastConvId));
    else if (lastConvId && lastConvTitle) pick(lastConvId, lastConvTitle);
    else if (items.size) pick(...items.entries().next().value);
    else pick("__new__", "");
  }

  return { init, pick };
})();

// ---------------------------------------------------------------- what to save

function currentImages() {
  const ex = state.extracted;
  return (state.mode === "article" ? ex?.images : state.mode === "selection" ? ex?.selectionImages : null) || [];
}

function updateMeta(ex) {
  const count = currentImages().length;
  const selected = state.mode === "selection";
  const date = ex.posts?.find((p) => p.link.url === ex.url)?.date?.slice(0, 10);
  const photos = count ? ` · ${count} 张图片` : "";
  const summary = state.mode === "screenshot" ? "截图和来源链接" :
    state.link ? "只存这个链接，想存正文请先打开它" :
    state.mode === "bookmark" ? "只存标题和链接" :
    ex.x && !selected ? `${date || "帖子"}${photos}` :
    selected ? `选中 ${ex.selection.length} 字${photos}` : `约 ${ex.markdown.length} 字${photos}`;
  $("clip-meta").classList.remove("loading");
  $("clip-meta").textContent = `${ex.siteName || new URL(ex.url).hostname} · ${summary}`;
  $("img-toggle-row").classList.toggle("hidden", !count);
  $("img-toggle-sub").textContent = count > MAX_UPLOADS ? `共 ${count} 张，只存前 ${MAX_UPLOADS} 张`
    : `${count} 张，原网页删图后仍能查看`;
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

function setupX(ex) {
  const button = document.querySelector('[data-mode="article"]');
  button.textContent = "X 帖子";
  const row = document.createElement("div");
  row.className = "x-meta";
  const meta = $("clip-meta");
  meta.replaceWith(row);
  const toggle = $("img-toggle-row");
  toggle.querySelector("strong").textContent = "保存配图";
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
  $("x-list").addEventListener("change", () => { resetClip(); setMode("article"); });
  for (const promptBtn of $("x-prompts").querySelectorAll("button")) {
    promptBtn.addEventListener("click", () => {
      const note = $("clip-note");
      note.value = [note.value.trim(), `请根据以上内容${promptBtn.textContent}。`].filter(Boolean).join("\n");
      note.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
}

function moveThumb() {
  const current = document.querySelector(".seg .active");
  const thumb = document.querySelector(".seg .thumb");
  thumb.style.width = current.offsetWidth + "px";
  thumb.style.transform = `translateX(${current.offsetLeft}px)`;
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
  moveThumb();
  if (ex.x) updateXPreview(ex);
  updateMeta(ex);
  if (changed) {
    resetClip();
    screenshot.mode(mode === "screenshot");
  }
  syncSave();
}

function useLink(link, title, tab) {
  state.link = link;
  state.extracted = {
    url: link, title: title || link, siteName: new URL(link).hostname, markdown: "", selection: "", images: [],
  };
  $("clip-modes").classList.add("hidden");
  $("clip-title").value = state.extracted.title;
  state.page = { id: tab.id, windowId: tab.windowId, url: tab.url };
  setMode("bookmark");
}

async function linkTitle(tabId, link, frameId) {
  try {
    const [out] = await chrome.scripting.executeScript({
      target: { tabId, frameIds: [frameId] },
      args: [link],
      func: (href) => {
        const names = [...document.links].filter((a) => a.href === href)
          .map((a) => (a.innerText || a.title || a.querySelector("img")?.alt || "").replace(/\s+/g, " ").trim());
        return names.sort((a, b) => b.length - a.length)[0] || "";
      },
    });
    return (out?.result || "").slice(0, 300);
  } catch {
    return "";
  }
}

async function extractCurrentTab(tab) {
  state.tabId = tab.id;
  state.page = { id: tab.id, windowId: tab.windowId, url: tab.url };
  $("clip-title").value = tab.title || "";
  const key = `pending-${tab.id}`;
  const pending = (await chrome.storage.session.get(key))[key];
  chrome.action.setBadgeText({ text: null, tabId: tab.id }).catch(() => {});
  if (pending) await chrome.storage.session.remove(key);
  const asked = pending && Date.now() - pending.at < 120000 ? pending : null;
  try {
    if (asked?.link) {
      useLink(asked.link, await linkTitle(tab.id, asked.link, asked.frameId), tab);
      return;
    }
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      files: ["extract.js"],
    });
    const ex = results && results[0] && results[0].result;
    if (!ex) throw new Error("未能读取页面内容");
    state.extracted = ex;
    $("clip-title").value = ex.title || tab.title || "";
    if (ex.x) setupX(ex);
    document.querySelector('[data-mode="selection"]').classList.toggle("hidden", !ex.selection);
    if (ex.selection && asked?.mode !== "article") setMode("selection");
    else setMode(ex.warning ? "bookmark" : "article");
  } catch (err) {
    state.extracted = { url: tab.url, title: tab.title || tab.url, siteName: new URL(tab.url).hostname, markdown: "", selection: "", images: [] };
    setMode("bookmark");
    $("clip-meta").textContent = "没能读取正文，可以只存链接，或试试截图。";
    document.querySelector('[data-mode="article"]').disabled = true;
  } finally {
    state.source = state.extracted.url;
    document.querySelector('[data-mode="screenshot"]').disabled = false;
    syncSave();
  }
}

// ---------------------------------------------------------------- drafts

// Chrome closes the popup without warning, so keep every edit as it happens.
function saveDraft() {
  if (!state.source) return;
  chrome.storage.session.set({ ["draft-" + state.tabId]: {
    source: state.source, note: $("clip-note").value, images: $("clip-images").checked,
    title: $("clip-title").value === (state.extracted.title || "") ? null : $("clip-title").value,
    conv: state.picked ? { id: $("conv-select").value, title: state.target } : null,
  } });
}

async function restoreDraft() {
  const key = "draft-" + state.tabId;
  const draft = (await chrome.storage.session.get(key))[key];
  if (draft?.source !== state.source) return;
  $("clip-note").value = draft.note;
  document.querySelector(".note-panel").open = Boolean(draft.note);
  $("clip-images").checked = draft.images;
  if (draft.title != null) $("clip-title").value = draft.title;
  if (draft.conv?.id) {
    state.picked = true;
    picker.pick(draft.conv.id, draft.conv.title);
  }
}

function edited() {
  state.picked = true;
  resetClip();
  saveDraft();
}

// ---------------------------------------------------------------- saving

function setLabel(text) {
  const button = $("btn-clip");
  (button.querySelector("span") || button).textContent = text;
}

function syncSave() {
  const job = state.job;
  const running = job?.status === "running";
  const shot = state.mode === "screenshot";
  $("clip-form").inert = running;
  $("btn-clip").classList.toggle("busy", running);
  $("btn-clip").disabled = running || !state.extracted || (shot && (screenshot.busy || !screenshot.value));
  if (running) return;
  setLabel(job?.status === "failed" ? "重试" : shot ? "保存截图到 Convault" :
    $("x-video").checked ? "下一步 · 保存视频和帖子" : "剪藏到 Convault");
}

function foot(text, again = false) {
  $("clip-hint").classList.toggle("hidden", !text && !again);
  $("clip-hint").querySelector("span").textContent = text;
  $("clip-again").classList.toggle("hidden", !again);
}

function resetClip() {
  state.job = null;
  hideMsg($("clip-status"));
  $("clip-done").classList.add("hidden");
  $("btn-clip").classList.remove("hidden");
  foot("");
  syncSave();
}

function showDone(job) {
  hideMsg($("clip-status"));
  $("clip-done").classList.remove("hidden");
  $("clip-done").querySelector("span").textContent = `已保存到「${job.target}」`;
  $("open-conv-link").href = job.link;
}

function renderJob(job) {
  state.job = job;
  const status = $("clip-status");
  $("clip-done").classList.toggle("hidden", job.status !== "done");
  $("btn-clip").classList.toggle("hidden", job.status === "done");
  if (job.status === "running") {
    hideMsg(status);
    setLabel(job.step);
    $("btn-clip").style.setProperty("--progress", job.progress || 0);
    foot("现在关掉弹窗也会继续保存");
  } else if (job.status === "failed") {
    showError(job.error, job.task === "images" ? "图片没补上：" : undefined);
    foot("");
  } else {
    showDone(job);
    if (job.failed.length) {
      const reason = job.reason || (job.retried ? "原网页可能不允许读取。" : "");
      showMsg(status, `正文已保存，${job.failed.length} 张图片没存上。${reason}`, "warn", {
        label: "补传图片",
        run: () => startJob({ ...job, status: "running", task: "images", step: "正在补传图片…", progress: 0,
          pass: { ...newPass(), convId: job.convId } }),
      });
    }
    foot("", true);
    if (!job.seen) chrome.storage.session.set({ ["job-" + job.id]: { ...job, seen: true } });
  }
  syncSave();
}

async function startJob(job) {
  renderJob(job);
  await chrome.storage.session.set({ ["job-" + job.id]: job });
  await chrome.runtime.sendMessage({ type: "run-clip", id: job.id });
}

// Retrying after switching to a working token on the same server is the expected way out of a
// permission error. What the old token uploaded is not usable by the new one, so start clean.
async function retried(job) {
  const key = "form-" + job.id;
  const form = (await chrome.storage.session.get(key))[key];
  const account = await accountKey(state.config);
  let { pass } = job;
  if (form && form.account !== account && form.server === state.config.serverUrl) {
    await chrome.storage.session.set({ [key]: { ...form, account } });
    pass = { ...newPass(), convId: job.task === "images" ? pass.convId : undefined };
  }
  return { ...job, pass, status: "running", step: "正在重试…", error: null };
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
  if (!target) throw new Error("还没选好会话，请等会话加载完成。");
  const newTitle = $("new-conv-title").value.trim() || title;
  return {
    ex, mode: state.mode, title, note: $("clip-note").value.trim(), shot,
    convId: target === "__new__" ? null : target,
    newTitle, target: target === "__new__" ? newTitle : state.target,
    images: $("clip-images").checked ? currentImages() : [],
  };
}

// The popup and the video tab send the same plain content.
async function contentOf({ ex, mode, title, note, shot, convId, newTitle, images }) {
  return {
    account: await accountKey(state.config), server: state.config.serverUrl, tabId: state.tabId,
    url: ex.url, title, siteName: ex.siteName || "", author: ex.author || "", note, convId, newTitle,
    markdown: mode === "article" ? ex.markdown || "" : "",
    selection: mode === "selection" ? ex.selection || ex.markdown || "" : "",
    images: images.slice(0, MAX_UPLOADS),
    shot: shot ? { name: shot.name, digest: shot.digest } : null,
  };
}

async function openVideoTab(form) {
  const id = crypto.randomUUID();
  const key = "video-" + id;
  delete form.ex.posts;
  await chrome.storage.session.set({ [key]: {
    form, tabId: state.tabId, account: await accountKey(state.config), target: form.target,
  } });
  try {
    await chrome.tabs.create({ url: chrome.runtime.getURL("video.html#" + id) });
  } catch (err) {
    await chrome.storage.session.remove(key);
    throw err;
  }
}

async function performClip() {
  const failed = state.job?.status === "failed" ? state.job : null;
  if ($("btn-clip").disabled) return;
  $("btn-clip").disabled = true;
  try {
    if (failed) {
      return await startJob(await retried(failed));
    }
    const form = clipForm();
    if (form.ex.videos?.length && $("x-video").checked) {
      await openVideoTab(form);
      return;
    }
    const content = await contentOf(form);
    const { name, ...shotKey } = content.shot || {};
    // The digest names the job, so the same content after a failure resumes instead of repeating.
    const id = await sha256(JSON.stringify([{ ...content, tabId: 0, shot: shotKey }]));
    const jobs = await listJobs();
    const same = jobs.find((job) => job.id === id && job.status !== "done");
    const pass = same?.pass || newPass();
    for (const job of jobs) {
      if (job.id === id || job.source !== state.source || job.tabId !== state.tabId || job.status === "running") continue;
      // An edited retry must land in the conversation the failed attempt may already have created.
      if (job.status === "failed" && job.newTitle && job.newTitle === (content.convId ? null : content.newTitle)) {
        pass.convRequest = job.pass.convRequest || job.pass.id;
      }
      await dropJob(job.id);
    }
    if (form.shot) await shotStore("readwrite", (s) => s.put(form.shot.blob, id));
    await chrome.storage.session.set({ ["form-" + id]: content });
    await startJob({
      id, task: "clip", status: "running", step: "正在保存…", progress: 0, at: Date.now(), pass, failed: [],
      tabId: state.tabId, source: state.source, title: form.title, target: form.target,
      newTitle: content.convId ? null : content.newTitle,
    });
  } catch (err) {
    showError(err);
  } finally {
    syncSave();
  }
}

// The video tab stays open for the whole transfer, so it saves by itself.
async function clipHere(form) {
  const button = $("btn-clip");
  button.disabled = true;
  hideMsg($("clip-status"));
  const content = await contentOf(form);
  const key = "clip-" + await sha256(JSON.stringify(content));
  const pass = (await chrome.storage.session.get(key))[key] || newPass();
  const save = () => chrome.storage.session.set({ [key]: pass });
  try {
    await save();
    const result = await runClip({ config: state.config, form: content, pass, save, report: setLabel });
    await chrome.storage.local.set({ lastConvId: result.conversationId, lastConvTitle: form.target });
    await chrome.storage.session.remove(key);
    showDone({ target: form.target, link: result.link });
    if (result.failed.length) {
      showMsg($("clip-status"), `正文已保存，${result.failed.length} 张图片没存上。${result.reason || ""}`, "warn");
    }
    return true;
  } catch (err) {
    showError(err);
    return false;
  }
}

function ago(at) {
  const minutes = Math.floor((Date.now() - at) / 60000);
  return minutes < 1 ? "刚才" : minutes < 60 ? `${minutes} 分钟前` : `${Math.floor(minutes / 60)} 小时前`;
}

async function showUnfinished() {
  const others = (await listJobs()).filter((job) => job.status === "failed" && job.id !== state.job?.id);
  const box = $("unfinished");
  box.classList.toggle("hidden", !others.length);
  if (!others.length) return;
  const [job] = others;
  box.querySelector("span").textContent = `「${job.title}」没存上` + (others.length > 1 ? `，另有 ${others.length - 1} 条` : "");
  box.title = job.error.text;
  $("unfinished-retry").onclick = async () => {
    await chrome.storage.session.set({ ["job-" + job.id]: await retried(job) });
    await chrome.runtime.sendMessage({ type: "run-clip", id: job.id });
  };
  $("unfinished-drop").onclick = async () => {
    await dropJob(job.id);
    await chrome.runtime.sendMessage({ type: "clip-failures" });
  };
}

async function restoreJob() {
  const mine = (await listJobs()).find((job) => job.tabId === state.tabId && job.source === state.source);
  if (!mine) return;
  // A fresh selection is a new request: keep the form ready and mention the earlier save.
  const fresh = state.mode === "selection" && mine.status !== "running";
  if (!fresh && (mine.status !== "done" || !mine.seen || mine.failed.length)) renderJob(mine);
  else if (mine.status === "done") foot(`${ago(mine.at)}存过这一页，在「${mine.target}」`);
}

async function init() {
  state.config = await readConfig();
  if (location.pathname.endsWith("/video.html")) {
    return initVideo().catch((err) => showMsg($("clip-status"), err.message, "err"));
  }

  for (const id of ["btn-settings", "open-settings"]) {
    $(id).addEventListener("click", () => chrome.runtime.openOptionsPage());
  }
  if (!state.config.serverUrl || !state.config.token) {
    setView("setup");
    return;
  }
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id || !/^https?:\/\//i.test(tab.url || "")) {
    setView("empty");
    return;
  }

  screenshot.init();
  document.querySelectorAll(".seg button").forEach((b) => {
    b.addEventListener("click", () => setMode(b.dataset.mode));
  });
  for (const id of ["clip-title", "clip-note"]) $(id).addEventListener("input", () => { resetClip(); saveDraft(); });
  $("clip-images").addEventListener("change", () => { resetClip(); saveDraft(); });
  $("x-video").addEventListener("change", resetClip);
  $("btn-clip").addEventListener("click", performClip);
  $("clip-again").addEventListener("click", async () => {
    const { job } = state;
    resetClip();
    if (job) await dropJob(job.id);
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) performClip();
  });
  chrome.storage.session.onChanged.addListener((changes) => {
    const mine = state.job && changes["job-" + state.job.id]?.newValue;
    // Writing `seen` back must not restart the animation.
    if (mine && !(mine.status === "done" && mine.seen)) renderJob(mine);
    if (Object.keys(changes).some((key) => key.startsWith("job-"))) showUnfinished();
  });

  setView("clip");
  moveThumb();
  const conversations = picker.init().catch((err) => showError(err, "没能读取会话：", $("picker-status")));
  await extractCurrentTab(tab);
  await restoreDraft();
  await restoreJob();
  await showUnfinished();
  await conversations;
}

init();

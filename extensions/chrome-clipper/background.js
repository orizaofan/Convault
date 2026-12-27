importScripts("save.js");

chrome.runtime.onInstalled.addListener(async () => {
  await chrome.contextMenus.removeAll();
  chrome.contextMenus.create({
    id: "convault-clip-page",
    title: "剪藏此网页到 Convault",
    contexts: ["page"],
  });
  chrome.contextMenus.create({
    id: "convault-clip-link",
    title: "剪藏此链接到 Convault",
    contexts: ["link"],
    targetUrlPatterns: ["http://*/*", "https://*/*"],
  });
  chrome.contextMenus.create({
    id: "convault-clip-selection",
    title: "剪藏选中内容到 Convault",
    contexts: ["selection"],
  });
});

// Session storage is empty after a restart, so leftover screenshots have no job.
chrome.runtime.onStartup.addListener(() => shotStore("readwrite", (s) => s.clear()).catch(() => {}));

chrome.action.setBadgeBackgroundColor({ color: "#c2440c" });
chrome.action.setBadgeTextColor?.({ color: "#ffffff" });

async function openClip(info, tab) {
  if (tab?.id == null) return;
  const mode = info.menuItemId === "convault-clip-selection" ? "selection" : "article";
  const link = info.menuItemId === "convault-clip-link" ? info.linkUrl : null;
  await chrome.storage.session.set({ [`pending-${tab.id}`]: { mode, link, frameId: info.frameId || 0, at: Date.now() } });
  try {
    await chrome.action.openPopup();
  } catch {
    // The toolbar icon opens the same choice, so point at it.
    await badge("•", tab.id);
  }
}
chrome.contextMenus.onClicked.addListener(openClip);

async function badge(text, tabId) {
  try {
    // Null lets a tab fall back to the badge shown everywhere.
    await chrome.action.setBadgeText(tabId == null ? { text } : { text: text || null, tabId });
  } catch {} // The tab may be gone.
}

// A failure stays visible on every tab until it is retried or dropped.
async function showFailures() {
  await badge((await listJobs()).some((job) => job.status === "failed") ? "!" : "");
}

const active = new Set();
let keepAlive;

async function runJob(id) {
  if (active.has(id)) return;
  active.add(id);
  // Chrome stops an idle worker after 30 seconds, also while it waits for a slow upload.
  keepAlive ||= setInterval(() => chrome.runtime.getPlatformInfo(), 20000);
  const jobKey = "job-" + id;
  const read = async (key) => (await chrome.storage.session.get(key))[key];
  let job = await read(jobKey);
  const save = (change) => {
    Object.assign(job, change);
    return chrome.storage.session.set({ [jobKey]: job });
  };
  try {
    const form = await read("form-" + id);
    if (!form) throw new ClipError("剪藏内容已丢失，请重新剪藏。");
    const config = await readConfig();
    if (form.account !== await accountKey(config)) throw new ClipError("Convault 连接已更改，请重新剪藏。");
    await badge("…", form.tabId);
    const extra = job.task === "images";
    const result = await runClip({
      config, form, pass: job.pass, indexes: extra ? job.failed : null,
      shot: form.shot && !extra ? await shotStore("readonly", (s) => s.get(id)) : null,
      save: () => save({}),
      report: (step, progress) => save({ step, progress }),
    });
    await save({
      status: "done", at: Date.now(), seen: false, retried: extra, convId: result.conversationId,
      link: result.link || job.link, failed: result.failed, reason: result.reason || "", pass: null,
    });
    if (!result.failed.length) await dropContent(id);
    if (!extra) {
      await chrome.storage.local.set({ lastConvId: result.conversationId, lastConvTitle: job.target });
      const draft = "draft-" + form.tabId;
      if ((await read(draft))?.source === job.source) await chrome.storage.session.remove(draft);
    }
    await badge("✓", form.tabId);
    setTimeout(() => badge("", form.tabId), 4000);
  } catch (err) {
    if (job) {
      await save({ status: "failed", at: Date.now(), error: { text: err.message, settings: !!err.settings } });
      await badge("", job.tabId);
    }
  } finally {
    active.delete(id);
    if (!active.size) {
      clearInterval(keepAlive);
      keepAlive = null;
    }
    await showFailures();
  }
}

// Pick up whatever was running if Chrome stopped this worker anyway.
listJobs().then((jobs) => jobs.filter((job) => job.status === "running").forEach((job) => runJob(job.id)));

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message?.type === "open-x-clip" && sender.tab && sender.frameId === 0) {
    // The post stays in the tab's isolated world. Only the extension popup can save it.
    chrome.action.openPopup({ windowId: sender.tab.windowId }).then(
      () => respond(true),
      () => respond(false),
    );
    return true;
  }
  if (!sender.url?.startsWith(chrome.runtime.getURL(""))) return;
  if (message?.type === "run-clip") {
    runJob(message.id);
    respond(true);
  } else if (message?.type === "clip-failures") {
    showFailures();
    respond(true);
  }
});

// Discard the temporary post snapshot when its transfer tab is closed.
chrome.tabs.onRemoved.addListener(async (tabId) => {
  await chrome.storage.session.remove(["draft-" + tabId, "pending-" + tabId]);
  const tabKey = "video-tab-" + tabId;
  const key = (await chrome.storage.session.get(tabKey))[tabKey];
  if (key?.startsWith("video-")) await chrome.storage.session.remove([key, tabKey]);
});

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.create({
    id: "convault-clip-page",
    title: "剪藏此网页到 Convault",
    contexts: ["page", "link"],
  });
  chrome.contextMenus.create({
    id: "convault-clip-selection",
    title: "剪藏选中内容到 Convault",
    contexts: ["selection"],
  });
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  const preferredMode = info.menuItemId === "convault-clip-selection" ? "selection" : "article";
  if (tab && tab.id != null) {
    await chrome.storage.session.set({ [`pendingMode-${tab.id}`]: preferredMode });
  }
  if (chrome.action && chrome.action.openPopup) {
    try {
      await chrome.action.openPopup();
    } catch {
      // Fallback: user can click the toolbar icon directly.
    }
  }
});

// The post stays in the tab's isolated world. Only the extension popup can save it.
chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message?.type !== "open-x-clip" || !sender.tab || sender.frameId !== 0) return;
  if (!chrome.action.openPopup) {
    respond(false);
    return;
  }
  chrome.action.openPopup({ windowId: sender.tab.windowId }).then(
    () => respond(true),
    () => respond(false),
  );
  return true;
});

// Discard the temporary post snapshot when its transfer tab is closed.
chrome.tabs.onRemoved.addListener(async (tabId) => {
  const tabKey = "video-tab-" + tabId;
  const key = (await chrome.storage.session.get(tabKey))[tabKey];
  if (key?.startsWith("video-")) await chrome.storage.session.remove([key, tabKey]);
});

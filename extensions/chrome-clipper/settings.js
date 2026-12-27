const $ = (id) => document.getElementById(id);
const clean = (url) => url.trim().replace(/\/+$/, "");

function message(id, text, success = false) {
  const el = $(id);
  el.className = text ? "msg " + (success ? "ok" : "err") : "hidden";
  el.textContent = text;
}

function showTab() {
  const drive = location.hash === "#drive";
  $("convault").classList.toggle("hidden", drive);
  $("drive").classList.toggle("hidden", !drive);
  for (const a of document.querySelectorAll("nav a")) {
    if (a.hash === (drive ? "#drive" : "#convault")) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  }
}

function serverStatus(saved) {
  $("server-state").textContent = saved ? "已配置" : "未配置";
  $("server-state").classList.toggle("active", saved);
  $("cfg-token").placeholder = saved ? "已保存 · 留空沿用当前令牌" : "粘贴剪藏专用令牌";
}

async function serverSetup() {
  const saved = await chrome.storage.local.get(["serverUrl", "token"]);
  $("cfg-url").value = saved.serverUrl || "";
  serverStatus(saved.serverUrl && saved.token);
  $("convault").addEventListener("input", () => message("setup-msg", ""));
  $("convault").addEventListener("submit", async (event) => {
    event.preventDefault();
    const serverUrl = clean($("cfg-url").value);
    const current = await chrome.storage.local.get(["serverUrl", "token"]);
    const same = serverUrl === clean(current.serverUrl || "");
    const token = $("cfg-token").value.trim() || (same && current.token);
    if (!token) return message("setup-msg", "请填写此服务器的访问令牌。");
    const url = new URL(serverUrl);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      return message("setup-msg", "请填写有效的 HTTP 或 HTTPS 服务地址。");
    }
    $("btn-save-cfg").disabled = $("cfg-url").disabled = $("cfg-token").disabled = true;
    message("setup-msg", "正在验证连接…", true);
    try {
      const response = await fetch(serverUrl + "/api/conversations?limit=1", {
        headers: { Authorization: "Bearer " + token }, redirect: "error", credentials: "omit",
        signal: AbortSignal.timeout(15000),
      });
      if (!response.ok) throw new Error("连接失败（HTTP " + response.status + "），请检查地址和权限。");
      if (!Array.isArray((await response.json()).items)) throw new Error("服务器未返回会话列表。");
      const changed = !same || token !== current.token;
      await chrome.storage.local.set({ serverUrl, token, ...(changed ? { lastConvId: "", lastConvTitle: "" } : {}) });
      $("cfg-token").value = "";
      $("cfg-url").value = serverUrl;
      serverStatus(true);
      message("setup-msg", "已保存。回到网页即可剪藏。", true);
    } catch (err) {
      message("setup-msg", "未保存。" + err.message);
    } finally {
      $("btn-save-cfg").disabled = $("cfg-url").disabled = $("cfg-token").disabled = false;
    }
  });
}

async function driveSetup() {
  const busy = "已有 Google 授权窗口。请在该窗口完成登录，若显示 400 错误，请先关闭该窗口再重试。";
  $("redirect").value = chrome.identity.getRedirectURL("drive");
  $("redirect").addEventListener("click", () => $("redirect").select());
  const client = (await chrome.storage.local.get("driveClient")).driveClient || "";
  $("client").value = client;
  $("oauth").open = !client;
  watchDrive((drive) => {
    $("drive-state").textContent = drive ? "已连接" : "未连接";
    $("drive-state").classList.toggle("active", !!drive);
    $("connected").classList.toggle("hidden", !drive);
    $("account").textContent = drive ? drive.user.emailAddress || drive.user.displayName || "Google Drive" : "";
    $("connect").textContent = drive ? "切换账号" : "连接 Google Drive";
    message("drive-msg", "");
  });
  $("disconnect").addEventListener("click", () => chrome.storage.session.remove("driveGrant"));
  $("drive").addEventListener("submit", async (event) => {
    event.preventDefault();
    if ($("connect").disabled) return;
    const id = $("client").value.trim();
    if (!id) $("oauth").open = true;
    $("connect").disabled = $("disconnect").disabled = $("client").disabled = true;
    message("drive-msg", "请在 Google 窗口完成授权。如遇 400 错误，请关闭该窗口，再核对 Web 客户端 ID 和重定向 URI。", true);
    try {
      // Do not queue a second consent window after the first tab finishes.
      await navigator.locks.request("convault-drive-auth", { ifAvailable: true }, async (lock) => {
        if (!lock) throw new Error(busy);
        const grant = await connectDrive(id);
        await chrome.storage.local.set({ driveClient: id });
        await chrome.storage.session.set({ driveGrant: grant });
        $("oauth").open = false;
        message("drive-msg", "");
      });
    } catch (err) {
      if (/only one web auth flow/i.test(err.message)) {
        message("drive-msg", busy);
      } else if (/user did not approve|cancelled|canceled|window was closed/i.test(err.message)) {
        message("drive-msg", "授权窗口已关闭。可重新连接，若刚才显示 400 错误，请先核对 Web 客户端 ID 和重定向 URI。");
      } else {
        message("drive-msg", err.message);
      }
    } finally {
      $("connect").disabled = $("disconnect").disabled = $("client").disabled = false;
    }
  });
}

window.addEventListener("hashchange", showTab);
showTab();
serverSetup();
driveSetup();

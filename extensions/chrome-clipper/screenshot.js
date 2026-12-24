// A capture lives only in this popup. No screenshot bytes go into extension storage.
const screenshot = (() => {
  let full = false;
  let result = null;
  let revision = 0;
  let lastCapture = 0;
  let busy = false;
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  const changed = "网页或标签页已变化，请回到目标页面重新打开插件。";

  // Runs in the page's isolated world. The watchdog restores scrolling if the
  // popup closes mid-capture and its finally block can no longer execute.
  async function scrollPage(key, action, pos) {
    const root = document.scrollingElement;
    if (!root) return null;
    if (action === "start") {
      const x = scrollX, y = scrollY;
      const restore = () => {
        clearTimeout(globalThis[key]?.timer);
        window.scrollTo({ left: x, top: y, behavior: "instant" });
        delete globalThis[key];
      };
      globalThis[key] = { restore };
    }
    const run = globalThis[key];
    if (!run) return null;
    if (action === "restore") {
      run.restore();
      return null;
    }
    clearTimeout(run.timer);
    run.timer = setTimeout(run.restore, 5000);
    if (action === "move") {
      window.scrollTo({ top: pos, behavior: "instant" });
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      await new Promise(r => setTimeout(r, 90));
    }
    return { y: scrollY, w: innerWidth, h: innerHeight, total: root.scrollHeight };
  }

  async function capture(page, long, current) {
    async function verify() {
      if (!current()) throw Error(changed);
      const [active] = await chrome.tabs.query({ active: true, windowId: page.windowId });
      if (!active || active.id !== page.id || active.url !== page.url || active.pendingUrl) throw Error(changed);
    }
    async function frame() {
      // Chromium allows two calls per second for the entire extension.
      await pause(Math.max(0, 550 - (Date.now() - lastCapture)));
      await verify();
      lastCapture = Date.now();
      const data = await chrome.tabs.captureVisibleTab(page.windowId, { format: "png" });
      await verify();
      const image = new Image();
      image.src = data;
      await image.decode();
      return image;
    }
    if (!long) return frame();

    const key = "convaultShot_" + crypto.randomUUID();
    const control = async (action, pos = 0) => {
      const [out] = await chrome.scripting.executeScript({
        target: { tabId: page.id }, func: scrollPage, args: [key, action, pos],
      });
      if (!out?.result && action !== "restore") throw Error(changed);
      return out?.result;
    };
    await verify();
    try {
      const { w, h, total } = await control("start");
      if (!h || !w || total <= h) return await frame();
      const count = Math.ceil(total / h);
      if (count > 30) throw Error("网页超过 30 屏，请改用「当前可见」。");
      const canvas = document.createElement("canvas");
      const ctx = canvas.getContext("2d");
      const check = (s, y) => {
        if (s.w !== w || s.h !== h || s.total !== total || Math.abs(s.y - y) > 1) {
          throw Error("页面高度或位置已变化，请等加载完成后重截，或使用「当前可见」。");
        }
      };
      let end = 0;
      for (let i = 0; i < count; i++) {
        if (!current()) throw Error(changed);
        $("shot-info").textContent = `正在截取第 ${i + 1} / ${count} 屏，请保持弹窗打开…`;
        const y = Math.min(i * h, total - h);
        await verify();
        check(await control("move", y), y);
        const image = await frame();
        check(await control("check"), y);
        if (i === 0) {
          const scale = Math.min(image.naturalWidth / w, 16000 / total, Math.sqrt(32000000 / (w * total)));
          canvas.width = Math.round(w * scale);
          canvas.height = Math.round(total * scale);
        }
        // On the last scroll the browser may clamp the top. Only draw new rows.
        const next = Math.round((y + h) * canvas.height / total);
        const rows = Math.round(Math.min(h, total - i * h) * image.naturalHeight / h);
        ctx.drawImage(image, 0, image.naturalHeight - rows, image.naturalWidth, rows,
          0, end, canvas.width, next - end);
        end = next;
      }
      return canvas;
    } finally {
      await control("restore").catch(() => {});
    }
  }

  async function encode(image) {
    let width = image.width, height = image.height;
    // Keep labels sharp and respect the clip API's 10 MiB image limit.
    for (let attempt = 0; attempt < 5; attempt++) {
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      canvas.getContext("2d").drawImage(image, 0, 0, width, height);
      const blob = await new Promise(resolve => canvas.toBlob(resolve, "image/png"));
      if (!blob) break;
      if (blob.size <= 10 * 1024 * 1024) {
        const hash = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
        return { blob, width, height, digest: Array.from(new Uint8Array(hash)).join("-") };
      }
      const scale = Math.sqrt(9 * 1024 * 1024 / blob.size);
      width = Math.max(1, Math.floor(width * scale));
      height = Math.max(1, Math.floor(height * scale));
    }
    throw Error("截图过大，无法生成 10 MB 以内的 PNG。请缩小窗口后重试。");
  }

  function clear() {
    revision++;
    if (result) URL.revokeObjectURL(result.url);
    result = null;
    $("shot-image").removeAttribute("src");
    $("shot-download").removeAttribute("href");
    $("shot-download").classList.add("hidden");
    $("shot-copy").classList.add("hidden");
    $("shot-preview").classList.add("hidden");
  }

  function lock(value) {
    busy = value;
    for (const button of document.querySelectorAll(".shot-tools button")) button.disabled = value;
    $("shot-copy").disabled = value || !!result?.copying;
    $("btn-clip").disabled = value || !result;
  }

  async function copyImage() {
    const shot = result;
    if (!shot || busy || shot.copying) return;
    const info = $("shot-info");
    shot.copying = true;
    $("shot-copy").disabled = true;
    info.classList.remove("err");
    info.textContent = "正在复制图片…";
    try {
      // Keep the write inside the user's click. Copy the full PNG, not the preview.
      await navigator.clipboard.write([new ClipboardItem({ "image/png": shot.blob })]);
      if (shot === result) info.textContent = `已复制图片 · ${shot.width} × ${shot.height} · 可直接粘贴`;
    } catch {
      if (shot !== result) return;
      info.classList.add("err");
      info.textContent = "复制失败，请保持弹窗在前台重试，或下载 PNG。";
    } finally {
      shot.copying = false;
      if (shot === result) $("shot-copy").disabled = busy;
    }
  }

  async function take(long) {
    if (busy || state.mode !== "screenshot") return;
    clear();
    full = long;
    const current = revision;
    lock(true);
    $("clip-done").classList.add("hidden");
    hideMsg($("clip-status"));
    $("shot-visible").setAttribute("aria-pressed", String(!long));
    $("shot-full").setAttribute("aria-pressed", String(long));
    const info = $("shot-info");
    info.classList.remove("err");
    info.textContent = "正在截图…";
    try {
      const image = await capture(state.page, long, () => revision === current);
      const shot = await encode(image);
      if (revision !== current) return;
      const url = URL.createObjectURL(shot.blob);
      const name = "screenshot-" + new URL(state.page.url).hostname + "-" + Date.now() + ".png";
      result = { ...shot, url, name };
      $("shot-image").src = url;
      $("shot-download").href = url;
      $("shot-download").download = name;
      $("shot-preview").classList.remove("hidden");
      $("shot-preview").scrollTop = 0;
      $("shot-download").classList.remove("hidden");
      $("shot-copy").classList.remove("hidden");
      info.textContent = `${shot.width} × ${shot.height} · PNG · 确认后保存为会话附件`;
    } catch (e) {
      if (revision !== current) return;
      info.classList.add("err");
      info.textContent = /activeTab|all_urls|permission|Cannot access/i.test(e.message)
        ? "请直接点击浏览器工具栏里的 Convault 图标后再截图。"
        : /MAX_CAPTURE/.test(e.message) ? "截图过于频繁，请稍后重试。" : e.message;
    } finally {
      if (revision === current) lock(false);
    }
  }

  function mode(active) {
    $("shot-panel").classList.toggle("hidden", !active);
    if (active) return take(false);
    clear();
    busy = false;
    $("btn-clip").disabled = false;
  }

  function init() {
    $("shot-visible").onclick = () => take(false);
    $("shot-full").onclick = () => take(true);
    $("shot-retry").onclick = () => take(full);
    $("shot-copy").onclick = copyImage;
  }
  return { mode, init, lock, get value() { return result; } };
})();

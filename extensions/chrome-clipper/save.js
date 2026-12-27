// Shared by the service worker, the popup and the video tab. The popup only hands a job over:
// Chrome closes it on the first click elsewhere, so the saving itself happens in the worker.
const MAX_UPLOADS = 12;

const cleanBase = (url) => (url || "").trim().replace(/\/+$/, "");

async function readConfig() {
  const saved = await chrome.storage.local.get(["serverUrl", "token"]);
  return { serverUrl: cleanBase(saved.serverUrl), token: (saved.token || "").trim() };
}

async function sha256(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

const accountKey = (config) => sha256(JSON.stringify([config.serverUrl, config.token]));

class ClipError extends Error {
  constructor(message, { status = 0, settings = false } = {}) {
    super(message);
    this.status = status;
    this.settings = settings;
  }
}

const PERMISSIONS = {
  create_conversations: "这个令牌不能新建会话。请选一个已有会话，或换一个有「创建会话」权限的令牌。",
  append_messages: "这个令牌不能写入会话。请换一个有「追加消息」权限的令牌。",
  upload_attachments: "这个令牌不能上传图片。请换一个有「上传附件」权限的令牌。",
};

// Say what happened and what to do next, whatever language the server answered in.
function explain(status, detail = "") {
  if (status === 401) return new ClipError("访问令牌已失效，请到设置里换一个新的。", { status, settings: true });
  if (status === 403) {
    const permission = Object.keys(PERMISSIONS).find((name) => detail.includes(name));
    return new ClipError(PERMISSIONS[permission] || "这个令牌没有权限访问所选会话。请换一个会话，或检查令牌的权限。",
      { status, settings: true });
  }
  if (/[\u4e00-\u9fff]/.test(detail)) return new ClipError(detail.split(" / ")[0], { status });
  const known = {
    404: "找不到这个会话，可能已被删除。请换一个会话。",
    413: "内容太大，服务器没有接收。",
    429: "操作太频繁，请过一分钟再试。",
    507: "Convault 的存储空间已满。",
  };
  if (known[status]) return new ClipError(known[status], { status });
  if (status >= 500) return new ClipError(`服务器暂时出错（${status}），请稍后再试。`, { status });
  return new ClipError(`服务器没有接受这次请求（${status}${detail ? "：" + detail : ""}）。`, { status });
}

async function clipApi(config, path, { method = "GET", body, contentType } = {}) {
  const headers = { Authorization: `Bearer ${config.token}` };
  if (body) headers["Content-Type"] = contentType || "application/json";
  let response, text;
  try {
    response = await fetch(config.serverUrl + path, {
      method, headers, body: !body || contentType ? body : JSON.stringify(body),
      signal: AbortSignal.timeout(120000),
    });
    text = await response.text();
  } catch (err) {
    throw new ClipError(err.name === "TimeoutError" ? "服务器太久没有回应，请稍后再试。"
      : "连不上 Convault，请检查网络或服务器地址。", { settings: err.name !== "TimeoutError" });
  }
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch {}
  if (!response.ok) {
    const detail = Array.isArray(data?.detail)
      ? data.detail.map((d) => d?.msg || JSON.stringify(d)).join("; ")
      : data?.detail;
    throw explain(response.status, String(detail || ""));
  }
  return data;
}

async function fetchImage(tabId, imgUrl) {
  // First try fetching inside the page tab so authenticated cookies & Referer are included.
  try {
    const res = await chrome.scripting.executeScript({
      target: { tabId },
      args: [imgUrl],
      func: async (url) => {
        try {
          const r = await fetch(url, { credentials: "include", signal: AbortSignal.timeout(20000) });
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
    const out = res?.[0]?.result;
    if (out?.b64) {
      const bytes = Uint8Array.from(atob(out.b64), (c) => c.charCodeAt(0));
      return { blob: new Blob([bytes], { type: out.mime }), mime: out.mime };
    }
  } catch {}
  // Fallback: fetch from the extension without leaking cross-origin cookies.
  try {
    const r = await fetch(imgUrl, {
      credentials: "omit", referrerPolicy: "no-referrer", signal: AbortSignal.timeout(20000),
    });
    if (!r.ok) return null;
    const mime = (r.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
    if (!mime.startsWith("image/")) return null;
    const blob = await r.blob();
    if (blob.size === 0 || blob.size > 10 * 1024 * 1024) return null;
    return { blob, mime };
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

const newPass = () => ({ id: crypto.randomUUID(), attachments: [], failed: [], next: 0, ready: false });

// `pass` is what a retry needs: the request id, what is already uploaded, and whether the final
// write was attempted. Once it was, the body must stay identical so the server can recognise it.
async function runClip({ config, form, pass, indexes, shot, save, report }) {
  const upload = async (convId, name, body, contentType) => {
    const up = await clipApi(config,
      `/api/clip/conversations/${encodeURIComponent(convId)}/upload?filename=${encodeURIComponent(name)}`,
      { method: "POST", body, contentType });
    if (!up?.attachment_id) throw new ClipError("服务器没有确认收到附件，请重试。");
    return up.attachment_id;
  };
  const extra = Boolean(indexes);
  indexes ||= form.images.map((_, i) => i);
  const total = indexes.length + 1;
  let convId = pass.convId || form.convId;

  if (!convId && (indexes.length || form.shot)) {
    await report("正在新建会话…", 0);
    const created = await clipApi(config, "/api/clip/conversations", {
      method: "POST",
      body: { title: form.newTitle, request_id: (pass.convRequest || pass.id) + "-conversation" },
    });
    convId = pass.convId = created.id;
    await save();
  }

  if (form.shot && !extra && !pass.attachments.length) {
    await report("正在上传截图…", 0.3);
    if (!shot) throw new ClipError("截图已丢失，请重新截图。");
    pass.attachments.push(await upload(convId, form.shot.name, shot, "image/png"));
    await save();
  }

  while (!pass.ready && pass.next < indexes.length) {
    const i = indexes[pass.next];
    const img = form.images[i];
    await report(`正在保存图片 ${pass.next + 1}/${indexes.length}`, pass.next / total);
    let fetched = await fetchImage(form.tabId, img.url);
    if (!fetched && img.fallback && img.fallback !== img.url) fetched = await fetchImage(form.tabId, img.fallback);
    let id = null;
    if (fetched) {
      try {
        id = await upload(convId, guessImgName(img.url, fetched.mime, i), fetched.blob, fetched.mime);
      } catch (err) {
        // One bad image must not cost the article. A lost connection or token stops here and resumes later.
        if (!err.status || err.status === 401) throw err;
        pass.reason = err.message;
        if (err.status === 403) {
          pass.failed.push(...indexes.slice(pass.next));
          pass.next = indexes.length;
          await save();
          break;
        }
      }
    }
    if (id) pass.attachments.push(id);
    else pass.failed.push(i);
    pass.next++;
    await save();
  }
  if (extra && !pass.attachments.length) {
    return { conversationId: convId, failed: pass.failed, reason: pass.reason };
  }

  await report("正在写入会话…", (total - 0.5) / total);
  pass.ready = true;
  await save();
  const res = await clipApi(config, "/api/clip/content", {
    method: "POST",
    body: {
      request_id: pass.id,
      url: form.url,
      title: extra ? `${form.title.slice(0, 290)}（补传图片）` : form.title,
      site_name: form.siteName || null,
      author: form.author || null,
      note: extra ? null : form.note || null,
      markdown: extra ? `补传 ${pass.attachments.length} 张图片。` : form.markdown,
      selection: extra ? "" : form.selection,
      conversation_id: convId,
      new_conversation_title: convId ? null : form.newTitle,
      attachment_ids: pass.attachments,
    },
  });
  const hash = res.web_url ? new URL(res.web_url, config.serverUrl).hash : "#/c/" + res.conversation_id;
  return {
    conversationId: res.conversation_id, link: config.serverUrl + "/" + hash,
    failed: pass.failed, reason: pass.reason,
  };
}

// Screenshots wait in IndexedDB: they exceed what messages and session storage should carry.
function shotStore(mode, action) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open("convault-clips", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("shots");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction("shots", mode);
      const request = action(tx.objectStore("shots"));
      tx.oncomplete = () => { db.close(); resolve(request.result); };
      tx.onerror = tx.onabort = () => { db.close(); reject(tx.error); };
    };
  });
}

// job-<digest> is the small record the popup watches; form-<digest> holds the content.
async function listJobs() {
  const all = await chrome.storage.session.get(null);
  return Object.entries(all).filter(([k]) => k.startsWith("job-")).map(([, job]) => job)
    .sort((a, b) => b.at - a.at);
}

async function dropContent(id) {
  await chrome.storage.session.remove("form-" + id);
  await shotStore("readwrite", (s) => s.delete(id)).catch(() => {});
}

async function dropJob(id) {
  await chrome.storage.session.remove("job-" + id);
  await dropContent(id);
}

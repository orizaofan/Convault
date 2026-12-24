// Settings and video tabs share a short-lived grant in extension-only session storage.
const DRIVE_SCOPE = "https://www.googleapis.com/auth/drive.file";
const DRIVE_API = "https://www.googleapis.com/drive/v3";
const UPLOAD_API = "https://www.googleapis.com/upload/drive/v3/files";
const DRIVE_CHUNK = 8 * 1024 * 1024;
const FOLDER = "application/vnd.google-apps.folder";
const FILE_FIELDS = "id,shared,ownedByMe,trashed,size,webViewLink";
const fileId = /^[a-zA-Z0-9_-]+$/;

async function connectDrive(clientId) {
  if (!/^[\w-]+\.apps\.googleusercontent\.com$/.test(clientId)) {
    throw new Error("请填写 Google Web 应用的 OAuth 客户端 ID。");
  }
  const redirect = chrome.identity.getRedirectURL("drive");
  const nonce = crypto.randomUUID();
  const auth = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  auth.search = new URLSearchParams({
    client_id: clientId, redirect_uri: redirect, response_type: "token",
    scope: DRIVE_SCOPE, state: nonce, prompt: "select_account",
  });
  const result = await chrome.identity.launchWebAuthFlow({ url: auth.href, interactive: true });
  if (!result) throw new Error("Google 授权已取消。");
  const callback = new URL(result);
  const params = new URLSearchParams(callback.hash.slice(1));
  if (callback.origin + callback.pathname !== redirect || params.get("state") !== nonce ||
      !params.get("access_token") || !params.get("scope")?.split(" ").includes(DRIVE_SCOPE)) {
    throw new Error("未获得 Google Drive 文件授权，请重新连接。");
  }
  const drive = new VideoDrive(params.get("access_token"));
  const { user } = await drive.json("/about?fields=user(permissionId,emailAddress,displayName)");
  if (!user?.permissionId) throw new Error("未能确认网盘账号。");
  const seconds = Math.min(Number(params.get("expires_in")), 3600);
  if (!Number.isFinite(seconds) || seconds <= 0) throw new Error("授权已过期，请重试。");
  return { token: drive.token, user, expiresAt: Date.now() + seconds * 1000 };
}

// Keep open transfer tabs in sync without persisting Google credentials to disk.
function watchDrive(update) {
  let timer;
  let changed = false;
  function apply(grant) {
    clearTimeout(timer);
    if (!grant) return update(null);
    const remaining = grant.expiresAt - Date.now();
    if (!(remaining > 0)) return update(null);
    const drive = new VideoDrive(grant.token);
    drive.user = grant.user;
    drive.expiresAt = grant.expiresAt;
    timer = setTimeout(() => update(null), remaining);
    update(drive);
  }
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "session" && changes.driveGrant) {
      changed = true;
      apply(changes.driveGrant.newValue);
    }
  });
  chrome.storage.session.get("driveGrant").then(({ driveGrant }) => {
    if (!changed) apply(driveGrant);
  });
}

async function digestHex(bytes) {
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(hash), (n) => n.toString(16).padStart(2, "0")).join("");
}

// A bounded-memory content key protects resumed uploads against a changed source file.
async function contentKey(file, postKey) {
  const hashes = [];
  for (let offset = 0; offset < file.size; offset += DRIVE_CHUNK) {
    hashes.push(await digestHex(await file.slice(offset, offset + DRIVE_CHUNK).arrayBuffer()));
  }
  return digestHex(new TextEncoder().encode([postKey, file.size, ...hashes].join(":")));
}

function checkPrivate(item) {
  if (!fileId.test(item?.id || "") || item.shared !== false || !item.ownedByMe || item.trashed) {
    throw new Error("无法确认文件或目录为本人私有，请检查网盘共享设置。");
  }
  return item;
}

function driveLink(value) {
  const match = value.trim().match(/^https:\/\/drive\.google\.com\/file\/d\/([\w-]+)\/(?:view|preview)(?:[?#].*)?$/);
  if (!match) throw new Error("请输入形如 https://drive.google.com/file/d/…/view 的文件链接。");
  return `https://drive.google.com/file/d/${match[1]}/view`;
}

class VideoDrive {
  constructor(token) {
    this.token = token;
  }

  async request(url, init = {}) {
    const target = new URL(url);
    if (target.origin !== "https://www.googleapis.com" || target.username || target.password ||
        !(target.pathname.startsWith("/drive/v3/") || target.pathname === "/upload/drive/v3/files")) {
      throw new Error("网盘上传地址无效。");
    }
    const response = await fetch(target.href, {
      ...init, headers: { ...init.headers, Authorization: "Bearer " + this.token },
      credentials: "omit", redirect: "error", referrerPolicy: "no-referrer",
      signal: AbortSignal.timeout(120000),
    });
    if (response.status === 401) {
      const { driveGrant } = await chrome.storage.session.get("driveGrant");
      if (driveGrant?.token === this.token) await chrome.storage.session.remove("driveGrant");
      throw new Error("Google 授权已过期，请前往设置重新连接。");
    }
    return response;
  }

  async json(path, body) {
    const init = body ? {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    } : {};
    const res = await this.request(DRIVE_API + path, init);
    if (!res.ok) throw new Error(`无法访问 Google Drive（HTTP ${res.status}），请检查授权、API 配置和剩余空间。`);
    return res.json();
  }

  async find(parent, condition) {
    const q = `'${parent}' in parents and trashed=false and ${condition}`;
    const search = new URLSearchParams({ q, spaces: "drive", fields: `files(${FILE_FIELDS})`, pageSize: "1" });
    const { files } = await this.json("/files?" + search);
    return files?.[0] && checkPrivate(files[0]);
  }

  async folder(month) {
    if (!/^\d{4}-\d{2}$/.test(month)) throw new Error("日期无效。");
    let parent = "root";
    for (const name of ["Convault", "X", month]) {
      const tag = "convaultClipper";
      const existing = await this.find(parent,
        `mimeType='${FOLDER}' and name='${name}' and appProperties has { key='${tag}' and value='video' }`);
      const folder = existing || checkPrivate(await this.json("/files?fields=" + FILE_FIELDS, {
        name, mimeType: FOLDER, parents: [parent], appProperties: { [tag]: "video" },
      }));
      parent = folder.id;
    }
    return parent;
  }

  async upload(file, video, report) {
    report("正在核对文件…");
    const hash = await contentKey(file, video.key);
    const key = `drive-${this.user.permissionId}-${hash}`;
    return navigator.locks.request(key, async () => {
      const parent = await navigator.locks.request("clip-folders-" + this.user.permissionId,
        () => this.folder(video.month));
      const existing = await this.find(parent, `appProperties has { key='convaultVideo' and value='${hash}' }`);
      const finish = async (item) => {
        checkPrivate(item);
        if (Number(item.size) !== file.size) throw new Error("网盘文件大小不一致，请重试。");
        const link = driveLink(item.webViewLink || `https://drive.google.com/file/d/${item.id}/view`);
        await chrome.storage.session.remove(key);
        return link;
      };
      if (existing) return finish(existing);
      let checkpoint = (await chrome.storage.session.get(key))[key];
      if (checkpoint?.parent !== parent) checkpoint = null;
      if (!checkpoint) {
        const { ids } = await this.json("/files/generateIds?count=1&space=drive");
        if (!fileId.test(ids?.[0] || "")) throw new Error("未能分配 Drive 文件编号。");
        checkpoint = { parent, id: ids[0] };
        await chrome.storage.session.set({ [key]: checkpoint });
      }
      let probe = Boolean(checkpoint.url);
      let offset = 0;
      let failures = 0;
      let restarts = 0;
      while (offset < file.size) {
        if (!checkpoint.url) {
          const start = await this.request(UPLOAD_API + "?uploadType=resumable&fields=" + FILE_FIELDS, {
            method: "POST",
            headers: {
              "Content-Type": "application/json", "X-Upload-Content-Type": "video/mp4",
              "X-Upload-Content-Length": String(file.size),
            },
            body: JSON.stringify({
              id: checkpoint.id, name: video.name, mimeType: "video/mp4", parents: [parent],
              appProperties: { convaultVideo: hash },
            }),
          });
          if (start.status === 409) return finish(await this.json(`/files/${checkpoint.id}?fields=${FILE_FIELDS}`));
          const url = start.headers.get("Location");
          if (!start.ok || !url?.startsWith(UPLOAD_API + "?")) {
            throw new Error(`无法开始上传（HTTP ${start.status}），请检查 Drive 权限及容量。`);
          }
          checkpoint.url = url;
          await chrome.storage.session.set({ [key]: checkpoint });
        }
        const end = Math.min(file.size, offset + DRIVE_CHUNK);
        const range = probe ? "*" : `${offset}-${end - 1}`;
        report(probe ? "正在检查断点…" : `正在上传 ${Math.floor(offset / file.size * 100)}%`);
        let res;
        try {
          res = await this.request(checkpoint.url, {
            method: "PUT",
            headers: { "Content-Type": "video/mp4", "Content-Range": `bytes ${range}/${file.size}` },
            body: probe ? new Blob() : file.slice(offset, end),
          });
        } catch (err) {
          if (!(err instanceof TypeError) && err.name !== "TimeoutError") throw err;
        }
        if (!res || res.status >= 500 || res.status === 429) {
          if (++failures > 3) throw new Error("上传中断，断点已保留，请重试。");
          await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** failures));
          probe = true;
          continue;
        }
        if (res.ok) return finish(await res.json());
        if (res.status === 404 || res.status === 410) {
          if (++restarts > 1) throw new Error("上传会话失效，请重试。");
          delete checkpoint.url;
          offset = 0;
          probe = false;
          continue;
        }
        if (res.status !== 308) throw new Error(`上传失败（HTTP ${res.status}），可重新连接后重试。`);
        const header = res.headers.get("Range");
        const next = header ? Number(header.match(/^bytes=0-(\d+)$/)?.[1]) + 1 : 0;
        if (!Number.isSafeInteger(next) || next >= file.size || (!probe && (next <= offset || next > end))) {
          throw new Error("网盘返回的断点无效，已停止上传。");
        }
        if (next > offset) failures = 0;
        offset = next;
        probe = false;
      }
    });
  }
}

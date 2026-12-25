import { tr } from "./i18n";
import { useCallback, useEffect, useMemo, useState } from "react";
import { api, url } from "./api";
import { getStorageSpaceId, getStorageUserId, onStorageUserChange } from "./storageScope";

export type LocalCacheCategory = "audio" | "video" | "image" | "document";

export interface LocalCacheMeta {
  attachmentId: string;
  spaceId?: number | null;
  sha256: string;
  originalName: string;
  mime?: string | null;
  preview?: string | null;
  sizeBytes: number;
  conversationId?: string | null;
  conversationTitle?: string | null;
  messageSeq?: number | null;
}

export interface LocalCacheEntry {
  cacheKey: string;
  userId: number;
  spaceId: number | null;
  attachmentId: string;
  sha256: string;
  originalName: string;
  mime: string;
  category: LocalCacheCategory;
  sizeBytes: number;
  conversationId: string | null;
  conversationTitle: string | null;
  messageSeq: number | null;
  storageBackend: "opfs" | "idb";
  opfsFileName: string;
  cachedAt: number;
  lastAccessedAt: number;
  boundCopy?: { bindingId: string; folderName: string; fileName: string };
}

export interface LocalCachePrefs {
  autoCacheAudio: boolean;
  autoCacheMediaMaxMb: number;
  clearOnLogout: boolean;
}

export interface LocalCacheSummary {
  totalBytes: number;
  totalCount: number;
  byCategory: Record<LocalCacheCategory, { bytes: number; count: number }>;
  browserQuotaBytes: number | null;
  browserUsageBytes: number | null;
}

const DB_NAME = "convault_local_cache_v1";
const DB_VERSION = 2;
const STORE_ENTRIES = "entries";
const STORE_BLOBS = "blobs";
const STORE_HANDLES = "handles";
const MAX_LOCAL_CACHE_FILE_BYTES = 512 * 1024 * 1024; // 512 MiB safety ceiling per file

const DEFAULT_PREFS: LocalCachePrefs = {
  autoCacheAudio: true,
  autoCacheMediaMaxMb: 10,
  clearOnLogout: false,
};

function prefsKey(userId: number | null): string {
  return userId != null ? `convault.local-cache-prefs.u${userId}` : "convault.local-cache-prefs.anon";
}

export function getLocalCachePrefs(userId: number | null = getStorageUserId()): LocalCachePrefs {
  try {
    const raw = localStorage.getItem(prefsKey(userId));
    if (!raw) return { ...DEFAULT_PREFS };
    const parsed = JSON.parse(raw) as Partial<LocalCachePrefs>;
    return {
      autoCacheAudio: typeof parsed.autoCacheAudio === "boolean" ? parsed.autoCacheAudio : DEFAULT_PREFS.autoCacheAudio,
      autoCacheMediaMaxMb:
        typeof parsed.autoCacheMediaMaxMb === "number" && Number.isFinite(parsed.autoCacheMediaMaxMb) && parsed.autoCacheMediaMaxMb >= 0
          ? Math.min(200, Math.round(parsed.autoCacheMediaMaxMb))
          : DEFAULT_PREFS.autoCacheMediaMaxMb,
      clearOnLogout: typeof parsed.clearOnLogout === "boolean" ? parsed.clearOnLogout : DEFAULT_PREFS.clearOnLogout,
    };
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

export function setLocalCachePrefs(
  patch: Partial<LocalCachePrefs>,
  userId: number | null = getStorageUserId(),
): LocalCachePrefs {
  const next = { ...getLocalCachePrefs(userId), ...patch };
  try {
    localStorage.setItem(prefsKey(userId), JSON.stringify(next));
  } catch {
    /* ignore storage quota errors */
  }
  emitChange();
  return next;
}

export function classifyLocalCategory(mime?: string | null, preview?: string | null): LocalCacheCategory {
  if (preview === "audio" || mime?.startsWith("audio/")) return "audio";
  if (preview === "video" || mime?.startsWith("video/")) return "video";
  if (preview === "image" || preview === "gif" || preview === "svg" || mime?.startsWith("image/")) return "image";
  return "document";
}

function makeCacheKey(userId: number, attachmentId: string): string {
  return `${userId}:${attachmentId}`;
}

function safeFileSegment(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 80) || "att";
}

// --- Reactive pub/sub for UI components ---
const listeners = new Set<() => void>();
let changeVersion = 0;

function emitChange(): void {
  changeVersion += 1;
  for (const fn of listeners) fn();
}

export function subscribeLocalCache(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

// --- Object URL pool & in-flight download deduplication ---
const blobUrlPool = new Map<string, { url: string; sha256: string; userId: number }>();
const inFlight = new Map<string, { promise: Promise<string>; controller: AbortController }>();
const progressMap = new Map<string, number>();
const errorMap = new Map<string, string>();
const touchThrottle = new Map<string, number>();

// A session change invalidates reads too, including A -> B -> A while a read is pending.
let sessionVersion = 0;
const userVersions = new Map<number, number>();
const keyVersions = new Map<string, number>();
let storageTail: Promise<unknown> = Promise.resolve();
let directoryTail: Promise<unknown> = Promise.resolve();
const bindingVersions = new Map<number, number>();
const directoryCancels = new Map<number, Set<() => void>>();

function cancelDirectoryOperations(userId: number): void {
  bindingVersions.set(userId, (bindingVersions.get(userId) ?? 0) + 1);
  for (const cancel of directoryCancels.get(userId) ?? []) cancel();
}


// Serialize persistence and deletion. A clear cannot finish while an earlier write or
// metadata touch can still recreate a file. Network downloads never hold this queue.
function withStorage<T>(action: () => Promise<T>): Promise<T> {
  const result = storageTail.then(action);
  storageTail = result.catch(() => {});
  return result;
}

function cacheScope(userId: number, attachmentId: string) {
  const cacheKey = makeCacheKey(userId, attachmentId);
  const session = sessionVersion;
  const userVersion = userVersions.get(userId) ?? 0;
  const keyVersion = keyVersions.get(cacheKey) ?? 0;
  const valid = () => getStorageUserId() === userId && sessionVersion === session
    && (userVersions.get(userId) ?? 0) === userVersion && (keyVersions.get(cacheKey) ?? 0) === keyVersion;
  return {
    userId, cacheKey, valid,
    check: () => { if (!valid()) throw new DOMException("Cache operation cancelled", "AbortError"); },
  };
}
type CacheScope = ReturnType<typeof cacheScope>;

function cancelKey(cacheKey: string): void {
  keyVersions.set(cacheKey, (keyVersions.get(cacheKey) ?? 0) + 1);
  inFlight.get(cacheKey)?.controller.abort();
  inFlight.delete(cacheKey);
  progressMap.delete(cacheKey);
  errorMap.delete(cacheKey);
  touchThrottle.delete(cacheKey);
  revokeCacheKeyUrl(cacheKey);
}

function cancelUser(userId: number): void {
  cancelDirectoryOperations(userId);
  userVersions.set(userId, (userVersions.get(userId) ?? 0) + 1);
  for (const key of inFlight.keys()) if (key.startsWith(`${userId}:`)) cancelKey(key);
  revokeUserBlobUrls(userId);
}

function revokeCacheKeyUrl(cacheKey: string): void {
  const item = blobUrlPool.get(cacheKey);
  if (item) {
    try {
      URL.revokeObjectURL(item.url);
    } catch {
      /* ignore */
    }
    blobUrlPool.delete(cacheKey);
  }
}

function revokeUserBlobUrls(userId?: number): void {
  for (const [k, item] of blobUrlPool.entries()) {
    if (userId === undefined || item.userId === userId) {
      try {
        URL.revokeObjectURL(item.url);
      } catch {
        /* ignore */
      }
      blobUrlPool.delete(k);
    }
  }
}

let lastTrackedUid: number | null = getStorageUserId();
onStorageUserChange((nextUid) => {
  const prevUid = lastTrackedUid;
  lastTrackedUid = nextUid;
  if (prevUid !== nextUid) {
    sessionVersion += 1;
    if (prevUid != null) cancelUser(prevUid);
    revokeUserBlobUrls();
    if (prevUid != null) {
      const prefs = getLocalCachePrefs(prevUid);
      if (prefs.clearOnLogout) {
        void deleteBoundHandle(prevUid);
        void clearAllLocalCache(prevUid);
      }
    }
    emitChange();
  }
});

// --- IndexedDB helpers ---
let dbPromise: Promise<IDBDatabase | null> | null = null;
let cacheUpgradeBlocked = false;

export function localCacheStorageNotice(): string | null {
  return cacheUpgradeBlocked
    ? tr("本地缓存正在等待升级，请关闭其他旧版 Convault 标签页；关闭后会自动恢复。")
    : null;
}


function openCacheDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_ENTRIES)) {
          const store = db.createObjectStore(STORE_ENTRIES, { keyPath: "cacheKey" });
          store.createIndex("by_user", "userId", { unique: false });
        }
        if (!db.objectStoreNames.contains(STORE_BLOBS)) {
          const bStore = db.createObjectStore(STORE_BLOBS, { keyPath: "cacheKey" });
          bStore.createIndex("by_user", "userId", { unique: false });
        }
        if (!db.objectStoreNames.contains(STORE_HANDLES)) {
          db.createObjectStore(STORE_HANDLES, { keyPath: "userId" });
        }
      };
      // Another tab's blocked open request can queue this request before onblocked
      // is delivered. Bound that wait too, while retaining automatic recovery.
      const waiting = () => {
        cacheUpgradeBlocked = true;
        // Keep this open request alive so closing the old tab resumes the upgrade,
        // but settle callers now instead of leaving settings/downloads hanging.
        resolve(null);
        emitChange();
      };
      const waitTimer = setTimeout(waiting, 2000);
      req.onblocked = () => { clearTimeout(waitTimer); waiting(); };
      req.onsuccess = () => {
        clearTimeout(waitTimer);
        const db = req.result;
        db.onversionchange = () => {
          db.close();
          dbPromise = null;
        };
        db.onclose = () => { dbPromise = null; };
        const wasBlocked = cacheUpgradeBlocked;
        cacheUpgradeBlocked = false;
        dbPromise = Promise.resolve(db);
        resolve(db);
        if (wasBlocked) emitChange();
      };
      req.onerror = () => {
        clearTimeout(waitTimer);
        dbPromise = null;
        resolve(null);
      };
    } catch {
      dbPromise = null;
      resolve(null);
    }
  });
  return dbPromise;
}

async function idbGet<T>(storeName: string, key: string): Promise<T | null> {
  const db = await openCacheDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(storeName, "readonly");
      const req = tx.objectStore(storeName).get(key);
      req.onsuccess = () => resolve((req.result as T | undefined) ?? null);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function idbPut<T>(storeName: string, value: T): Promise<boolean> {
  const db = await openCacheDb();
  if (!db) return false;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(storeName, "readwrite");
      tx.objectStore(storeName).put(value);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
      tx.onabort = () => resolve(false);
    } catch {
      resolve(false);
    }
  });
}

async function idbDelete(storeName: string, key: string): Promise<void> {
  const db = await openCacheDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(storeName, "readwrite");
      tx.objectStore(storeName).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

async function idbGetAllForUser<T>(storeName: string, userId: number): Promise<T[]> {
  const db = await openCacheDb();
  if (!db) return [];
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(storeName, "readonly");
      const idx = tx.objectStore(storeName).index("by_user");
      const req = idx.getAll(IDBKeyRange.only(userId));
      req.onsuccess = () => resolve((req.result as T[]) ?? []);
      req.onerror = () => resolve([]);
    } catch {
      resolve([]);
    }
  });
}

// --- OPFS + IDB blob storage backend ---
async function openOpfsUserDir(userId: number, create = false): Promise<FileSystemDirectoryHandle | null> {
  try {
    if (typeof navigator === "undefined" || !navigator.storage || typeof navigator.storage.getDirectory !== "function") {
      return null;
    }
    const root = await navigator.storage.getDirectory();
    const cacheRoot = await root.getDirectoryHandle("convault_cache", { create });
    return await cacheRoot.getDirectoryHandle(`u_${userId}`, { create });
  } catch {
    return null;
  }
}

async function writeBlobToStorage(
  userId: number,
  cacheKey: string,
  opfsFileName: string,
  blob: Blob,
): Promise<"opfs" | "idb"> {
  try {
    const dir = await openOpfsUserDir(userId, true);
    if (dir) {
      const fh = await dir.getFileHandle(opfsFileName, { create: true });
      const anyFh = fh as unknown as {
        createWritable?: () => Promise<{ write: (data: Blob) => Promise<void>; close: () => Promise<void> }>;
      };
      if (typeof anyFh.createWritable === "function") {
        const writable = await anyFh.createWritable();
        await writable.write(blob);
        await writable.close();
        return "opfs";
      }
    }
  } catch {
    /* fall through to IndexedDB blobs */
  }
  // WebKit private/ephemeral stores can reject Blob values even when IndexedDB
  // works. ArrayBuffer is cloneable there; existing Blob records remain readable.
  const ok = await idbPut(STORE_BLOBS, { cacheKey, userId, data: await blob.arrayBuffer(), mime: blob.type });
  if (!ok) throw new Error(tr("浏览器本地存储空间不足或已禁用"));
  return "idb";
}

async function readBlobFromStorage(entry: LocalCacheEntry): Promise<Blob | null> {
  if (entry.storageBackend === "opfs") {
    try {
      const dir = await openOpfsUserDir(entry.userId, false);
      if (!dir) return null;
      const fh = await dir.getFileHandle(entry.opfsFileName, { create: false });
      return await fh.getFile();
    } catch {
      return null;
    }
  }
  const rec = await idbGet<{ blob?: Blob; data?: ArrayBuffer; mime?: string }>(STORE_BLOBS, entry.cacheKey);
  return rec?.blob ?? (rec?.data ? new Blob([rec.data], { type: rec.mime || entry.mime }) : null);
}

async function removeEntryStorage(entry: LocalCacheEntry): Promise<void> {
  revokeCacheKeyUrl(entry.cacheKey);
  if (entry.storageBackend === "opfs") {
    try {
      const dir = await openOpfsUserDir(entry.userId, false);
      if (dir) await dir.removeEntry(entry.opfsFileName);
    } catch {
      /* ignore NotFoundError */
    }
  }
  await idbDelete(STORE_BLOBS, entry.cacheKey);
  await idbDelete(STORE_ENTRIES, entry.cacheKey);
}

/** Resolve an Object URL if this attachment is already cached locally; never hits the network. */
export async function resolveCachedBlobUrl(meta: LocalCacheMeta): Promise<string | null> {
  const userId = getStorageUserId();
  if (userId == null || !meta.attachmentId) return null;
  const scope = cacheScope(userId, meta.attachmentId);
  return withStorage(() => resolveForScope(meta, scope)).catch((err) => {
    if (!scope.valid()) return null;
    throw err;
  });
}

// Called only inside withStorage, so cleanup also waits for metadata touches.
async function resolveForScope(meta: LocalCacheMeta, scope: CacheScope): Promise<string | null> {
  scope.check();
  const { userId, cacheKey } = scope;
  const pooled = blobUrlPool.get(cacheKey);
  if (pooled && pooled.sha256 === meta.sha256) {
    await maybeTouchEntry(cacheKey, meta);
    scope.check();
    return pooled.url;
  }
  const entry = await idbGet<LocalCacheEntry>(STORE_ENTRIES, cacheKey);
  scope.check();
  if (!entry) return null;
  if (meta.sha256 && entry.sha256 && entry.sha256 !== meta.sha256) {
    await removeEntryStorage(entry);
    emitChange();
    return null;
  }
  const blob = await readBlobFromStorage(entry);
  scope.check();
  if (!blob) {
    await idbDelete(STORE_ENTRIES, cacheKey);
    emitChange();
    return null;
  }
  await maybeTouchEntry(cacheKey, meta, entry);
  scope.check();
  revokeCacheKeyUrl(cacheKey);
  const objUrl = URL.createObjectURL(blob);
  blobUrlPool.set(cacheKey, { url: objUrl, sha256: entry.sha256, userId });
  return objUrl;
}

async function maybeTouchEntry(cacheKey: string, meta: LocalCacheMeta, known?: LocalCacheEntry): Promise<void> {
  const now = Date.now();
  const last = touchThrottle.get(cacheKey) ?? 0;
  const entry = known ?? (await idbGet<LocalCacheEntry>(STORE_ENTRIES, cacheKey));
  if (!entry) return;
  const needsContextPatch =
    (!!meta.conversationId && !entry.conversationId) ||
    (!!meta.conversationTitle && meta.conversationTitle !== entry.conversationTitle) ||
    (meta.messageSeq != null && entry.messageSeq == null);
  if (!needsContextPatch && now - last < 60_000) return;
  touchThrottle.set(cacheKey, now);
  await idbPut<LocalCacheEntry>(STORE_ENTRIES, {
    ...entry,
    conversationId: meta.conversationId || entry.conversationId,
    conversationTitle: meta.conversationTitle || entry.conversationTitle,
    messageSeq: meta.messageSeq ?? entry.messageSeq,
    lastAccessedAt: now,
  });
}

/** Download an attachment from the server into OPFS/IndexedDB and return a local blob: URL. */
export async function cacheAttachmentToLocal(meta: LocalCacheMeta): Promise<string> {
  const userId = getStorageUserId();
  if (userId == null) throw new Error(tr("请先登录再缓存文件到本地"));
  if (meta.sizeBytes > MAX_LOCAL_CACHE_FILE_BYTES) {
    throw new Error(tr("单个文件超过 512 MB，请直接保存到系统磁盘"));
  }
  const scope = cacheScope(userId, meta.attachmentId);
  const { cacheKey } = scope;
  const running = inFlight.get(cacheKey);
  if (running) return running.promise;
  const controller = new AbortController();
  // Capture the space and URL before any await; switching spaces must not relabel a download.
  const spaceId = meta.spaceId !== undefined ? meta.spaceId : getStorageSpaceId();
  const downloadUrl = url(`/api/attachments/${meta.attachmentId}/content`, spaceId);
  const task = (async () => {
    try {
      const already = await withStorage(() => resolveForScope(meta, scope));
      scope.check();
      if (already) return already;
      errorMap.delete(cacheKey);
      progressMap.set(cacheKey, 0);
      emitChange();
      const res = await fetch(downloadUrl, { credentials: "include", signal: controller.signal });
      scope.check();
      if (!res.ok) throw new Error(tr("下载失败（HTTP {status}）", { status: res.status }));
      const total = Number(res.headers.get("content-length") || meta.sizeBytes || 0);
      const mime = meta.mime || res.headers.get("content-type") || "application/octet-stream";
      let blob: Blob;
      if (res.body && typeof res.body.getReader === "function") {
        const reader = res.body.getReader();
        const chunks: Uint8Array[] = [];
        let loaded = 0;
        let lastEmit = 0;
        while (true) {
          const { done, value } = await reader.read();
          scope.check();
          if (done) break;
          if (value) {
            loaded += value.byteLength;
            if (loaded > MAX_LOCAL_CACHE_FILE_BYTES) {
              await reader.cancel();
              throw new Error(tr("单个文件超过 512 MB，请直接保存到系统磁盘"));
            }
            chunks.push(value);
            if (total > 0) {
              const pct = Math.min(99, Math.round((loaded / total) * 100));
              const now = Date.now();
              if (now - lastEmit >= 75 || pct >= 99) {
                lastEmit = now;
                progressMap.set(cacheKey, pct);
                emitChange();
              }
            }
          }
        }
        blob = new Blob(chunks as BlobPart[], { type: mime });
      } else {
        blob = await res.blob();
      }
      scope.check();
      if (blob.size > MAX_LOCAL_CACHE_FILE_BYTES) throw new Error(tr("单个文件超过 512 MB，请直接保存到系统磁盘"));
      return await withStorage(async () => {
        scope.check();
        const existing = await idbGet<LocalCacheEntry>(STORE_ENTRIES, cacheKey);
        scope.check();
        const opfsFileName = `${safeFileSegment(meta.attachmentId)}_${safeFileSegment((meta.sha256 || "raw").slice(0, 16))}`;
        const backend = await writeBlobToStorage(userId, cacheKey, opfsFileName, blob);
        const now = Date.now();
        const entry: LocalCacheEntry = {
          cacheKey, userId, spaceId, attachmentId: meta.attachmentId,
          sha256: meta.sha256 || "", originalName: meta.originalName, mime,
          category: classifyLocalCategory(mime, meta.preview), sizeBytes: blob.size,
          conversationId: meta.conversationId || existing?.conversationId || null,
          conversationTitle: meta.conversationTitle || existing?.conversationTitle || null,
          messageSeq: meta.messageSeq ?? existing?.messageSeq ?? null,
          storageBackend: backend, opfsFileName, cachedAt: now, lastAccessedAt: now,
          boundCopy: existing?.boundCopy,
        };
        // If cancelled during the storage write, remove its partial output while
        // still holding the queue, before a replacement download can persist.
        if (!scope.valid() || !(await idbPut(STORE_ENTRIES, entry))) {
          await removeEntryStorage(entry);
          scope.check();
          throw new Error(tr("浏览器本地存储空间不足或已禁用"));
        }
        scope.check();
        revokeCacheKeyUrl(cacheKey);
        const objUrl = URL.createObjectURL(blob);
        blobUrlPool.set(cacheKey, { url: objUrl, sha256: entry.sha256, userId });
        return objUrl;
      });
    } catch (err) {
      if (scope.valid()) errorMap.set(cacheKey, (err as Error).message || tr("本地缓存失败"));
      throw err;
    } finally {
      if (inFlight.get(cacheKey)?.controller === controller) {
        inFlight.delete(cacheKey);
        progressMap.delete(cacheKey);
      }
      emitChange();
    }
  })();
  inFlight.set(cacheKey, { promise: task, controller });
  return task;
}

export function triggerAnchorDownload(href: string, fileName: string): void {
  if (typeof document === "undefined") return;
  const a = document.createElement("a");
  a.href = href;
  a.download = fileName || "download";
  a.rel = "noopener";
  document.body.appendChild(a);
  a.click();
  a.remove();
}

/** Remove a file this page just created. The browser can hold its write lock briefly after an abort. */
async function removeNewFile(dir: FsDirHandle, name: string): Promise<void> {
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      return await dir.removeEntry(name);
    } catch (err) {
      if ((err as DOMException)?.name !== "NoModificationAllowedError") return;
      await new Promise((r) => setTimeout(r, 50));
    }
  }
}

/** Save attachment to OS disk: writes cleanly to bound local folder if configured, instant 0ms save if cached, else native download. */
export async function saveAttachmentToDisk(meta: LocalCacheMeta): Promise<{ boundPath?: string } | void> {
  meta = { ...meta, spaceId: meta.spaceId !== undefined ? meta.spaceId : getStorageSpaceId() };
  const userId = getStorageUserId();
  if (userId == null) return;
  const scope = cacheScope(userId, meta.attachmentId);
  let synced: Awaited<ReturnType<typeof syncAttachmentToBoundDirectory>> = null;
  try {
    synced = await syncAttachmentToBoundDirectory(meta);
  } catch (err) {
    if ((err as DOMException)?.name === "AbortError") return;
    // A denied/unavailable directory can still use the normal browser download.
  }
  if (!scope.valid()) return;
  if (synced) {
    return { boundPath: `${synced.dirName}/${synced.relativePath}` };
  }
  const downloadUrl = url(`/api/attachments/${meta.attachmentId}/content`, meta.spaceId);
  const existingUrl = await resolveCachedBlobUrl(meta).catch(() => null);
  if (!scope.valid()) return;
  if (existingUrl) {
    triggerAnchorDownload(existingUrl, meta.originalName);
    return;
  }
  triggerAnchorDownload(downloadUrl, meta.originalName);
}

// --- Desktop Office URI launch, bound local folder sync, and system Open-With ---

export function localOfficeOpenLabel(appName: string): string {
  return typeof window !== "undefined" && (window as Window & { __convaultNativeOffice?: boolean }).__convaultNativeOffice
    ? tr("用本地应用打开") : tr("用本地 {app} 打开", { app: appName });
}

export interface LocalOfficeApp {
  scheme: "ms-word" | "ms-excel" | "ms-powerpoint";
  appName: "Word" | "Excel" | "PowerPoint";
}

/** Desktop Office handlers exist only on macOS / Windows desktops (or inside the Convault Mac app). Elsewhere
 *  the protocol click silently does nothing, so the button is not offered at all. */
function canLaunchLocalOffice(): boolean {
  if (typeof window === "undefined" || typeof navigator === "undefined") return false;
  if ((window as Window & { __convaultNativeOffice?: boolean }).__convaultNativeOffice) return true;
  const ua = navigator.userAgent || "";
  if (/Android|iPhone|iPad|iPod|Mobile/i.test(ua)) return false;
  if (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1) return false; // iPadOS reports a Mac UA
  return /Macintosh|Windows/.test(ua);
}

export function officeAppForFile(originalName: string, mime?: string | null): LocalOfficeApp | null {
  if (!canLaunchLocalOffice()) return null;
  const nativeMac = typeof window !== "undefined" && Boolean((window as Window & { __convaultNativeOffice?: boolean }).__convaultNativeOffice);
  const lower = (originalName || "").trim().toLowerCase();
  const dot = lower.lastIndexOf(".");
  const ext = dot >= 0 ? lower.slice(dot + 1) : "";
  if (["doc", "docx", "dot", "dotx", "rtf"].includes(ext)) {
    return { scheme: "ms-word", appName: "Word" };
  }
  if (["xls", "xlsx", "xlt", "xltx"].includes(ext) || (nativeMac && ext === "csv")) {
    return { scheme: "ms-excel", appName: "Excel" };
  }
  if (["ppt", "pptx", "pps", "ppsx", "pot", "potx"].includes(ext)) {
    return { scheme: "ms-powerpoint", appName: "PowerPoint" };
  }
  const m = (mime || "").toLowerCase();
  if (m.includes("wordprocessingml") || m === "application/msword" || m === "application/rtf") {
    return { scheme: "ms-word", appName: "Word" };
  }
  if (m.includes("spreadsheetml") || m === "application/vnd.ms-excel") {
    return { scheme: "ms-excel", appName: "Excel" };
  }
  if (m.includes("presentationml") || m === "application/vnd.ms-powerpoint") {
    return { scheme: "ms-powerpoint", appName: "PowerPoint" };
  }
  return null;
}

function safeOsSegment(raw: string, fallback: string): string {
  const cleaned = (raw || "")
    .replace(/[\u0000-\u001f<>:"/\\|?*]+/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+|\.+$/g, "");
  return (cleaned || fallback).slice(0, 100);
}

export function safeOsFileName(raw: string): string {
  const trimmed = (raw || "").replace(/[\u0000-\u001f<>:"/\\|?*]+/g, "_").trim();
  if (!trimmed || trimmed === "." || trimmed === "..") return "document";
  // Leave room for local prefixes and keep the extension used by Office.
  const utf8 = new TextEncoder();
  if (utf8.encode(trimmed).length <= 180) return trimmed;
  const ext = trimmed.match(/\.[a-z0-9]{1,16}$/i)?.[0] ?? "";
  let remaining = 180 - ext.length;
  let stem = "";
  for (const char of trimmed) {
    remaining -= utf8.encode(char).length;
    if (remaining < 0) break;
    stem += char;
  }
  return stem + ext;
}

export function officeCopyKey(attachmentId: string) {
  return [getStorageUserId(), getStorageSpaceId() ?? 0, attachmentId].join("-");
}

/** Launch local desktop Word / Excel / PowerPoint (or WPS) directly via Office URI scheme without polluting Downloads. */
export async function openInLocalOfficeApp(
  attachmentId: string,
  originalName: string,
  mime?: string | null,
  spaceId?: number | null,
): Promise<void> {
  const uid = getStorageUserId();
  if (uid == null) return;
  const scope = cacheScope(uid, attachmentId);
  const office = officeAppForFile(originalName, mime);
  if (!office) throw new Error(tr("该文件类型不支持通过 Office 协议直接打开"));
  const res = await api<{ url: string }>("POST", `/api/attachments/${attachmentId}/download-url`, {
    ttl_seconds: 300,
  }, { spaceId });
  scope.check();
  const marker = "/dl/";
  const idx = res.url.indexOf(marker);
  if (idx < 0) throw new Error(tr("无法生成本地打开链接"));
  const grantToken = res.url.slice(idx + marker.length).split(/[/?#]/, 1)[0];
  const filePart = encodeURIComponent(safeOsFileName(originalName));
  // Same origin as this page (the Mac app only trusts its own server), keeping any base path of the deployment.
  const basePath = (() => {
    try {
      return new URL(res.url).pathname.slice(0, new URL(res.url).pathname.indexOf(marker));
    } catch {
      return "";
    }
  })();
  const origin = typeof window !== "undefined" ? window.location.origin : "";
  const streamUrl = origin ? `${origin}${basePath}/dl/${grantToken}/${filePart}` : `${res.url}/${filePart}`;
  const native = (window as Window & { __convaultReturnCopy?: boolean }).__convaultReturnCopy;
  const hint = native ? `#cv-copy=${officeCopyKey(attachmentId)}` : "";
  const protocolUri = `${office.scheme}:ofv|u|${streamUrl}${hint}`;
  if (typeof document !== "undefined") {
    const a = document.createElement("a");
    a.href = protocolUri;
    a.rel = "noopener";
    document.body.appendChild(a);
    a.click();
    a.remove();
  }
}

interface FsWritable {
  write: (data: Blob) => Promise<void>;
  close: () => Promise<void>;
  abort: () => Promise<void>;
}

interface FsFileHandle {
  getFile: () => Promise<File>;
  createWritable?: () => Promise<FsWritable>;
}

interface FsDirHandle {
  name: string;
  removeEntry: (name: string) => Promise<void>;
  queryPermission?: (opts: { mode: "read" | "readwrite" }) => Promise<"granted" | "denied" | "prompt">;
  requestPermission?: (opts: { mode: "read" | "readwrite" }) => Promise<"granted" | "denied" | "prompt">;
  getDirectoryHandle: (name: string, opts?: { create?: boolean }) => Promise<FsDirHandle>;
  getFileHandle: (name: string, opts?: { create?: boolean }) => Promise<FsFileHandle>;
}

interface BoundHandleRecord {
  userId: number;
  bindingId?: string;
  name: string;
  handle: FsDirHandle;
  boundAt: number;
}

export function supportsDirectoryBinding(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof (window as unknown as { showDirectoryPicker?: unknown }).showDirectoryPicker === "function"
  );
}

export async function getBoundDirectoryName(userId: number | null = getStorageUserId()): Promise<string | null> {
  if (userId == null) return null;
  const rec = await readBoundHandle(userId).catch(() => null);
  return rec?.name ?? null;
}

async function readBoundHandle(userId: number): Promise<BoundHandleRecord | null> {
  const db = await openCacheDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_HANDLES, "readonly");
      const req = tx.objectStore(STORE_HANDLES).get(userId);
      req.onsuccess = () => resolve((req.result as BoundHandleRecord | undefined) ?? null);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function deleteBoundHandle(userId: number): Promise<void> {
  const db = await openCacheDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_HANDLES, "readwrite");
      tx.objectStore(STORE_HANDLES).delete(userId);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function bindLocalDirectory(): Promise<string | null> {
  const userId = getStorageUserId();
  if (userId == null || !supportsDirectoryBinding()) return null;
  const scope = cacheScope(userId, "directory-binding");
  const bindingVersion = bindingVersions.get(userId) ?? 0;
  const picker = (
    window as unknown as { showDirectoryPicker: (opts?: { mode?: "read" | "readwrite" }) => Promise<FsDirHandle> }
  ).showDirectoryPicker;
  try {
    const handle = await picker({ mode: "readwrite" });
    scope.check();
    if ((bindingVersions.get(userId) ?? 0) !== bindingVersion) return null;
    await withStorage(async () => {
      scope.check();
      if ((bindingVersions.get(userId) ?? 0) !== bindingVersion) throw new DOMException("Binding cancelled", "AbortError");
      const ok = await idbPut<BoundHandleRecord>(STORE_HANDLES, {
        userId, name: handle.name, handle, boundAt: Date.now(), bindingId: crypto.randomUUID(),
      });
      scope.check();
      if (!ok) throw new Error(localCacheStorageNotice() || tr("无法保存本机文件夹授权"));
    });
    cancelDirectoryOperations(userId);
    emitChange();
    return handle.name;
  } catch (err) {
    if ((err as DOMException)?.name === "AbortError") return null;
    throw err;
  }
}

export async function unbindLocalDirectory(userId: number | null = getStorageUserId()): Promise<void> {
  if (userId == null) return;
  cancelDirectoryOperations(userId);
  await withStorage(() => deleteBoundHandle(userId));
  emitChange();
}

async function readOrCacheBlob(meta: LocalCacheMeta, userId: number): Promise<Blob | null> {
  meta = { ...meta, spaceId: meta.spaceId !== undefined ? meta.spaceId : getStorageSpaceId() };
  const scope = cacheScope(userId, meta.attachmentId);
  const cacheKey = makeCacheKey(userId, meta.attachmentId);
  const existing = await idbGet<LocalCacheEntry>(STORE_ENTRIES, cacheKey);
  scope.check();
  if (existing && (!meta.sha256 || !existing.sha256 || existing.sha256 === meta.sha256)) {
    const blob = await readBlobFromStorage(existing);
    scope.check();
    if (blob) return blob;
  }
  if (meta.sizeBytes <= MAX_LOCAL_CACHE_FILE_BYTES) {
    await cacheAttachmentToLocal(meta);
    scope.check();
    const fresh = await idbGet<LocalCacheEntry>(STORE_ENTRIES, cacheKey);
    scope.check();
    if (fresh) {
      const blob = await readBlobFromStorage(fresh);
      scope.check();
      return blob;
    }
  }
  return null;
}

// Compare in bounded chunks: large media files must not require two full buffers.
async function identicalFiles(a: Blob, b: Blob, check: () => void): Promise<boolean> {
  if (a.size !== b.size) return false;
  for (let offset = 0; offset < a.size; offset += 1024 * 1024) {
    const [left, right] = await Promise.all([a.slice(offset, offset + 1024 * 1024).arrayBuffer(), b.slice(offset, offset + 1024 * 1024).arrayBuffer()]);
    check();
    const x = new Uint8Array(left), y = new Uint8Array(right);
    if (x.some((byte, i) => byte !== y[i])) return false;
  }
  return true;
}

/** Reuse an unchanged saved copy; otherwise create a new file, never overwrite local edits. */
export async function syncAttachmentToBoundDirectory(
  meta: LocalCacheMeta,
): Promise<{ dirName: string; relativePath: string } | null> {
  const userId = getStorageUserId();
  if (userId == null) return null;
  const scope = cacheScope(userId, meta.attachmentId);
  const bindingVersion = bindingVersions.get(userId) ?? 0;
  const check = () => {
    scope.check();
    if ((bindingVersions.get(userId) ?? 0) !== bindingVersion) throw new DOMException("Binding cancelled", "AbortError");
  };
  // Capture workspace before permission prompts or downloads can change the view.
  const spaceId = meta.spaceId !== undefined ? meta.spaceId : getStorageSpaceId();
  const rec = await readBoundHandle(userId);
  check();
  if (!rec?.handle) return null;
  const dir = rec.handle;
  if (typeof dir.queryPermission === "function") {
    let perm = await dir.queryPermission({ mode: "readwrite" });
    check();
    if (perm !== "granted" && typeof dir.requestPermission === "function") {
      perm = await dir.requestPermission({ mode: "readwrite" });
      check();
    }
    if (perm !== "granted") return null;
  }
  const blob = await readOrCacheBlob({ ...meta, spaceId }, userId);
  check();
  if (!blob) return null;
  const save = async () => {
    check();
    const bindingId = rec.bindingId ?? String(rec.boundAt);
    const identity = JSON.stringify([userId, spaceId, meta.conversationId || meta.attachmentId]);
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(identity));
    check();
    const suffix = Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, "0")).join("").slice(0, 24);
    const folderName = `${safeOsSegment(meta.conversationTitle || "Convault", "Convault").slice(0, 60)}-${suffix}`;
    const subDir = await dir.getDirectoryHandle(folderName, { create: true });
    check();
    const entry = await idbGet<LocalCacheEntry>(STORE_ENTRIES, scope.cacheKey);
    check();
    const prior = entry?.boundCopy;
    if (prior?.bindingId === bindingId && prior.folderName === folderName) {
      try {
        const existing = await subDir.getFileHandle(prior.fileName);
        check();
        const file = await existing.getFile();
        check();
        if (await identicalFiles(file, blob, check)) {
          check();
          return { dirName: rec.name, relativePath: `${folderName}/${prior.fileName}` };
        }
      } catch (err) {
        if ((err as DOMException)?.name !== "NotFoundError") throw err;
      }
    }
    // A unique destination avoids both same-name collisions and cross-tab overwrite races.
    const original = safeOsFileName(meta.originalName);
    const dot = original.lastIndexOf(".");
    const stem = dot > 0 ? original.slice(0, dot) : original;
    const extension = dot > 0 ? original.slice(dot) : "";
    const fileName = `${stem}-${crypto.randomUUID()}${extension}`;
    let writable: FsWritable | undefined;
    // Logout may already be aborting: a second abort() rejects at once, while the file is still locked.
    let aborted: Promise<void> | undefined;
    const abort = () => (writable ? (aborted ??= writable.abort().catch(() => {})) : Promise.resolve());
    const cancel = () => void abort();
    const cancels = directoryCancels.get(userId) ?? new Set<() => void>();
    directoryCancels.set(userId, cancels);
    cancels.add(cancel);
    try {
      const fh = await subDir.getFileHandle(fileName, { create: true });
      check();
      if (!fh.createWritable) throw new Error(tr("无法保存本机文件夹授权"));
      writable = await fh.createWritable();
      check();
      await writable.write(blob);
      check();
      await writable.close();
      check();
      await withStorage(async () => {
        check();
        const latest = await idbGet<LocalCacheEntry>(STORE_ENTRIES, scope.cacheKey);
        check();
        if (latest) await idbPut(STORE_ENTRIES, { ...latest, boundCopy: { bindingId, folderName, fileName } });
        check();
      });
      return { dirName: rec.name, relativePath: `${folderName}/${fileName}` };
    } catch (err) {
      await abort();
      // Only our newly generated file is removed; existing user files are untouched.
      await removeNewFile(subDir, fileName);
      // Browser aborts may reject write() with InvalidStateError rather than AbortError.
      check();
      throw err;
    } finally {
      cancels.delete(cancel);
      if (!cancels.size) directoryCancels.delete(userId);
    }
  };
  const pending = directoryTail.then(save);
  directoryTail = pending.catch(() => {});
  return pending;
}

let cachedShareSupport: boolean | null = null;
export function canSystemShareFiles(): boolean {
  if (cachedShareSupport !== null) return cachedShareSupport;
  try {
    if (typeof navigator === "undefined" || typeof navigator.share !== "function" || typeof navigator.canShare !== "function") {
      cachedShareSupport = false;
      return false;
    }
    const probe = new File(["x"], "probe.txt", { type: "text/plain" });
    cachedShareSupport = navigator.canShare({ files: [probe] });
    return cachedShareSupport;
  } catch {
    cachedShareSupport = false;
    return false;
  }
}

/** On Safari / macOS / iPadOS / iOS: open cached file directly in local apps via the OS native Share / Open-With sheet. */
export async function openAttachmentViaSystemShare(meta: LocalCacheMeta): Promise<boolean> {
  const userId = getStorageUserId();
  if (userId == null || !canSystemShareFiles()) return false;
  const blob = await readOrCacheBlob(meta, userId);
  if (!blob) return false;
  const file = new File([blob], safeOsFileName(meta.originalName), {
    type: meta.mime || blob.type || "application/octet-stream",
  });
  if (!navigator.canShare({ files: [file] })) return false;
  try {
    await navigator.share({ files: [file], title: meta.originalName });
    return true;
  } catch (err) {
    if ((err as DOMException)?.name === "AbortError") return false;
    throw err;
  }
}

/** Remove one attachment, invalidating pending downloads and cache reads first. */
export async function removeAttachmentFromLocal(attachmentId: string, userId: number | null = getStorageUserId()): Promise<void> {
  if (userId == null) return;
  await deleteLocalCacheEntries([makeCacheKey(userId, attachmentId)]);
}

// --- Ledger query & batch cleanup functions for LocalCacheManager ---

export async function listLocalCacheEntries(userId: number | null = getStorageUserId()): Promise<LocalCacheEntry[]> {
  if (userId == null) return [];
  const items = await idbGetAllForUser<LocalCacheEntry>(STORE_ENTRIES, userId);
  return items.sort((a, b) => b.cachedAt - a.cachedAt);
}

export async function getLocalCacheSummary(userId: number | null = getStorageUserId()): Promise<LocalCacheSummary> {
  const entries = await listLocalCacheEntries(userId);
  const byCategory: Record<LocalCacheCategory, { bytes: number; count: number }> = {
    audio: { bytes: 0, count: 0 },
    video: { bytes: 0, count: 0 },
    image: { bytes: 0, count: 0 },
    document: { bytes: 0, count: 0 },
  };
  let totalBytes = 0;
  for (const e of entries) {
    totalBytes += e.sizeBytes;
    const bucket = byCategory[e.category] ?? byCategory.document;
    bucket.bytes += e.sizeBytes;
    bucket.count += 1;
  }
  let browserQuotaBytes: number | null = null;
  let browserUsageBytes: number | null = null;
  try {
    if (typeof navigator !== "undefined" && navigator.storage && typeof navigator.storage.estimate === "function") {
      const est = await navigator.storage.estimate();
      if (typeof est.quota === "number") browserQuotaBytes = est.quota;
      if (typeof est.usage === "number") browserUsageBytes = est.usage;
    }
  } catch {
    /* ignore */
  }
  return {
    totalBytes,
    totalCount: entries.length,
    byCategory,
    browserQuotaBytes,
    browserUsageBytes,
  };
}

export async function deleteLocalCacheEntries(cacheKeys: string[]): Promise<number> {
  for (const key of cacheKeys) cancelKey(key);
  emitChange();
  return withStorage(async () => {
    let removed = 0;
    for (const key of cacheKeys) {
      const entry = await idbGet<LocalCacheEntry>(STORE_ENTRIES, key);
      if (entry) {
        await removeEntryStorage(entry);
        removed += 1;
      } else {
        await idbDelete(STORE_BLOBS, key);
        await idbDelete(STORE_ENTRIES, key);
      }
    }
    if (cacheKeys.length > 0) emitChange();
    return removed;
  });
}

export async function deleteLocalCacheByCategory(
  category: LocalCacheCategory,
  userId: number | null = getStorageUserId(),
): Promise<number> {
  const entries = await listLocalCacheEntries(userId);
  const keys = entries.filter((e) => e.category === category).map((e) => e.cacheKey);
  return deleteLocalCacheEntries(keys);
}

export async function deleteLocalCacheByConversation(
  conversationId: string,
  userId: number | null = getStorageUserId(),
): Promise<number> {
  const entries = await listLocalCacheEntries(userId);
  const keys = entries.filter((e) => e.conversationId === conversationId).map((e) => e.cacheKey);
  return deleteLocalCacheEntries(keys);
}

export async function deleteStaleLocalCache(
  olderThanDays: number,
  userId: number | null = getStorageUserId(),
): Promise<number> {
  const cutoff = Date.now() - olderThanDays * 86_400_000;
  const entries = await listLocalCacheEntries(userId);
  const keys = entries.filter((e) => e.lastAccessedAt < cutoff).map((e) => e.cacheKey);
  return deleteLocalCacheEntries(keys);
}

export async function clearAllLocalCache(userId: number | null = getStorageUserId()): Promise<number> {
  if (userId == null) return 0;
  cancelUser(userId);
  emitChange();
  return withStorage(async () => {
    const entries = await listLocalCacheEntries(userId);
    for (const e of entries) {
      await idbDelete(STORE_BLOBS, e.cacheKey);
      await idbDelete(STORE_ENTRIES, e.cacheKey);
      errorMap.delete(e.cacheKey);
      touchThrottle.delete(e.cacheKey);
    }
    try {
      if (typeof navigator !== "undefined" && navigator.storage && typeof navigator.storage.getDirectory === "function") {
        const root = await navigator.storage.getDirectory();
        const cacheRoot = await root.getDirectoryHandle("convault_cache", { create: false });
        await cacheRoot.removeEntry(`u_${userId}`, { recursive: true });
      }
    } catch {
      /* ignore NotFoundError */
    }
    emitChange();
    return entries.length;
  });
}

// --- React Hook for MessageItem, FileViewer, and FileDrawer ---

export interface LocalAttachmentState {
  status: "uncached" | "downloading" | "cached" | "error";
  progress: number | null;
  localBlobUrl: string | null;
  error: string | null;
  officeApp: LocalOfficeApp | null;
  cacheToLocal: () => Promise<string | null>;
  saveToDisk: () => Promise<{ boundPath?: string } | void>;
  openInOffice: () => Promise<void>;
  removeFromLocal: () => Promise<void>;
  autoCacheOnOpenOrPlay: () => void;
}

export function useLocalAttachment(meta: LocalCacheMeta | null): LocalAttachmentState {
  const [tick, setTick] = useState(changeVersion);
  const [resolved, setResolved] = useState<{ url: string | null; key: string; sha: string; session: number } | null>(null);

  useEffect(() => {
    return subscribeLocalCache(() => setTick(changeVersion));
  }, []);

  const stableMeta = useMemo(() => {
    if (!meta) return null;
    return {
      attachmentId: meta.attachmentId,
      spaceId: meta.spaceId,
      sha256: meta.sha256,
      originalName: meta.originalName,
      mime: meta.mime ?? null,
      preview: meta.preview ?? null,
      sizeBytes: meta.sizeBytes,
      conversationId: meta.conversationId ?? null,
      conversationTitle: meta.conversationTitle ?? null,
      messageSeq: meta.messageSeq ?? null,
    };
  }, [
    meta?.attachmentId,
    meta?.spaceId,
    meta?.sha256,
    meta?.originalName,
    meta?.mime,
    meta?.preview,
    meta?.sizeBytes,
    meta?.conversationId,
    meta?.conversationTitle,
    meta?.messageSeq,
  ]);

  const userId = getStorageUserId();
  const cacheKey = stableMeta && userId != null ? makeCacheKey(userId, stableMeta.attachmentId) : null;
  const resolvedUrl = resolved?.key === cacheKey && resolved?.sha === stableMeta?.sha256 && resolved?.session === sessionVersion
    ? resolved.url : null;
  const downloading = cacheKey != null && inFlight.has(cacheKey);
  const progress = cacheKey != null ? (progressMap.get(cacheKey) ?? null) : null;
  const err = cacheKey != null ? (errorMap.get(cacheKey) ?? null) : null;

  useEffect(() => {
    let active = true;
    if (!stableMeta || userId == null) {
      setResolved(null);
      return;
    }
    const session = sessionVersion;
    resolveCachedBlobUrl(stableMeta)
      .then((u) => {
        if (active && cacheKey) setResolved({ url: u, key: cacheKey, sha: stableMeta.sha256, session });
      })
      .catch(() => {
        if (active) setResolved(null);
      });
    return () => {
      active = false;
    };
  }, [stableMeta, userId, cacheKey, tick]);

  const cacheToLocal = useCallback(async () => {
    if (!stableMeta || !cacheKey || userId == null) return null;
    const scope = cacheScope(userId, stableMeta.attachmentId);
    const session = sessionVersion;
    try {
      if (!scope.valid()) return null;
      const u = await cacheAttachmentToLocal(stableMeta);
      if (!scope.valid()) return null;
      setResolved({ url: u, key: cacheKey, sha: stableMeta.sha256, session });
      return u;
    } catch {
      return null;
    }
  }, [stableMeta, cacheKey, userId]);

  const saveToDisk = useCallback(async () => {
    if (!stableMeta) return;
    return saveAttachmentToDisk(stableMeta);
  }, [stableMeta]);

  const officeApp = useMemo(
    () => (stableMeta ? officeAppForFile(stableMeta.originalName, stableMeta.mime) : null),
    [stableMeta],
  );

  const openInOffice = useCallback(async () => {
    if (!stableMeta) return;
    await openInLocalOfficeApp(stableMeta.attachmentId, stableMeta.originalName, stableMeta.mime, stableMeta.spaceId);
  }, [stableMeta]);

  const removeFromLocal = useCallback(async () => {
    if (!stableMeta) return;
    await removeAttachmentFromLocal(stableMeta.attachmentId);
    setResolved(null);
  }, [stableMeta]);

  const autoCacheOnOpenOrPlay = useCallback(() => {
    if (!stableMeta || userId == null || resolvedUrl || downloading) return;
    const prefs = getLocalCachePrefs(userId);
    const cat = classifyLocalCategory(stableMeta.mime, stableMeta.preview);
    const maxBytes = prefs.autoCacheMediaMaxMb * 1024 * 1024;
    const shouldAutoCache =
      (cat === "audio" && prefs.autoCacheAudio && stableMeta.sizeBytes <= Math.max(maxBytes, 25 * 1024 * 1024)) ||
      ((cat === "image" || cat === "video") && maxBytes > 0 && stableMeta.sizeBytes <= maxBytes);
    if (shouldAutoCache) {
      void cacheAttachmentToLocal(stableMeta).catch(() => {});
    }
  }, [stableMeta, userId, resolvedUrl, downloading]);

  const status: LocalAttachmentState["status"] = downloading
    ? "downloading"
    : resolvedUrl
      ? "cached"
      : err
        ? "error"
        : "uncached";

  return {
    status,
    progress,
    localBlobUrl: resolvedUrl,
    error: err,
    officeApp,
    cacheToLocal,
    saveToDisk,
    openInOffice,
    removeFromLocal,
    autoCacheOnOpenOrPlay,
  };
}

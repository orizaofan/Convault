import { useCallback, useEffect, useMemo, useState } from "react";
import { spaceHash } from "../api";
import { formatBytes, formatDateTime } from "../format";
import { tr } from "../i18n";
import {
  bindLocalDirectory,
  canSystemShareFiles,
  clearAllLocalCache,
  deleteLocalCacheByConversation,
  deleteLocalCacheEntries,
  deleteStaleLocalCache,
  getBoundDirectoryName,
  getLocalCachePrefs,
  getLocalCacheSummary,
  listLocalCacheEntries,
  localCacheStorageNotice,
  LocalCacheCategory,
  LocalCacheEntry,
  LocalCachePrefs,
  LocalCacheSummary,
  localOfficeOpenLabel,
  officeAppForFile,
  openAttachmentViaSystemShare,
  openInLocalOfficeApp,
  saveAttachmentToDisk,
  setLocalCachePrefs,
  subscribeLocalCache,
  supportsDirectoryBinding,
  unbindLocalDirectory,
} from "../localFileCache";
import { confirmDialog, notify } from "./Dialog";
import FileBadge from "./FileBadge";
import Icon from "./Icon";
import "./LocalCacheManager.css";

const STALE_DAYS = 30;

export default function LocalCacheManager() {
  const [entries, setEntries] = useState<LocalCacheEntry[]>([]);
  const [summary, setSummary] = useState<LocalCacheSummary | null>(null);
  const [prefs, setPrefsState] = useState<LocalCachePrefs>(() => getLocalCachePrefs());
  const [catFilter, setCatFilter] = useState<LocalCacheCategory | "all">("all");
  const [convFilter, setConvFilter] = useState<string>("");
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [boundDir, setBoundDir] = useState<string | null>(null);

  const reload = useCallback(async () => {
    setPrefsState(getLocalCachePrefs());
    const [list, sum, dirName] = await Promise.all([
      listLocalCacheEntries(),
      getLocalCacheSummary(),
      getBoundDirectoryName(),
    ]);
    setEntries(list);
    setSummary(sum);
    setBoundDir(dirName);
  }, []);

  useEffect(() => {
    void reload();
    return subscribeLocalCache(() => {
      void reload();
    });
  }, [reload]);

  const staleCount = useMemo(() => {
    const cutoff = Date.now() - STALE_DAYS * 86_400_000;
    return entries.filter((e) => e.lastAccessedAt < cutoff).length;
  }, [entries]);

  const conversations = useMemo(() => {
    const map = new Map<string, { id: string; title: string; count: number; bytes: number }>();
    for (const e of entries) {
      if (!e.conversationId) continue;
      const cur = map.get(e.conversationId);
      if (cur) {
        cur.count += 1;
        cur.bytes += e.sizeBytes;
        if (!cur.title && e.conversationTitle) cur.title = e.conversationTitle;
      } else {
        map.set(e.conversationId, {
          id: e.conversationId,
          title: e.conversationTitle || e.conversationId.slice(0, 12),
          count: 1,
          bytes: e.sizeBytes,
        });
      }
    }
    return [...map.values()].sort((a, b) => b.bytes - a.bytes);
  }, [entries]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return entries.filter((e) => {
      if (catFilter !== "all" && e.category !== catFilter) return false;
      if (convFilter && e.conversationId !== convFilter) return false;
      if (q && !e.originalName.toLowerCase().includes(q) && !(e.conversationTitle ?? "").toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });
  }, [entries, catFilter, convFilter, query]);

  function updatePref(patch: Partial<LocalCachePrefs>) {
    const next = setLocalCachePrefs(patch);
    setPrefsState(next);
  }

  async function onClearStale() {
    if (staleCount === 0 || busy) return;
    setBusy(true);
    try {
      const n = await deleteStaleLocalCache(STALE_DAYS);
      notify(tr("已清理 {n} 个超过 30 天未访问的本地缓存文件", { n }), "info");
    } finally {
      setBusy(false);
    }
  }

  async function onClearConversation() {
    if (!convFilter || busy) return;
    const convInfo = conversations.find((c) => c.id === convFilter);
    const ok = await confirmDialog({
      title: tr("清理该会话的本地缓存？"),
      confirmLabel: tr("确认清理"),
      danger: true,
      body: (
        <p>
          {tr("将从当前设备移除会话「{title}」已缓存的本地副本，服务器上的原文件不会受影响。", {
            title: convInfo?.title ?? convFilter,
          })}
        </p>
      ),
    });
    if (!ok) return;
    setBusy(true);
    try {
      const n = await deleteLocalCacheByConversation(convFilter);
      setConvFilter("");
      notify(tr("已清理 {n} 个本地缓存文件", { n }), "info");
    } finally {
      setBusy(false);
    }
  }

  async function onClearAll() {
    if (!summary || summary.totalCount === 0 || busy) return;
    const ok = await confirmDialog({
      title: tr("清空全部本地缓存？"),
      confirmLabel: tr("清空本地缓存"),
      danger: true,
      body: (
        <p>
          {tr("将释放本机 {size}（共 {n} 个文件）的离线缓存空间。服务器上的所有原始附件与聊天记录均完好保留。", {
            size: formatBytes(summary.totalBytes),
            n: summary.totalCount,
          })}
        </p>
      ),
    });
    if (!ok) return;
    setBusy(true);
    try {
      const n = await clearAllLocalCache();
      notify(tr("已清空 {n} 个本地缓存文件", { n }), "info");
    } finally {
      setBusy(false);
    }
  }

  async function onRemoveEntry(entry: LocalCacheEntry) {
    await deleteLocalCacheEntries([entry.cacheKey]);
  }

  async function onSaveEntry(entry: LocalCacheEntry) {
    const res = await saveAttachmentToDisk({
      attachmentId: entry.attachmentId,
      spaceId: entry.spaceId,
      sha256: entry.sha256,
      originalName: entry.originalName,
      mime: entry.mime,
      sizeBytes: entry.sizeBytes,
      conversationId: entry.conversationId,
      conversationTitle: entry.conversationTitle,
      messageSeq: entry.messageSeq,
    });
    if (res && res.boundPath) {
      notify(tr("已写入本机文件夹：{path}", { path: res.boundPath }), "info");
    }
  }

  async function onBindDirectory() {
    try {
      const name = await bindLocalDirectory();
      if (name) {
        setBoundDir(name);
        notify(tr("已绑定本机文件夹「{name}」", { name }), "info");
      }
    } catch (e) {
      notify(tr("绑定本机文件夹失败：{message}", { message: (e as Error).message }));
    }
  }

  async function onUnbindDirectory() {
    await unbindLocalDirectory();
    setBoundDir(null);
  }

  const totalBytes = summary?.totalBytes ?? 0;
  const totalCount = summary?.totalCount ?? 0;
  const catMeta: { key: LocalCacheCategory; label: string }[] = [
    { key: "audio", label: tr("语音") },
    { key: "video", label: tr("视频") },
    { key: "image", label: tr("图片") },
    { key: "document", label: tr("文档与其他") },
  ];

  return (
    <section aria-labelledby="local-cache-heading">
      <div className="settings-group-title" id="local-cache-heading">
        {tr("本地缓存与离线文件")}
      </div>
      {localCacheStorageNotice() && <p role="status" className="muted small">{localCacheStorageNotice()}</p>}
      <div className="local-cache-card">
        <div className="local-cache-top">
          <div className="local-cache-total">
            <span className="local-cache-total-bytes">{formatBytes(totalBytes)}</span>
            <span className="muted small">{tr("共 {n} 个本地文件", { n: totalCount })}</span>
          </div>
          {summary?.browserQuotaBytes != null && summary.browserQuotaBytes > 0 && (
            <span className="muted small">
              {tr("浏览器可用空间约 {quota}", {
                quota: formatBytes(Math.max(0, summary.browserQuotaBytes - (summary.browserUsageBytes ?? 0))),
              })}
            </span>
          )}
        </div>

        <div className="local-cache-bar" aria-hidden="true">
          {totalBytes > 0 &&
            catMeta.map(({ key }) => {
              const b = summary?.byCategory[key]?.bytes ?? 0;
              if (b <= 0) return null;
              const pct = Math.max(1.5, (b / totalBytes) * 100);
              return <span key={key} className={`local-cache-seg cat-${key}`} style={{ width: `${pct}%` }} />;
            })}
        </div>

        <div className="local-cache-legend">
          {catMeta.map(({ key, label }) => {
            const bucket = summary?.byCategory[key] ?? { bytes: 0, count: 0 };
            return (
              <span key={key} className="local-cache-legend-item">
                <span className={`local-cache-dot cat-${key}`} aria-hidden="true" />
                <span>
                  {label} {formatBytes(bucket.bytes)} ({bucket.count})
                </span>
              </span>
            );
          })}
        </div>

        <div className="local-cache-actions">
          <span className="muted small">
            {tr("缓存后的语音、视频、图片和文档直接从本机读取，避免重复网络加载卡顿；清理本地缓存不会删除服务器原文件。")}
          </span>
          <div className="local-cache-actions-btns">
            {staleCount > 0 && (
              <button type="button" className="btn small" disabled={busy} onClick={() => void onClearStale()}>
                {tr("清理 30 天未访问（{n}）", { n: staleCount })}
              </button>
            )}
            <button
              type="button"
              className="btn small danger"
              disabled={busy || totalCount === 0}
              onClick={() => void onClearAll()}
            >
              {tr("清空本地缓存")}
            </button>
          </div>
        </div>
      </div>

      <div className="settings-group" style={{ marginTop: 12 }}>
        <div className="settings-row local-cache-select-row">
          <div className="settings-row-text">
            <span className="settings-row-title">{tr("播放语音时自动缓存到本地")}</span>
            <span className="settings-row-sub">{tr("首次播放后存入本机，再次收听与拖动进度零延迟")}</span>
          </div>
          <div className="row">
            <span className="small muted">{prefs.autoCacheAudio ? tr("已开启") : tr("已关闭")}</span>
            <button
              type="button"
              className={`switch-btn${prefs.autoCacheAudio ? " on" : ""}`}
              role="switch"
              aria-checked={prefs.autoCacheAudio}
              aria-label={tr("播放语音时自动缓存到本地")}
              onClick={() => updatePref({ autoCacheAudio: !prefs.autoCacheAudio })}
            >
              <span className="switch-thumb" />
            </button>
          </div>
        </div>

        <div className="settings-row local-cache-select-row">
          <div className="settings-row-text">
            <span className="settings-row-title">{tr("预览图片与视频自动缓存阈值")}</span>
            <span className="settings-row-sub">{tr("超出阈值的大视频或大文件可随时手动点击「缓存到本地」")}</span>
          </div>
          <select
            aria-label={tr("预览图片与视频自动缓存阈值")}
            value={prefs.autoCacheMediaMaxMb}
            onChange={(e) => updatePref({ autoCacheMediaMaxMb: Number(e.target.value) })}
          >
            <option value={0}>{tr("仅手动缓存")}</option>
            <option value={5}>{tr("≤ 5 MB")}</option>
            <option value={10}>{tr("≤ 10 MB（推荐）")}</option>
            <option value={25}>{tr("≤ 25 MB")}</option>
            <option value={50}>{tr("≤ 50 MB")}</option>
          </select>
        </div>

        <div className="settings-row local-cache-select-row">
          <div className="settings-row-text">
            <span className="settings-row-title">{tr("退出登录时自动清理本机缓存")}</span>
            <span className="settings-row-sub">{tr("在公用电脑或临时设备上登录时建议开启")}</span>
          </div>
          <div className="row">
            <span className="small muted">{prefs.clearOnLogout ? tr("已开启") : tr("已关闭")}</span>
            <button
              type="button"
              className={`switch-btn${prefs.clearOnLogout ? " on" : ""}`}
              role="switch"
              aria-checked={prefs.clearOnLogout}
              aria-label={tr("退出登录时自动清理本机缓存")}
              onClick={() => updatePref({ clearOnLogout: !prefs.clearOnLogout })}
            >
              <span className="switch-thumb" />
            </button>
          </div>
        </div>
        {supportsDirectoryBinding() && (
          <div className="settings-row local-cache-select-row">
            <div className="settings-row-text">
              <span className="settings-row-title">{tr("绑定本机常用文件夹")}</span>
              <span className="settings-row-sub">
                {boundDir
                  ? tr("当前已绑定「{name}」：点击「另存」会按会话目录直接写入原文件名，避免重复下载副本，方便本地程序直接打开", { name: boundDir })
                  : tr("绑定后点击「另存」将直接写入该文件夹（零重复副本），方便用本地应用直接双击打开")}
              </span>
            </div>
            <div className="row">
              <button type="button" className="btn small" onClick={() => void onBindDirectory()}>
                {boundDir ? tr("更换文件夹") : tr("选择文件夹")}
              </button>
              {boundDir && (
                <button type="button" className="btn small ghost" onClick={() => void onUnbindDirectory()}>
                  {tr("解除绑定")}
                </button>
              )}
            </div>
          </div>
        )}
      </div>

      <div className="local-cache-ledger">
        <div className="local-cache-filters">
          <div className="chips" role="group" aria-label={tr("按缓存类型筛选")}>
            {(
              [
                ["all", tr("全部")],
                ["audio", tr("语音")],
                ["video", tr("视频")],
                ["image", tr("图片")],
                ["document", tr("文档")],
              ] as [LocalCacheCategory | "all", string][]
            ).map(([k, label]) => (
              <button
                key={k}
                type="button"
                className={`chip${catFilter === k ? " active" : ""}`}
                aria-pressed={catFilter === k}
                onClick={() => setCatFilter(k)}
              >
                {label}
              </button>
            ))}
          </div>
          {conversations.length > 0 && (
            <select
              aria-label={tr("按所属会话筛选")}
              value={convFilter}
              onChange={(e) => setConvFilter(e.target.value)}
            >
              <option value="">{tr("全部会话")}</option>
              {conversations.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.title} ({c.count} · {formatBytes(c.bytes)})
                </option>
              ))}
            </select>
          )}
          {convFilter && (
            <button type="button" className="btn small danger" disabled={busy} onClick={() => void onClearConversation()}>
              {tr("清理此会话缓存")}
            </button>
          )}
          {entries.length > 0 && (
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={tr("搜索已缓存文件名…")}
              aria-label={tr("搜索已缓存文件名")}
            />
          )}
        </div>

        {filtered.length === 0 ? (
          <div className="local-cache-empty">
            {entries.length === 0
              ? tr("本机暂未缓存任何文件。播放语音、预览媒体或在文件卡片点击「缓存到本地」后将在此追踪。")
              : tr("没有符合当前筛选条件的本地缓存文件。")}
          </div>
        ) : (
          <ul className="local-cache-list" aria-label={tr("本机已追踪缓存文件列表")}>
            {filtered.map((item) => {
              const jumpHref = item.conversationId
                ? spaceHash(
                    item.messageSeq != null
                      ? `#/c/${item.conversationId}/m/${item.messageSeq}/a/${item.attachmentId}`
                      : `#/c/${item.conversationId}`,
                    item.spaceId,
                  )
                : null;
              const officeApp = officeAppForFile(item.originalName, item.mime);
              return (
                <li key={item.cacheKey} className="local-cache-row">
                  <FileBadge name={item.originalName} mime={item.mime} className="small-badge" />
                  <div className="local-cache-row-info">
                    <div className="local-cache-row-title">
                      <span className="local-cache-row-name" title={item.originalName}>
                        {item.originalName}
                      </span>
                    </div>
                    <div className="local-cache-row-meta">
                      <span>{formatBytes(item.sizeBytes)}</span>
                      <span>·</span>
                      <span>{tr("缓存于 {t}", { t: formatDateTime(new Date(item.cachedAt).toISOString()) })}</span>
                      {jumpHref && (
                        <>
                          <span>·</span>
                          <a className="local-cache-source-link" href={jumpHref}>
                            {item.conversationTitle || tr("打开所属会话")}
                            {item.messageSeq != null ? ` #${item.messageSeq}` : ""}
                          </a>
                        </>
                      )}
                    </div>
                  </div>
                  <div className="local-cache-row-btns">
                    {officeApp ? (
                      <button
                        type="button"
                        className="btn small ghost"
                        onClick={() =>
                          void openInLocalOfficeApp(item.attachmentId, item.originalName, item.mime, item.spaceId).catch((err) =>
                            notify(tr("无法唤起本地应用：{message}", { message: (err as Error).message })),
                          )
                        }
                      >
                        {localOfficeOpenLabel(officeApp.appName)}
                      </button>
                    ) : canSystemShareFiles() ? (
                      <button
                        type="button"
                        className="btn small ghost"
                        onClick={() =>
                          void openAttachmentViaSystemShare({
                            attachmentId: item.attachmentId,
                            spaceId: item.spaceId,
                            sha256: item.sha256,
                            originalName: item.originalName,
                            mime: item.mime,
                            sizeBytes: item.sizeBytes,
                            conversationId: item.conversationId,
                            conversationTitle: item.conversationTitle,
                            messageSeq: item.messageSeq,
                          }).catch((err) =>
                            notify(tr("无法唤起本地应用：{message}", { message: (err as Error).message })),
                          )
                        }
                      >
                        {tr("用系统应用打开")}
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="btn small ghost"
                      onClick={() => void onSaveEntry(item)}
                      title={tr("直接从本地缓存导出到系统磁盘（无需重新下载）")}
                    >
                      <Icon name="download" size={14} /> {tr("另存")}
                    </button>
                    <button
                      type="button"
                      className="icon-btn quiet-danger"
                      onClick={() => void onRemoveEntry(item)}
                      aria-label={tr("移除本地缓存 {name}", { name: item.originalName })}
                      title={tr("从本机移除此缓存")}
                    >
                      <Icon name="trash" size={15} />
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </section>
  );
}

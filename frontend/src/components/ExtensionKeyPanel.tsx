import { FormEvent, useEffect, useState } from "react";
import { AgentExtensionKeyItem, api, DurationUnit } from "../api";
import { formatDateTime } from "../format";
import { tr } from "../i18n";
import { periods, useShareRefresh } from "./SharingControls";
import { confirmDialog, notify } from "./Dialog";

export type InitialLeasePreset = "default_7d" | "1d" | "1w" | "1m" | "key_only" | "unlimited";

export function parseInitialLeasePreset(
  preset: InitialLeasePreset,
  isExternalGroup: boolean,
): { duration_unit?: DurationUnit; duration_value?: number; require_key_activation?: boolean; unlimited?: boolean } {
  if (preset === "unlimited" && isExternalGroup) return { unlimited: true };
  if (preset === "key_only") return { require_key_activation: true };
  if (preset === "1d") return { duration_unit: "day", duration_value: 1 };
  if (preset === "1w") return { duration_unit: "week", duration_value: 1 };
  if (preset === "1m") return { duration_unit: "month", duration_value: 1 };
  if (preset === "default_7d") {
    return isExternalGroup ? { duration_unit: "week", duration_value: 1 } : {};
  }
  return {};
}

export function formatExtensionDuration(unit: DurationUnit | string, value: number): string {
  if (unit === "day") return tr("{n} 天", { n: value });
  if (unit === "month") return tr("{n} 个月", { n: value });
  return tr("{n} 周", { n: value });
}

function keyStateLabel(k: AgentExtensionKeyItem): string {
  if (k.reclaimed_at) return tr("已撤销并扣回");
  if (k.state === "revoked") return tr("已停止兑换");
  if (k.state === "used") return tr("已用完");
  if (k.state === "expired") return tr("已过期");
  return tr("有效");
}

export default function ExtensionKeyPanel({
  agentId, agentName, fixedSpaceId, spaces = [], refreshVersion, onChanged,
}: {
  agentId: string;
  agentName: string;
  fixedSpaceId?: number;
  refreshVersion?: number;
  spaces?: { id: number; name: string }[];
  onChanged: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<AgentExtensionKeyItem[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [days, setDays] = useState<number | null>(7);
  const [custom, setCustom] = useState("");
  const [uses, setUses] = useState(1);
  const [scope, setScope] = useState(String(fixedSpaceId ?? spaces[0]?.id ?? ""));
  const [note, setNote] = useState("");
  const [latest, setLatest] = useState<{ id: string; secret: string } | null>(null);
  const [version, refresh] = useState(0);
  const tick = useShareRefresh(open);
  const base = `/api/agents/${agentId}/extension-keys`;
  const [pages, setPages] = useState<string[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const params = new URLSearchParams();
  if (fixedSpaceId) params.set("space_id", String(fixedSpaceId));
  if (pages.length) params.set("cursor", pages[pages.length - 1]);
  const listUrl = base + (params.toString() ? "?" + params : "");

  function goToPage(trail: string[]) {
    setItems(null);
    setNext(null);
    setPages(trail);
    setError("");
  }
  const count = days ?? Number(custom);
  const valid = (days !== null || /^[0-9]{1,3}$/.test(custom)) && Number.isInteger(count) && count >= 1 && count <= 365;
  const target = fixedSpaceId ? tr("仅限当前协作组") : spaces.find(s => String(s.id) === scope)?.name;
  const canMint = Boolean(fixedSpaceId || spaces.length);
  const scopeName = scope ? target : tr("通用（含独立工作区）");

  useEffect(() => {
    if (!open || busy) return;
    let live = true;
    api<{ items: AgentExtensionKeyItem[]; next_cursor?: string | null }>("GET", listUrl).then(r => {
      if (!live) return;
      setItems(r.items);
      setNext(r.next_cursor ?? null);
      setLatest(prev => prev && r.items.some(k => k.id === prev.id && k.state !== "open") ? null : prev);
    }).catch(e => { if (live) setError(e.message); });
    return () => { live = false; };
  }, [open, busy, listUrl, version, tick, refreshVersion]);

  async function mint(e: FormEvent) {
    e.preventDefault();
    if (busy || !valid || !canMint || !scopeName) return;
    setBusy(true);
    setError("");
    try {
      const request = api<{ key: AgentExtensionKeyItem; secret: string }>("POST", base, {
        duration_unit: "day", duration_value: count, max_uses: uses, space_id: scope ? Number(scope) : null, note: note.trim(),
      });
      // WebKit needs the clipboard operation to start inside the user gesture.
      const copied = copyKey(request.then(r => r.secret));
      const r = await request;
      setLatest({ id: r.key.id, secret: r.secret });
      if (pages.length) goToPage([]);
      else setItems(prev => [r.key, ...(prev ?? [])]);
      setNote("");
      if (await copied) notify(tr("已复制续期 Key"), "info");
      else notify(tr("已生成，请手动复制 Key"), "info");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function revoke(k: AgentExtensionKeyItem, reclaim: boolean) {
    if (busy) return;
    const active = k.redemptions.filter(r => !r.revoked);
    const title = reclaim ? tr("撤销并扣回时长") : tr("停止后续兑换");
    const confirmed = await confirmDialog({
      title, confirmLabel: title, danger: true,
      body: <>
        <strong>{agentName} · {k.key_prefix}…</strong>
        <p>{reclaim ? tr("以下兑换时长将被扣回。到期的空间将立即停止访问，执行中的任务需重新领取。")
          : tr("未使用的次数将作废，已兑换的时长不变。")}</p>
        {reclaim && <p>{tr("将扣回 {n} 笔兑换，涉及 {count} 个工作区或协作组。", {
          n: active.length, count: new Set(active.map(r => r.space_id)).size,
        })}</p>}
        {reclaim && <ul>{active.map(r => <li key={r.id}>{r.space_name} · −{formatExtensionDuration(k.duration_unit, k.duration_value)}</li>)}</ul>}
      </>,
    });
    if (!confirmed) return;
    setBusy(true);
    setError("");
    try {
      const r = await api<{ key: AgentExtensionKeyItem | null }>("POST", `${base}/${k.id}/revoke`, {
        reclaim_duration: reclaim, expected_use_count: k.use_count,
      });
      setLatest(prev => prev?.id === k.id ? null : prev);
      setItems(prev => prev?.flatMap(row => row.id === k.id ? r.key ? [r.key] : [] : [row]) ?? null);
      notify(reclaim ? tr("已撤销续期 Key 并扣回对应时长") : tr("已停止后续兑换，已兑换的时长不变"), "info");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
      onChanged();
    }
  }

  return <div className="key-panel">
    <button className="btn small" type="button" aria-expanded={open} onClick={() => {
      setOpen(!open);
      setError("");
    }}>{canMint ? tr("发放与管理 Key") : tr("查看 Key 记录")}</button>
    {open && <div className="share-inset">
      {canMint && <form onSubmit={mint}>
        <fieldset className="share-options" disabled={busy}>
          <legend>{tr("每次兑换延长")}</legend>
          <div className="share-actions">
            {periods.map(n => <button type="button" className="btn small" key={n} aria-pressed={days === n}
              onClick={() => setDays(n)}>{tr("{n} 天", { n })}</button>)}
            <button type="button" className="btn small" aria-pressed={days === null} onClick={() => setDays(null)}>{tr("自定义")}</button>
          </div>
          {days === null && <label className="field"><span>{tr("天数（1–365）")}</span>
            <input value={custom} type="text" inputMode="numeric" pattern="[0-9]{1,3}" maxLength={3} required
              onChange={e => setCustom(e.target.value)} aria-invalid={!!custom && !valid} />
          </label>}
          <label className="field"><span>{tr("适用范围")}</span>
            <select value={scope} onChange={e => setScope(e.target.value)}>
              {fixedSpaceId ? <option value={fixedSpaceId}>{tr("仅限当前协作组")}</option>
                : spaces.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
              <option value="">{tr("通用（含独立工作区）")}</option>
            </select>
          </label>
          {scope && <p className="small muted">{tr("给外部成员续期，请选择「通用（含独立工作区）」。仅限协作组的 Key 无法在独立工作区兑换。")}</p>}
          <details className="share-more">
            <summary>{tr("高级选项")}</summary>
            <div className="org-row">
              <label className="field"><span>{tr("可兑换次数")}</span>
                <select value={uses} onChange={e => setUses(Number(e.target.value))}>
                  {[1,3,5,10,25].map(n => <option key={n} value={n}>{tr("{n} 次", { n })}</option>)}
                </select>
              </label>
              <label className="field"><span>{tr("备注（可选）")}</span>
                <input value={note} maxLength={200} onChange={e => setNote(e.target.value)} />
              </label>
            </div>
          </details>
          <div className="share-actions">
            <span className="muted small">{scopeName} · {tr("{n} 次", { n: uses })} · {tr("90 天内兑换")}</span>
            <button type="submit" className="btn primary small" disabled={!valid || !scopeName}>
              {busy ? tr("处理中…") : tr("生成并复制 Key")}
            </button>
          </div>
        </fieldset>
      </form>}
      {error && <p className="error-text small" role="alert">{error}</p>}
      {latest && <div className="key-secret" role="status">
        <strong>{tr("仅本次显示，请妥善保存")}</strong>
        <code>{latest.secret}</code>
        <div className="share-actions">
          <button type="button" className="btn small" disabled={busy} onClick={async () => {
            if (await copyKey(Promise.resolve(latest.secret))) notify(tr("已复制续期 Key"), "info");
            else notify(tr("浏览器未允许访问剪贴板，请手动复制。"));
          }}>{tr("复制 Key")}</button>
          <button type="button" className="btn ghost small" onClick={() => setLatest(null)}>{tr("隐藏")}</button>
        </div>
      </div>}
      <div className="share-actions key-history">
        <strong>{tr("兑换记录")}</strong>
        <button type="button" className="btn small ghost" disabled={busy} onClick={() => {
          setError(""); refresh(v => v + 1); onChanged();
        }}>{tr("刷新")}</button>
      </div>
      {(pages.length > 0 || next) && <div className="share-actions">
        <span className="muted small">{tr("优先显示可兑换或可扣回的记录")}</span>
        <button className="btn small" type="button" disabled={busy || !pages.length}
          onClick={() => goToPage(pages.slice(0, -1))}>{tr("上一页")}</button>
        <span className="small">{tr("第 {n} 页", { n: pages.length + 1 })}</span>
        <button className="btn small" type="button" disabled={busy || !next}
          onClick={() => next && goToPage([...pages, next])}>{tr("下一页")}</button>
      </div>}
      {!items ? !error && <p className="muted small">{tr("正在加载续期 Key…")}</p>
        : !items.length && <p className="muted small">{tr("尚未生成续期 Key。")}</p>}
      {items?.map(k => <div key={k.id} className="key-entry small">
        <div className="share-actions">
          <code>{k.key_prefix}…</code>
          <span className={`tag ${k.state === "open" ? "ok" : ""}`}>{keyStateLabel(k)}</span>
          <strong>+{formatExtensionDuration(k.duration_unit, k.duration_value)}</strong>
          <span>{tr("已兑换 {used}/{max}", { used: k.use_count, max: k.max_uses })}</span>
        </div>
        <div className="muted">{k.space_name || tr("通用")}{k.note && ` · ${k.note}`}</div>
        {k.redemptions.map(r => <div className="muted" key={r.id}>
          {tr("{user} 于 {space} 兑换（{time}）", { user: r.redeemed_by || "—", space: r.space_name, time: formatDateTime(r.redeemed_at) })}
          {r.revoked && ` · ${tr("已扣回")}`}
        </div>)}
        <div className="share-actions">
          {k.state === "open" && <button type="button" className="btn small" disabled={busy}
            onClick={() => void revoke(k, false)}>{tr("停止后续兑换")}</button>}
          {k.active_redemption_count > 0 && <button type="button" className="btn small danger ghost" disabled={busy}
            onClick={() => void revoke(k, true)}>{tr("撤销并扣回时长")}</button>}
        </div>
      </div>)}
    </div>}
  </div>;
}

async function copyKey(value: Promise<string>): Promise<boolean> {
  try {
    if (navigator.clipboard?.write && typeof ClipboardItem !== "undefined") {
      const data = value.then(text => new Blob([text], { type: "text/plain" }));
      // A denied clipboard write can reject before WebKit consumes this promise.
      void data.catch(() => {});
      await navigator.clipboard.write([new ClipboardItem({ "text/plain": data })]);
    } else {
      const text = await value;
      await navigator.clipboard.writeText(text);
    }
    return true;
  } catch {
    return false;
  }
}

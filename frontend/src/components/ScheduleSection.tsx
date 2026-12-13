import { useActionCooldown, useSingleAction } from "../useActionCooldown";
import { HelpButton } from "./FeatureHelp";
import { FormEvent, useCallback, useEffect, useState } from "react";
import { api, ScheduleKind, WorkSchedule } from "../api";
import { formatDateTime } from "../format";
import { localizeServerText, localized, tk, tr } from "../i18n";
import { AgentPicker } from "./Agent";
import { confirmDialog, notify } from "./Dialog";
import Icon from "./Icon";

const WEEKDAY_LABELS: [number, string][] = localized([
  [0, tk("周一")],
  [1, tk("周二")],
  [2, tk("周三")],
  [3, tk("周四")],
  [4, tk("周五")],
  [5, tk("周六")],
  [6, tk("周日")],
]);

const KIND_CHOICES: [ScheduleKind, string][] = localized([
  ["daily", tk("每天")],
  ["weekly", tk("每周")],
  ["interval", tk("固定间隔")],
  ["once", tk("单次")],
]);

function defaultTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

function defaultOnceLocal(): string {
  const d = new Date(Date.now() + 60 * 60 * 1000);
  d.setSeconds(0, 0);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

function isoToLocalInput(iso: string | null): string {
  if (!iso) return defaultOnceLocal();
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return defaultOnceLocal();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

function formatCadence(s: WorkSchedule): string {
  if (s.kind === "daily") return tr("每天 {time}", { time: s.time_of_day ?? "09:00" });
  if (s.kind === "weekly") {
    const map = new Map(WEEKDAY_LABELS);
    const days = (s.weekdays ?? []).map((d) => map.get(d) ?? String(d)).join(tr("、"));
    return tr("每周 {days} {time}", { days: days || "—", time: s.time_of_day ?? "09:00" });
  }
  if (s.kind === "interval") {
    const m = s.interval_minutes ?? 60;
    if (m % 60 === 0 && m >= 60) return tr("每 {n} 小时", { n: m / 60 });
    return tr("每 {n} 分钟", { n: m });
  }
  return tr("单次定时");
}

export default function ScheduleSection({
  conversationId,
  archived,
  canManage = true,
  onSelectWork,
  onChanged,
}: {
  conversationId: string;
  archived?: boolean;
  canManage?: boolean;
  onSelectWork: (workItemId: string) => void;
  onChanged: () => void;
}) {
  const [items, setItems] = useState<WorkSchedule[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [editing, setEditing] = useState<"new" | WorkSchedule | null>(null);
  const manualRun = useActionCooldown();
  const [busyId, setBusyId] = useState<string | null>(null);
  const [foldOpen, setFoldOpen] = useState(false);

  const load = useCallback(async () => {
    try {
      const r = await api<{ items: WorkSchedule[] }>("GET", `/api/conversations/${conversationId}/schedules`);
      setItems(r.items);
      setError("");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, [conversationId]);

  useEffect(() => {
    setLoading(true);
    setEditing(null);
    setFoldOpen(false);
    load();
  }, [load]);

  useEffect(() => {
    if (items.length > 0 || editing !== null) setFoldOpen(true);
  }, [items.length, editing]);

  useEffect(() => {
    if (!items.some((s) => s.enabled)) return;
    const t = setInterval(() => !document.hidden && load(), 20000);
    return () => clearInterval(t);
  }, [items, load]);

  async function toggleEnabled(s: WorkSchedule) {
    if (busyId) return;
    setBusyId(s.id);
    try {
      const updated = await api<WorkSchedule>("PATCH", `/api/schedules/${s.id}`, { enabled: !s.enabled });
      setItems((cur) => cur.map((x) => (x.id === s.id ? updated : x)));
    } catch (e) {
      notify(tr("没能更新定时开关：{message}", { message: (e as Error).message }));
    } finally {
      setBusyId(null);
    }
  }

  const runNow = useSingleAction(async (s: WorkSchedule) => {
    if (busyId || manualRun.label(s.id)) return;
    setBusyId(s.id);
    try {
      const r = await manualRun.post<{ schedule?: WorkSchedule; work_item: { work_item_id: string } }>(s.id, `/api/schedules/${s.id}/run`);
      if (r.schedule) setItems((cur) => cur.map((x) => (x.id === s.id ? r.schedule! : x)));
      else await load();
      onChanged();
      onSelectWork(r.work_item.work_item_id);
    } catch (e) {
      notify(tr("触发失败：{message}", { message: (e as Error).message }));
    } finally {
      setBusyId(null);
    }
  });

  function askDelete(s: WorkSchedule) {
    confirmDialog({
      title: tr("删除定时任务「{title}」？", { title: s.title }),
      danger: true,
      confirmLabel: tr("删除"),
      busyLabel: tr("删除中…"),
      body: <p>{tr("删除后不再自动触发；之前已创建的任务记录和交付结果会保留。")}</p>,
      action: async () => {
        await api("DELETE", `/api/schedules/${s.id}`);
        setItems((cur) => cur.filter((x) => x.id !== s.id));
      },
    });
  }

  const editable = canManage && !archived;
  if (!editable && !loading && items.length === 0 && !error) return null;

  return (
    <details
      className="panel-fold schedule-fold"
      open={foldOpen}
      onToggle={(e) => setFoldOpen(e.currentTarget.open)}
      aria-label={tr("定时任务")}
    >
      <summary>
        <span className="schedule-head-title">
          <Icon name="clock" size={14} />
          <span>{tr("定时任务")}</span>
          {items.length > 0 && <span className="muted small"> {items.length}</span>}
        </span>
      </summary>
      <div className="schedule-section">
        <div className="schedule-head">
          {editable && editing === null ? (
            <button type="button" className="btn small ghost" onClick={() => setEditing("new")}>
              <Icon name="plus" size={14} /> {tr("新建定时")}
            </button>
          ) : (
            <span />
          )}
          <HelpButton topic="schedules" />
        </div>

      {error && <div className="error-text small">{tr("加载定时任务失败：{error}", { error })}</div>}

      {editable && editing !== null && (
        <ScheduleForm
          conversationId={conversationId}
          initial={editing === "new" ? null : editing}
          onCancel={() => setEditing(null)}
          onSaved={(saved) => {
            setEditing(null);
            setItems((cur) => {
              const exists = cur.some((x) => x.id === saved.id);
              return exists ? cur.map((x) => (x.id === saved.id ? saved : x)) : [saved, ...cur];
            });
          }}
        />
      )}

      {!loading && items.length === 0 && editing === null && (
        <div className="muted small schedule-empty">{tr("暂无定时任务。")}</div>
      )}

      {items.length > 0 && (
        <div className="schedule-list">
          {items.map((s) => {
            const busy = busyId === s.id;
            return (
              <div key={s.id} className={`schedule-card${s.enabled ? "" : " off"}`}>
                <div className="schedule-card-top">
                  <span className="schedule-title">{s.title}</span>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={s.enabled}
                    aria-label={tr("启用定时任务：{title}", { title: s.title })}
                    className={`switch-btn${s.enabled ? " on" : ""}`}
                    disabled={busy || !editable}
                    onClick={() => toggleEnabled(s)}
                  >
                    <span className="switch-thumb" />
                  </button>
                </div>
                <div className="muted small schedule-meta">
                  <span>{formatCadence(s)}</span>
                  {" · "}
                  <span>{s.executor?.name ?? tr("未指定执行者")}</span>
                  {" · "}
                  <span>
                    {s.enabled && s.next_run_at
                      ? tr("下次：{v}", { v: formatDateTime(s.next_run_at) })
                      : tr("已暂停")}
                  </span>
                </div>
                {s.last_skip_reason && (
                  <div className="small warn-text">{localizeServerText(s.last_skip_reason)}</div>
                )}
                {s.last_run_at && (
                  <div className="muted small schedule-last">
                    {tr("上次触发：{v}", { v: formatDateTime(s.last_run_at) })}
                    {s.last_work_item_id && (
                      <>
                        {" · "}
                        <button type="button" className="link-btn small" onClick={() => onSelectWork(s.last_work_item_id!)}>
                          {tr("查看任务")}
                        </button>
                      </>
                    )}
                  </div>
                )}
                {editable && (
                  <div className="schedule-actions">
                    <button type="button" className="link-btn small" disabled={!!busyId || !!manualRun.label(s.id)} onClick={() => runNow(s)}>
                      {manualRun.pending === s.id ? tr("提交中…") : manualRun.label(s.id) || tr("立即运行")}
                    </button>
                    <button type="button" className="link-btn small" disabled={busy} onClick={() => setEditing(s)}>
                      {tr("编辑")}
                    </button>
                    <button type="button" className="link-btn danger small" disabled={busy} onClick={() => askDelete(s)}>
                      {tr("删除")}
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
      </div>
    </details>
  );
}

function ScheduleForm({
  conversationId,
  initial,
  onCancel,
  onSaved,
}: {
  conversationId: string;
  initial: WorkSchedule | null;
  onCancel: () => void;
  onSaved: (s: WorkSchedule) => void;
}) {
  const [title, setTitle] = useState(initial?.title ?? "");
  const [instructions, setInstructions] = useState(initial?.instructions ?? "");
  const [kind, setKind] = useState<ScheduleKind>(initial?.kind ?? "daily");
  const [timeOfDay, setTimeOfDay] = useState(initial?.time_of_day ?? "09:00");
  const [weekdays, setWeekdays] = useState<number[]>(initial?.weekdays?.length ? initial.weekdays : [0]);
  const [intervalMinutes, setIntervalMinutes] = useState<number>(initial?.interval_minutes ?? 60);
  const [runAtLocal, setRunAtLocal] = useState(() => isoToLocalInput(initial?.next_run_at ?? null));
  const [timezone, setTimezone] = useState(initial?.timezone ?? defaultTimezone());
  const [executor, setExecutor] = useState(initial?.executor_token_id ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  function toggleWeekday(d: number) {
    setWeekdays((cur) => (cur.includes(d) ? cur.filter((x) => x !== d) : [...cur, d].sort((a, b) => a - b)));
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy || !title.trim() || !instructions.trim()) return;
    if (kind === "weekly" && weekdays.length === 0) {
      setError(tr("每周定时至少选择一天。"));
      return;
    }
    setBusy(true);
    setError("");
    try {
      const payload: Record<string, unknown> = {
        title: title.trim(),
        instructions: instructions.trim(),
        executor_token_id: executor || null,
        kind,
        timezone: timezone.trim() || "UTC",
      };
      if (kind === "daily" || kind === "weekly") {
        payload.time_of_day = timeOfDay;
        if (kind === "weekly") payload.weekdays = weekdays;
      } else if (kind === "interval") {
        payload.interval_minutes = Number(intervalMinutes);
      } else if (kind === "once") {
        const dt = new Date(runAtLocal);
        if (Number.isNaN(dt.getTime())) {
          setError(tr("请选择有效的运行时间。"));
          setBusy(false);
          return;
        }
        payload.run_at = dt.toISOString();
        if (initial && !initial.enabled) payload.enabled = true;
      }
      const saved = initial
        ? await api<WorkSchedule>("PATCH", `/api/schedules/${initial.id}`, payload)
        : await api<WorkSchedule>("POST", `/api/conversations/${conversationId}/schedules`, { ...payload, enabled: true });
      onSaved(saved);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="schedule-form" onSubmit={submit}>
      <label className="field">
        <span>{tr("定时任务名称")}</span>
        <input value={title} maxLength={200} onChange={(e) => setTitle(e.target.value)} placeholder={tr("例如：每日早报汇总")} autoFocus />
      </label>
      <label className="field">
        <span>{tr("任务指令")}</span>
        <textarea rows={3} value={instructions} onChange={(e) => setInstructions(e.target.value)} placeholder={tr("每次到期时，将以此内容自动创建任务…")} />
      </label>
      <div className="field">
        <span>{tr("重复周期")}</span>
        <div className="chips" role="group" aria-label={tr("重复周期")}>
          {KIND_CHOICES.map(([k, label]) => (
            <button key={k} type="button" className={`chip${kind === k ? " active" : ""}`} aria-pressed={kind === k} onClick={() => setKind(k)}>
              {label}
            </button>
          ))}
        </div>
      </div>

      {(kind === "daily" || kind === "weekly") && (
        <label className="field">
          <span>{tr("触发时间")}</span>
          <input type="time" value={timeOfDay} onChange={(e) => setTimeOfDay(e.target.value)} required />
        </label>
      )}

      {kind === "weekly" && (
        <div className="field">
          <span>{tr("星期")}</span>
          <div className="chips" role="group" aria-label={tr("星期")}>
            {WEEKDAY_LABELS.map(([d, label]) => (
              <button
                key={d}
                type="button"
                className={`chip${weekdays.includes(d) ? " active" : ""}`}
                aria-pressed={weekdays.includes(d)}
                onClick={() => toggleWeekday(d)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      )}

      {kind === "interval" && (
        <div className="field">
          <span>{tr("间隔分钟（15 – 43200）")}</span>
          <input
            type="number"
            min={15}
            max={43200}
            value={intervalMinutes}
            onChange={(e) => setIntervalMinutes(Number(e.target.value))}
          />
          <div className="chips">
            {[
              [30, tr("30 分钟")],
              [60, tr("1 小时")],
              [360, tr("6 小时")],
              [720, tr("12 小时")],
            ].map(([mins, label]) => (
              <button
                key={mins}
                type="button"
                className={`chip${intervalMinutes === mins ? " active" : ""}`}
                onClick={() => setIntervalMinutes(mins as number)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      )}

      {kind === "once" && (
        <label className="field">
          <span>{tr("单次运行时间")}</span>
          <input type="datetime-local" value={runAtLocal} onChange={(e) => setRunAtLocal(e.target.value)} required />
        </label>
      )}

      {(kind === "daily" || kind === "weekly") && (
        <label className="field">
          <span>{tr("时区")}</span>
          <input value={timezone} maxLength={64} onChange={(e) => setTimezone(e.target.value)} placeholder="Asia/Shanghai" />
        </label>
      )}

      <AgentPicker conversationId={conversationId} value={executor} onChange={setExecutor} label={tr("执行者")} keepLabel={tr("暂不指定")} />

      {error && <div className="error-text small" role="alert">{error}</div>}
      <div className="row">
        <button type="submit" className="btn primary small" disabled={busy || !title.trim() || !instructions.trim()}>
          {busy ? tr("保存中…") : initial ? tr("保存修改") : tr("创建定时任务")}
        </button>
        <button type="button" className="btn small" onClick={onCancel} disabled={busy}>
          {tr("取消")}
        </button>
      </div>
    </form>
  );
}

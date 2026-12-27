import { SettingsBlock } from "./SettingsBlock";
import { useEffect, useState } from "react";
import { formatDateTime } from "../format";
import { tr } from "../i18n";

interface Worker {
  worker_id: string;
  last_seen_at?: string;
  healthy: boolean;
  info?: { role?: string };
}

interface StoredSample {
  healthy: boolean;
  last_seen_at?: string;
}

const minutes = 24;
const STORAGE_KEY = "cv_worker_health_v1";

function loadSamples(workerId: string, observed: number): Map<number, StoredSample> {
  const out = new Map<number, StoredSample>();
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return out;
    const parsed = JSON.parse(raw) as Record<string, Record<string, StoredSample>>;
    const entries = parsed?.[workerId];
    if (!entries || typeof entries !== "object") return out;
    const minSlot = observed - minutes + 1;
    for (const [k, v] of Object.entries(entries)) {
      const slot = Number(k);
      if (Number.isInteger(slot) && slot >= minSlot && slot <= observed && v && typeof v.healthy === "boolean") {
        out.set(slot, { healthy: v.healthy, last_seen_at: typeof v.last_seen_at === "string" ? v.last_seen_at : undefined });
      }
    }
  } catch {
    // Ignore storage access or parse errors in private browsing modes.
  }
  return out;
}

function saveSamples(workerId: string, map: Map<number, StoredSample>) {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY);
    const all: Record<string, Record<string, StoredSample>> = raw ? JSON.parse(raw) : {};
    const record: Record<string, StoredSample> = {};
    for (const [slot, val] of map.entries()) record[String(slot)] = val;
    all[workerId] = record;
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(all));
  } catch {
    // Ignore quota or storage restrictions.
  }
}

function recordSample(samples: Map<number, StoredSample>, worker: Worker, observed: number) {
  const next = new Map(samples);
  for (const slot of next.keys()) {
    if (slot < observed - minutes + 1 || slot > observed) next.delete(slot);
  }
  // A minute remains degraded if any observation in that minute failed.
  if (next.get(observed)?.healthy !== false) {
    next.set(observed, { healthy: worker.healthy, last_seen_at: worker.last_seen_at });
  }
  return next;
}

function WorkerStrip({ worker, observed, end }: { worker: Worker; observed: number; end: number }) {
  const [samples, setSamples] = useState<Map<number, StoredSample>>(() => loadSamples(worker.worker_id, observed));
  const [selected, setSelected] = useState<number>();
  const start = end - minutes + 1;
  useEffect(() => {
    setSamples(previous => recordSample(previous, worker, observed));
  }, [worker.worker_id, worker.healthy, worker.last_seen_at, observed]);
  useEffect(() => {
    saveSamples(worker.worker_id, samples);
  }, [worker.worker_id, samples]);
  const recorded = recordSample(samples, worker, observed);

  const cells = Array.from({ length: minutes }, (_, i) => {
    const slot = start + i;
    const sample = recorded.get(slot);
    const state = !sample ? "unknown" : sample.healthy ? "ok" : "down";
    const label = !sample ? tr("未采样") : sample.healthy ? tr("正常") : tr("无响应");
    const time = formatDateTime(new Date(slot * 60000).toISOString());
    const seen = sample?.last_seen_at ? " · " + tr("最近心跳 {v}", { v: formatDateTime(sample.last_seen_at) }) : "";
    return { slot, state, detail: time + " · " + label + seen };
  });
  const current = cells.find(c => c.slot === selected);
  return (
    <div className="heartbeat-row">
      <div className="heartbeat-id">
        {worker.info?.role && <strong>{worker.info.role}</strong>}
        <span className="mono">{worker.worker_id}</span>
      </div>
      <div className="heartbeat-strip" role="group" aria-label={worker.worker_id}
        onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) setSelected(undefined); }}>
        {cells.map(({ slot, state, detail }, i) => (
          <button key={slot} type="button" className={state} title={detail} aria-label={detail}
            tabIndex={slot === (current?.slot ?? end) ? 0 : -1}
            onFocus={() => setSelected(slot)}
            onClick={e => e.currentTarget.focus()}
            onKeyDown={e => {
              const index = e.key === "Home" ? 0 : e.key === "End" ? minutes - 1
                : e.key === "ArrowLeft" ? i - 1 : e.key === "ArrowRight" ? i + 1 : null;
              if (index === null) return;
              e.preventDefault();
              (e.currentTarget.parentElement?.children[index] as HTMLButtonElement | undefined)?.focus();
            }} />
        ))}
      </div>
      {current && <div className="heartbeat-detail">{current.detail}</div>}
    </div>
  );
}

export default function WorkerHealth({ workers, observed }: { workers: Worker[]; observed: number }) {
  const [end, setEnd] = useState(() => Math.floor(Date.now() / 60000));
  useEffect(() => {
    let timer: number;
    const update = () => {
      window.clearTimeout(timer);
      setEnd(Math.floor(Date.now() / 60000));
      timer = window.setTimeout(update, 60000 - Date.now() % 60000 + 20);
    };
    update();
    document.addEventListener("visibilitychange", update);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", update);
    };
  }, []);
  const ordered = [...workers].sort((a, b) => a.worker_id.localeCompare(b.worker_id));
  return (
    <SettingsBlock className="settings-group" blockClass="heartbeat-panel" title={tr("后台 Worker")} action={
      <div className="heartbeat-legend">
        <span className="ok">{tr("正常")}</span>
        <span className="down">{tr("无响应")}</span>
        <span className="unknown">{tr("未采样")}</span>
      </div>
    }>
      {workers.length ? <>
        {ordered.map(w => <WorkerStrip key={w.worker_id} worker={w} observed={observed} end={Math.max(end, observed)} />)}
        <div className="heartbeat-axis"><span>{tr("近 24 分钟 · 每格 1 分钟")}</span><span>{tr("现在")}</span></div>
      </> : <p className="error-text small">{tr("没有检测到 Worker 心跳：导出生成与过期清理不会执行。")}</p>}
    </SettingsBlock>
  );
}

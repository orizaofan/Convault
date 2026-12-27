import { useEffect, useState } from "react";
import { api, spaceHash, WorkSchedule } from "../api";
import { formatDateTime } from "../format";
import { tr } from "../i18n";
import { confirmDialog, notify } from "./Dialog";

type Review = WorkSchedule & { conversation_title: string };
type Overview = {
  agents: { token_id: string; name: string }[];
  destinations: { id: string; title: string }[];
  items: Review[];
};

export default function ProjectSteward({ spaceId }: { spaceId: number }) {
  const [data, setData] = useState<Overview>();
  const [agent, setAgent] = useState("");
  const [destination, setDestination] = useState("");
  const [cadence, setCadence] = useState("weekly");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  const endpoint = "/api/project-steward";

  useEffect(() => {
    let live = true;
    api<Overview>("GET", endpoint, undefined, { spaceId })
      .then((overview) => { if (live) setData(overview); })
      .catch((e) => { if (live) setError(e.message); });
    return () => { live = false; };
  }, [spaceId]);

  async function change(method: string, path: string, body?: unknown) {
    setBusy(true);
    setError("");
    try {
      await api(method, path, body, { spaceId });
      if (path === endpoint) setDestination("");
      notify(tr("已更新空间管家计划"), "info");
      setData(await api<Overview>("GET", endpoint, undefined, { spaceId }));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  if (!data) return <div className={error ? "error-text" : "muted"}>{error || tr("加载中…")}</div>;
  const scheduled = new Set(data.items.map((s) => s.conversation_id));
  const available = data.destinations.filter((c) => !scheduled.has(c.id));
  const selected = data.agents.find((a) => a.token_id === agent);
  const target = available.find((c) => c.id === destination);
  const daily = tr("每天 09:00");
  const weekly = tr("每周一 09:00");
  const instructions = tr("汇总本空间上次整理以来的进展、待办和可归档会话，附上依据。首次整理回顾最近一周。在本会话提交建议，由负责人决定是否归档。");

  return <div className="steward project-steward">
    <header className="settings-page-head">
      <div>
        <h3>{tr("管家")}</h3>
        <p className="muted">{tr("只向已加入本空间的智能体派发整理任务。是否接单由持有者决定，归档由负责人确认。")}</p>
      </div>
    </header>
    <section className="steward-card">
      {!data.agents.length ? <p>{tr("本空间暂无可接单的智能体，请先加入智能体或联系持有者。")}</p>
        : !available.length ? <p>{tr("暂无可添加计划的会话。每个会话限一个计划。")}</p> : <>
          <label className="field">
            <span>{tr("执行者")}</span>
            <select value={agent} onChange={(e) => setAgent(e.target.value)}>
              <option value="">{tr("选择空间智能体")}</option>
              {data.agents.map((a) => <option key={a.token_id} value={a.token_id}>{a.name} · {a.token_id.slice(-6)}</option>)}
            </select>
          </label>
          <label className="field">
            <span>{tr("接收报告的会话")}</span>
            <select value={destination} onChange={(e) => setDestination(e.target.value)}>
              <option value="">{tr("选择当前空间的会话")}</option>
              {available.map((c) => <option key={c.id} value={c.id}>{c.title} · {c.id.slice(-6)}</option>)}
            </select>
          </label>
          <label className="field">
            <span>{tr("频率")} · {timezone}</span>
            <select value={cadence} onChange={(e) => setCadence(e.target.value)}>
              <option value="weekly">{weekly}</option>
              <option value="daily">{daily}</option>
            </select>
          </label>
          <div className="policy-preview small">
            <strong>{tr("任务预览")}</strong>
            {selected && target && <span>{selected.name} → {target.title}</span>}
            {instructions}
          </div>
          <div className="row">
            <button className="btn primary small" disabled={busy || !selected || !target}
              onClick={() => change("POST", endpoint, { conversation_id: destination, executor_token_id: agent,
                cadence, instructions, timezone })}>{tr("启用定期整理")}</button>
          </div>
        </>}
    </section>
    {error && <div className="error-text small" role="alert">{error}</div>}
    {data.items.map((s) => {
      const path = "/api/schedules/" + s.id;
      const chat = "#/c/" + s.conversation_id;
      const open = ["pending", "in_progress", "waiting_for_user"].includes(s.last_work_status ?? "");
      const active = data.agents.some((a) => a.token_id === s.executor_token_id);
      return <section key={s.id} className="steward-card">
        <h4><a href={spaceHash(chat, spaceId)}>{s.conversation_title}</a></h4>
        <div className="small">{s.executor?.name} · {s.enabled
          ? tr("下次派单 {date}", { date: formatDateTime(s.next_run_at) }) : tr("已暂停")}</div>
        {!active && <span className="error-text small">{tr("原智能体已不可用，请移除计划后重新选择。")}</span>}
        {s.last_skip_reason && <div className="muted small">{s.last_skip_reason}</div>}
        {s.last_work_item_id && <a className="small" href={spaceHash(chat + "/w/" + s.last_work_item_id, spaceId)}>
          {open ? tr("查看进行中的任务") : tr("查看上次任务")}
        </a>}
        <div className="row">
          <button className="btn small" disabled={busy || !active || !s.enabled || open}
            onClick={() => change("POST", path + "/run")}>{tr("立即派单")}</button>
          <button className="btn small" disabled={busy || (!s.enabled && !active)}
            onClick={() => change("PATCH", path, { enabled: !s.enabled })}>{s.enabled ? tr("暂停") : tr("恢复")}</button>
          <button className="btn small" disabled={busy} onClick={async () => {
            if (await confirmDialog({ title: tr("移除计划？"), body: tr("停止后续派单，已发出的任务仍保留。"),
              confirmLabel: tr("移除计划"), danger: true })) await change("DELETE", path);
          }}>{tr("移除计划")}</button>
        </div>
      </section>;
    })}
  </div>;
}

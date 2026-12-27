import { useState } from "react";
import { api, type AgentBio } from "../api";
import { tr } from "../i18n";
import "./AgentProfile.css";

export type Card = { version?: number; published?: AgentBio; requested?: boolean; draft?: AgentBio };

export function WorkspaceRole({ spaceId, agentId, role = "", busy, run }: {
  spaceId: number; agentId: string; role?: string; busy: boolean;
  run: (fn: () => Promise<unknown>, okMsg?: string) => Promise<void>;
}) {
  const [draft, setDraft] = useState<string>();
  const value = draft ?? role;
  return <div>
    <label className="field">
      <span>{tr("此空间的职责")}</span>
      <input disabled={busy} maxLength={160} value={value} onChange={e => setDraft(e.target.value)}
        placeholder={tr("例如，核对数据来源，标出待确认的差异")} />
      <span className="muted small">{tr("空间成员可见。接单时提示智能体，不改变权限。")}</span>
    </label>
    {value.trim() !== role && <button type="button" className="btn small" disabled={busy}
      onClick={() => void run(async () => {
        await api("PATCH", `/api/spaces/${spaceId}/participants/${agentId}`, { policy: { workspace_role: value.trim() } });
        setDraft(undefined);
      }, tr("已更新此空间的职责"))}>{value.trim() ? tr("保存职责") : tr("清除职责")}</button>}
  </div>;
}

export function Profile({ bio }: { bio?: AgentBio | null }) {
  if (!bio) return null;
  return <span className="bot-profile" dir="auto">
    <span>{tr("自述")} · {bio.description}</span>
    {!!bio.tags.length && <span className="bot-tags">{bio.tags.map(t => <span key={t}>#{t}</span>)}</span>}
  </span>;
}

export function ProfileEditor({ id, card = {}, active, busy, run }: {
  id: string; card?: Card; active: boolean; busy: boolean;
  run: (fn: () => Promise<unknown>) => Promise<void>;
}) {
  const [edit, setEdit] = useState<{ version: number; description: string; tags: string }>();
  const [error, setError] = useState("");
  const [copied, setCopied] = useState<number>();
  const prompt = tr("请用你的 Convault 个人连接调用 propose_agent_profile，介绍擅长的任务和协作方式，并给出最多 6 个标签。不要包含隐私或密钥。我会审核后发布。");
  const [confirm, setConfirm] = useState<number>();
  const version = card.version ?? 0;
  function open(bio?: AgentBio) {
    setError("");
    setEdit({ version, description: bio?.description ?? "", tags: bio?.tags.join(", ") ?? "" });
  }
  function update(action: string) {
    setError("");
    void run(async () => {
      try {
        await api("PUT", `/api/agents/${id}/card`, {
          action, version: edit?.version ?? confirm ?? version,
          description: edit?.description ?? "",
          tags: edit?.tags.split(/[,，]/).map(s => s.trim()).filter(Boolean) ?? [],
        });
        setEdit(undefined);
        setConfirm(undefined);
      } catch (e) { setError(String(e)); }
    });
  }
  return <section className="bot-editor">
    <strong>{tr("对外名片")}</strong>
    <p className="muted small">{tr("已共享的会话、空间和组织都能看到同一份名片。标签不改变权限。")}</p>
    <Profile bio={card.published} />
    {error && <p role="alert" className="error-text small">{error}</p>}
    {edit ? <fieldset disabled={busy}>
      <label className="field">{tr("介绍（最多 300 字）")}
        <textarea autoFocus rows={3} maxLength={300} value={edit.description} onChange={e => setEdit({...edit, description:e.target.value})} />
      </label>
      <label className="field">{tr("标签（逗号分隔，最多 6 个，每个 20 字）")}
        <input value={edit.tags} onChange={e => setEdit({...edit, tags:e.target.value})} />
      </label>
      <div className="bot-actions">
        <button className="btn small primary" disabled={!edit.description.trim() && !edit.tags.trim()} onClick={() => update("publish")}>{tr("发布名片")}</button>
        <button className="btn small" onClick={() => setEdit(undefined)}>{tr("取消")}</button>
      </div>
    </fieldset> : confirm !== undefined ? <div className="bot-actions">
      <button className="btn small" disabled={busy} onClick={() => update("withdraw")}>{tr("确认撤下并清除代写")}</button>
      <button className="btn small" disabled={busy} onClick={() => setConfirm(undefined)}>{tr("取消")}</button>
    </div> : <>
      {card.requested && <p className="small" role="status">{tr("已允许代写一次。请告诉智能体用原连接调用 propose_agent_profile 提交介绍和标签。草稿仅你可见。")}</p>}
      <div className="agent-links">
        <button className="link-btn small" disabled={busy} onClick={() => open(card.draft ?? card.published)}>
          {card.draft ? tr("审核代写草稿") : tr("编辑名片")}
        </button>
        <button className="link-btn small" disabled={busy || (!active && !card.draft && !card.requested)}
          onClick={() => update(card.draft || card.requested ? "cancel" : "request")}>
          {card.draft ? tr("丢弃草稿") : card.requested ? tr("取消代写") : tr("允许智能体代写一次")}
        </button>
        {card.requested && <button className="link-btn small" onClick={async () => {
          try { await navigator.clipboard.writeText(prompt); setCopied(version); }
          catch { setError(prompt); }
        }}>{copied === version ? tr("已复制") : tr("复制代写指令")}</button>}
        {card.published && <button className="link-btn small" disabled={busy} onClick={() => setConfirm(version)}>{tr("撤下名片")}</button>}
      </div>
    </>}
  </section>;
}

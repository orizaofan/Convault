import { useEffect, useRef, useState } from "react";
import {
  api,
  Message,
  RequirementBrief,
  RequirementBriefCandidates,
  RequirementBriefReviewer,
} from "../api";
import { formatDateTime, uuid } from "../format";
import { tr } from "../i18n";
import { notify } from "./Dialog";
import Icon from "./Icon";
import "./RequirementBrief.css";

function linesOf(raw: string): string[] {
  return raw
    .split("\n")
    .map((s) => s.replace(/^\s*(?:[-*•]|\d+[.、)])\s*/, "").trim())
    .filter(Boolean);
}

function reviewerKey(r: { kind: string; user_id?: number | null; token_id?: string | null }): string {
  return r.kind === "token" ? `token:${r.token_id}` : `user:${r.user_id}`;
}

export function RequirementBriefDialog({
  conversationId,
  conversationTitle,
  sourceMessages,
  onClose,
  onCreated,
}: {
  conversationId: string;
  conversationTitle: string;
  sourceMessages: Message[];
  onClose: () => void;
  onCreated: (msg: Message) => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [cands, setCands] = useState<RequirementBriefCandidates | null>(null);
  const [loading, setLoading] = useState(true);
  const [mode, setMode] = useState<"agent" | "manual">("agent");
  const [summarizerId, setSummarizerId] = useState("");
  const [grantPrivate, setGrantPrivate] = useState(true);
  const [hint, setHint] = useState("");
  const [autoPublish, setAutoPublish] = useState(false);
  const [autoPin, setAutoPin] = useState(true);
  const [selectedReviewers, setSelectedReviewers] = useState<Set<string>>(new Set());

  const [title, setTitle] = useState(() => `${conversationTitle.slice(0, 48)} · ${tr("此次要求")}`);
  const [objective, setObjective] = useState("");
  const [reqsText, setReqsText] = useState("");
  const [exclsText, setExclsText] = useState("");
  const [delivsText, setDelivsText] = useState("");

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [clientMsgId] = useState(() => uuid());

  useEffect(() => {
    const d = dialogRef.current;
    if (d && !d.open) d.showModal();
    let live = true;
    api<RequirementBriefCandidates>("GET", `/api/conversations/${conversationId}/requirement-briefs/candidates`)
      .then((res) => {
        if (!live) return;
        setCands(res);
        if (res.summarizers.length > 0) {
          setMode("agent");
          setSummarizerId(res.summarizers[0].token_id);
        } else {
          setMode("manual");
        }
        const initRev = new Set<string>();
        const teammates = res.human_reviewers.filter((h) => !h.is_self);
        if (teammates.length > 0) {
          teammates.forEach((h) => initRev.add(`user:${h.user_id}`));
        } else {
          const invited = res.agent_reviewers.filter((a) => a.is_invitation_participant);
          if (invited.length > 0) {
            invited.forEach((a) => initRev.add(`token:${a.token_id}`));
          } else if (res.human_reviewers.length > 0) {
            initRev.add(`user:${res.human_reviewers[0].user_id}`);
          }
        }
        setSelectedReviewers(initRev);
      })
      .catch((e) => {
        if (live) setError((e as Error).message);
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
      if (d?.open) d.close();
    };
  }, [conversationId]);

  const activeSummarizer = cands?.summarizers.find((s) => s.token_id === summarizerId) ?? null;
  const totalFiles = sourceMessages.reduce((n, m) => n + m.attachments.length, 0);

  function toggleReviewer(key: string) {
    setSelectedReviewers((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  function buildReviewersPayload(): RequirementBriefReviewer[] {
    if (!cands) return [];
    const out: RequirementBriefReviewer[] = [];
    for (const h of cands.human_reviewers) {
      if (selectedReviewers.has(`user:${h.user_id}`)) {
        out.push({ kind: "user", user_id: h.user_id, name: h.name });
      }
    }
    for (const a of cands.agent_reviewers) {
      if (selectedReviewers.has(`token:${a.token_id}`)) {
        out.push({ kind: "token", token_id: a.token_id, name: a.name });
      }
    }
    return out;
  }

  async function submit() {
    if (busy) return;
    setError("");
    const reviewers = buildReviewersPayload();
    if (mode === "agent") {
      if (!summarizerId) {
        setError(tr("请选择提炼智能体，或切换到手动直接整理"));
        return;
      }
      if (activeSummarizer?.needs_private_grant && !grantPrivate) {
        setError(tr("私密会话需勾选确认单独授权给提炼智能体，或改用手动整理"));
        return;
      }
    } else {
      if (!objective.trim() || linesOf(reqsText).length === 0) {
        setError(tr("请填写核心目标，并至少列出一条明确要求"));
        return;
      }
    }
    setBusy(true);
    try {
      const msg = await api<Message>("POST", `/api/conversations/${conversationId}/requirement-briefs`, {
        client_message_id: clientMsgId,
        source_message_ids: sourceMessages.map((m) => m.id),
        summarizer_token_id: mode === "agent" ? summarizerId : null,
        hint: hint.trim() || null,
        reviewers,
        auto_pin: autoPin,
        auto_publish: mode === "agent" ? autoPublish : false,
        grant_private: mode === "agent" && !!activeSummarizer?.needs_private_grant && grantPrivate,
        draft:
          mode === "manual"
            ? {
                title: title.trim(),
                objective: objective.trim(),
                requirements: linesOf(reqsText),
                exclusions: linesOf(exclsText),
                deliverables: linesOf(delivsText),
                open_questions: [],
                publish: true,
              }
            : null,
      });
      onCreated(msg);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <dialog
      ref={dialogRef}
      className="dialog req-brief-dialog"
      aria-modal="true"
      aria-label={tr("提炼并确认此次要求")}
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) onClose();
      }}
    >
      <h3>
        <Icon name="sparkle" size={18} />
        <span>{tr("提炼并确认此次要求")}</span>
      </h3>
      <p className="muted small" style={{ margin: 0 }}>
        {tr("将多条讨论归纳为版本锁定的「要求确认单」，经协作者确认无误后再执行，避免反复返工。")}
      </p>

      <div className="req-brief-sources-preview" aria-label={tr("选中的来源消息")}>
        <div className="small muted">
          {totalFiles > 0
            ? tr("已选 {n} 条消息（含 {k} 个附件）：", { n: sourceMessages.length, k: totalFiles })
            : tr("已选 {n} 条消息：", { n: sourceMessages.length })}
        </div>
        {sourceMessages.map((m) => (
          <div key={m.id} className="req-brief-source-line">
            <span className="mono muted">#{m.seq}</span>
            <span className="excerpt">{m.text.trim() || tr("（仅附件）")}</span>
          </div>
        ))}
      </div>

      <div className="req-brief-mode-tabs" role="tablist" aria-label={tr("起草方式")}>
        <button
          type="button"
          role="tab"
          aria-selected={mode === "agent"}
          className={mode === "agent" ? "active" : ""}
          onClick={() => setMode("agent")}
        >
          {cands?.in_shared_space ? tr("由智能体提炼草稿") : tr("由管家 / 智能体提炼草稿")}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={mode === "manual"}
          className={mode === "manual" ? "active" : ""}
          onClick={() => setMode("manual")}
        >
          {tr("手动直接整理")}
        </button>
      </div>

      {loading ? (
        <div className="muted small">{tr("正在加载可用的智能体与协作者…")}</div>
      ) : mode === "agent" ? (
        cands && cands.summarizers.length > 0 ? (
          <>
            <label className="field">
              <span>{cands.in_shared_space ? tr("提炼智能体") : tr("管家 / 提炼智能体")}</span>
              <select value={summarizerId} disabled={busy} onChange={(e) => setSummarizerId(e.target.value)}>
                {cands.summarizers.map((s) => (
                  <option key={s.token_id} value={s.token_id}>
                    {s.is_steward ? tr("管家：{name}", { name: s.name }) : s.name}
                    {" · "}
                    {s.presence === "polling"
                      ? tr("在线轮询中")
                      : s.has_webhook
                        ? tr("支持 Webhook 唤醒")
                        : tr("离线（发出后也可手动填写）")}
                  </option>
                ))}
              </select>
            </label>
            {activeSummarizer?.needs_private_grant && (
              <label className="check small">
                <input
                  type="checkbox"
                  checked={grantPrivate}
                  disabled={busy}
                  onChange={(e) => setGrantPrivate(e.target.checked)}
                />
                <span>{tr("同时将此私密会话单独授权给所选提炼智能体")}</span>
              </label>
            )}
            <label className="field">
              <span>{tr("补充侧重点（可选）")}</span>
              <textarea
                rows={2}
                maxLength={1000}
                disabled={busy}
                value={hint}
                onChange={(e) => setHint(e.target.value)}
                placeholder={tr("例如：以最后确定的 MinIO 方案为准，忽略前面作废的本地同步方案")}
              />
            </label>
            <label className="check small">
              <input
                type="checkbox"
                checked={autoPublish}
                disabled={busy}
                onChange={(e) => setAutoPublish(e.target.checked)}
              />
              <span>{tr("提炼完成后直接发给协作者确认（不勾选则先由我过目微调）")}</span>
            </label>
          </>
        ) : (
          <div className="inline-alert">
            <Icon name="info" size={16} />
            <span className="small">
              {cands?.in_shared_space
                ? tr("当前项目还没有接入可用的执行端智能体，可先切换到「手动直接整理」并发给成员确认。")
                : tr("尚未配置管家或执行端智能体，可先去「设置 › 管家」开启，或切换到「手动直接整理」。")}
            </span>
          </div>
        )
      ) : (
        <div className="req-brief-editor">
          <label className="field">
            <span>{tr("要求标题")}</span>
            <input
              type="text"
              maxLength={160}
              disabled={busy}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
            />
          </label>
          <label className="field">
            <span>{tr("核心目标")}</span>
            <textarea
              rows={2}
              maxLength={2000}
              disabled={busy}
              value={objective}
              onChange={(e) => setObjective(e.target.value)}
              placeholder={tr("一句话说明本次要达成的确定目标")}
            />
          </label>
          <label className="field">
            <span>{tr("明确要求（每行一条）")}</span>
            <textarea
              rows={4}
              disabled={busy}
              value={reqsText}
              onChange={(e) => setReqsText(e.target.value)}
              placeholder={tr("1. 具体功能或边界要求\n2. 约束条件")}
            />
          </label>
          <details>
            <summary className="small muted">{tr("补充排除项与交付标准（可选）")}</summary>
            <div className="req-brief-editor" style={{ marginTop: 6 }}>
              <label className="field">
                <span>{tr("排除 / 本次不做（每行一条）")}</span>
                <textarea rows={2} disabled={busy} value={exclsText} onChange={(e) => setExclsText(e.target.value)} />
              </label>
              <label className="field">
                <span>{tr("交付与验收标准（每行一条）")}</span>
                <textarea rows={2} disabled={busy} value={delivsText} onChange={(e) => setDelivsText(e.target.value)} />
              </label>
            </div>
          </details>
        </div>
      )}

      {cands && (cands.human_reviewers.length > 0 || cands.agent_reviewers.length > 0) && (
        <div className="field">
          <span>{tr("需确认的协作者（全员确认后自动锁定版本）")}</span>
          <div className="req-brief-reviewers-pick">
            {cands.human_reviewers.map((h) => {
              const k = `user:${h.user_id}`;
              return (
                <label key={k} className="req-brief-reviewer-opt">
                  <input
                    type="checkbox"
                    checked={selectedReviewers.has(k)}
                    disabled={busy}
                    onChange={() => toggleReviewer(k)}
                  />
                  <span>{h.is_self ? tr("{name}（我）", { name: h.name }) : h.name}</span>
                </label>
              );
            })}
            {cands.agent_reviewers.map((a) => {
              const k = `token:${a.token_id}`;
              return (
                <label key={k} className="req-brief-reviewer-opt">
                  <input
                    type="checkbox"
                    checked={selectedReviewers.has(k)}
                    disabled={busy}
                    onChange={() => toggleReviewer(k)}
                  />
                  <span>{tr("智能体：{name}", { name: a.name })}</span>
                </label>
              );
            })}
          </div>
        </div>
      )}

      <label className="check small">
        <input type="checkbox" checked={autoPin} disabled={busy} onChange={(e) => setAutoPin(e.target.checked)} />
        <span>{tr("全员确认锁定后自动置顶为本会话当前要求基准")}</span>
      </label>

      {error && (
        <div className="error-text small" role="alert">
          {error}
        </div>
      )}

      <div className="dialog-actions">
        <button type="button" className="btn" disabled={busy} onClick={onClose}>
          {tr("取消")}
        </button>
        <button
          type="button"
          className="btn primary"
          disabled={busy || loading || (mode === "agent" && (!cands || cands.summarizers.length === 0))}
          onClick={() => void submit()}
        >
          {busy
            ? tr("正在提交…")
            : mode === "agent"
              ? autoPublish
                ? tr("提炼并发给协作者确认")
                : tr("让智能体提炼草稿")
              : tr("发送给协作者确认")}
        </button>
      </div>
    </dialog>
  );
}

export function RequirementBriefCard({
  message,
  brief,
  currentUserId,
  canManageSpace,
  readOnly,
  onUpdated,
  onLocate,
  onDispatch,
  onOpenWork,
}: {
  message: Message;
  brief: RequirementBrief;
  currentUserId: number | null;
  canManageSpace: boolean;
  readOnly: boolean;
  onUpdated: (msg: Message) => void;
  onLocate?: (seq: number) => void;
  onDispatch?: (msg: Message) => void;
  onOpenWork?: (workItemId: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [bumping, setBumping] = useState(false);
  const [requestingChanges, setRequestingChanges] = useState(false);
  const [changeNote, setChangeNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const [title, setTitle] = useState(brief.title);
  const [objective, setObjective] = useState(brief.objective);
  const [reqsText, setReqsText] = useState((brief.requirements ?? []).join("\n"));
  const [exclsText, setExclsText] = useState((brief.exclusions ?? []).join("\n"));
  const [delivsText, setDelivsText] = useState((brief.deliverables ?? []).join("\n"));
  const [qsText, setQsText] = useState((brief.open_questions ?? []).join("\n"));
  const [reviseHint, setReviseHint] = useState("");
  const [editMode, setEditMode] = useState<"agent" | "manual">("manual");
  const [editDetails, setEditDetails] = useState(false);

  const isCreator = currentUserId != null && brief.created_by?.user_id === currentUserId;
  const canEditBrief = !readOnly && (isCreator || canManageSpace);

  const curResponses = (brief.responses ?? []).filter(
    (r) => r.version === brief.version && r.evidence === brief.evidence,
  );
  const respByKey = new Map(curResponses.map((r) => [reviewerKey(r), r]));
  const confirmedCount = (brief.reviewers ?? []).filter(
    (rv) => respByKey.get(reviewerKey(rv))?.decision === "confirmed",
  ).length;
  const totalReviewers = (brief.reviewers ?? []).length;

  const isDesignatedHumanReviewer =
    !readOnly &&
    currentUserId != null &&
    (brief.reviewers ?? []).some((rv) => rv.kind === "user" && rv.user_id === currentUserId);
  const myResponse = currentUserId != null ? respByKey.get(`user:${currentUserId}`) : undefined;

  function openEditor(forBump: boolean) {
    setTitle(brief.title || "");
    setObjective(brief.objective || "");
    setReqsText((brief.requirements ?? []).join("\n"));
    setExclsText((brief.exclusions ?? []).join("\n"));
    setDelivsText((brief.deliverables ?? []).join("\n"));
    setQsText((brief.open_questions ?? []).join("\n"));
    const changeNotes = curResponses
      .filter((r) => r.decision === "changes_requested" && r.note)
      .map((r) => `${r.name}: ${r.note}`)
      .join("; ");
    setReviseHint(changeNotes);
    setEditMode(forBump && brief.summarizer?.token_id ? "agent" : "manual");
    setEditDetails(false);
    setBumping(forBump);
    setEditing(true);
    setError("");
  }

  async function saveEdit(publishNow: boolean, resummarize = false) {
    if (busy) return;
    if (!resummarize && (!objective.trim() || linesOf(reqsText).length === 0)) {
      setError(tr("请填写核心目标，并至少保留一条明确要求"));
      return;
    }
    setBusy(true);
    setError("");
    try {
      const updated = await api<Message>("PUT", `/api/messages/${message.id}/requirement-brief`, {
        title: title.trim(),
        objective: objective.trim(),
        requirements: linesOf(reqsText),
        exclusions: linesOf(exclsText),
        deliverables: linesOf(delivsText),
        open_questions: linesOf(qsText),
        publish: publishNow,
        bump_version: bumping,
        resummarize,
        summarizer_token_id: resummarize ? brief.summarizer?.token_id ?? null : null,
        hint: resummarize ? reviseHint.trim() || brief.hint || null : undefined,
      });
      onUpdated(updated);
      setEditing(false);
      setBumping(false);
      notify(
        resummarize
          ? tr("已唤醒智能体重新提炼新版本草稿")
          : publishNow
            ? tr("已发送给协作者确认")
            : tr("要求草稿已保存"),
        "info",
      );
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function publishExistingDraft() {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const updated = await api<Message>("PUT", `/api/messages/${message.id}/requirement-brief`, {
        publish: true,
        bump_version: false,
      });
      onUpdated(updated);
      notify(tr("已发送给协作者确认"), "info");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function sendDecision(decision: "confirmed" | "changes_requested") {
    if (busy || !brief.evidence) return;
    if (decision === "changes_requested" && !changeNote.trim()) {
      setError(tr("请简要说明需要调整的地方，方便一次性改到位"));
      return;
    }
    setBusy(true);
    setError("");
    try {
      const updated = await api<Message>("POST", `/api/messages/${message.id}/requirement-brief/respond`, {
        decision,
        expected_evidence: brief.evidence,
        note: decision === "changes_requested" ? changeNote.trim() : null,
      });
      onUpdated(updated);
      setRequestingChanges(false);
      setChangeNote("");
      notify(
        updated.requirement_brief?.status === "locked"
          ? tr("全员已确认，此次要求已正式锁定")
          : decision === "confirmed"
            ? tr("已记录你的确认")
            : tr("已提交调整意见"),
        "info",
      );
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const statusText =
    brief.status === "drafting"
      ? tr("提炼草稿中…")
      : brief.status === "draft"
        ? tr("草稿待发出")
        : brief.status === "locked"
          ? tr("已确认锁定")
          : brief.status === "changes_requested"
            ? tr("协作者提出调整")
            : tr("待确认 {done}/{total}", { done: confirmedCount, total: totalReviewers });

  const nextVer = (brief.version || 1) + 1;

  return (
    <div className="req-brief-card">
      <div className="req-brief-head">
        <div className="req-brief-title-wrap">
          <Icon
            name={
              brief.status === "locked"
                ? "lock"
                : brief.status === "changes_requested"
                  ? "alert"
                  : brief.status === "pending_confirmation"
                    ? "users"
                    : "sparkle"
            }
            size={16}
          />
          <span className="req-brief-title">{brief.title || tr("此次要求确认单")}</span>
          <span className="req-brief-ver mono">v{brief.version}</span>
          {brief.status === "locked" && brief.evidence && (
            <span className="muted mono small" title={tr("版本内容锁定指纹：{hash}", { hash: brief.evidence })}>
              #{brief.evidence.slice(0, 8)}
            </span>
          )}
        </div>
        <span className={`req-brief-status s-${brief.status}`}>
          {brief.status === "locked" && <Icon name="check" size={13} />}
          <span>{statusText}</span>
        </span>
      </div>

      {brief.source_messages?.length > 0 && (
        <div className="req-brief-sources-chips">
          <span>{tr("提炼自：")}</span>
          {brief.source_messages.slice(0, 12).map((s) => (
            <button
              key={s.message_id}
              type="button"
              className="req-brief-seq-chip mono"
              onClick={() => onLocate?.(s.seq)}
              title={`${s.speaker}: ${s.excerpt}`}
            >
              #{s.seq}
            </button>
          ))}
          {brief.source_messages.length > 12 && (
            <span>{tr("等 {n} 条", { n: brief.source_messages.length })}</span>
          )}
          {brief.attachment_ids?.length > 0 && (
            <span>· {tr("关联 {n} 个附件", { n: brief.attachment_ids.length })}</span>
          )}
        </div>
      )}

      {editing ? (
        <div className="req-brief-editor">
          {bumping && (
            <div className="muted small">
              {tr("升级为 v{ver} 后，原确认记录会归档保留，协作者需针对新版重新确认。", { ver: nextVer })}
            </div>
          )}
          {bumping && brief.summarizer?.token_id && (
            <div className="req-brief-mode-tabs" role="tablist" aria-label={tr("修订方式")}>
              <button type="button" role="tab" aria-selected={editMode === "agent"} className={editMode === "agent" ? "active" : ""} disabled={busy} onClick={() => setEditMode("agent")}>
                {tr("让智能体修改")}
              </button>
              <button type="button" role="tab" aria-selected={editMode === "manual"} className={editMode === "manual" ? "active" : ""} disabled={busy} onClick={() => setEditMode("manual")}>
                {tr("手动直接整理")}
              </button>
            </div>
          )}
          {editMode === "agent" ? (
            <label className="field">
              <span>{tr("修改意见")}</span>
              <textarea rows={3} maxLength={1000} disabled={busy} value={reviseHint} onChange={(e) => setReviseHint(e.target.value)}
                placeholder={tr("说说哪里需要调整，智能体会整理成新版本草稿供你检查。原有要求会保留为参考。")} />
            </label>
          ) : (
            <>
              <button type="button" className="link-btn small" disabled={busy} onClick={() => setEditDetails(v => !v)}>
                {editDetails ? tr("返回核心要求") : tr("高级编辑：排除项、验收标准与疑问")}
              </button>
              {!editDetails ? <>
                <label className="field">
                  <span>{tr("要求标题")}</span>
                  <input type="text" maxLength={160} disabled={busy} value={title} onChange={(e) => setTitle(e.target.value)} />
                </label>
                <label className="field">
                  <span>{tr("核心目标")}</span>
                  <textarea rows={2} maxLength={2000} disabled={busy} value={objective} onChange={(e) => setObjective(e.target.value)} />
                </label>
                <label className="field">
                  <span>{tr("明确要求（每行一条）")}</span>
                  <textarea rows={4} disabled={busy} value={reqsText} onChange={(e) => setReqsText(e.target.value)} />
                </label>
              </> : <>
                <label className="field">
                  <span>{tr("排除 / 本次不做（每行一条，可选）")}</span>
                  <textarea rows={2} disabled={busy} value={exclsText} onChange={(e) => setExclsText(e.target.value)} />
                </label>
                <label className="field">
                  <span>{tr("交付与验收标准（每行一条，可选）")}</span>
                  <textarea rows={2} disabled={busy} value={delivsText} onChange={(e) => setDelivsText(e.target.value)} />
                </label>
                <label className="field">
                  <span>{tr("待确认疑问（每行一条，可选）")}</span>
                  <textarea rows={2} disabled={busy} value={qsText} onChange={(e) => setQsText(e.target.value)} />
                </label>
              </>}
            </>
          )}
          <div className="req-brief-actions">
            {editMode === "agent" ? (
              <button type="button" className="btn primary small" disabled={busy} onClick={() => void saveEdit(false, true)}>
                <Icon name="sparkle" size={14} /> {busy ? tr("保存中…") : tr("让智能体重新提炼 v{ver}", { ver: nextVer })}
              </button>
            ) : <>
              <button type="button" className="btn primary small" disabled={busy} onClick={() => void saveEdit(true, false)}>
                {busy ? tr("保存中…") : bumping ? tr("发布 v{ver} 并请协作者确认", { ver: nextVer }) : tr("发送给协作者确认")}
              </button>
              {!bumping && (
                <button type="button" className="btn small" disabled={busy} onClick={() => void saveEdit(false, false)}>
                  {tr("仅保存草稿")}
                </button>
              )}
            </>}
            <button
              type="button"
              className="btn small"
              disabled={busy}
              onClick={() => {
                setEditing(false);
                setBumping(false);
                setError("");
              }}
            >
              {tr("取消")}
            </button>
          </div>
        </div>
      ) : brief.status === "drafting" ? (
        <div className="req-brief-drafting-box">
          <div className="row" style={{ gap: 8 }}>
            <span className="live-dot" aria-hidden />
            <span>
              {tr("正在等待「{name}」阅读所选消息并提炼结构化要求草稿…", {
                name: brief.summarizer?.token_name ?? tr("智能体"),
              })}
            </span>
          </div>
          {brief.hint && <div className="muted small">{tr("补充侧重点：{hint}", { hint: brief.hint })}</div>}
          {canEditBrief && (
            <div>
              <button type="button" className="btn small" onClick={() => openEditor(false)}>
                <Icon name="edit" size={13} /> {tr("不等了，手动填写草稿")}
              </button>
            </div>
          )}
        </div>
      ) : (
        <>
          {brief.objective && (
            <div className="req-brief-section">
              <span className="req-brief-sec-label">{tr("核心目标")}</span>
              <div className="req-brief-objective">{brief.objective}</div>
            </div>
          )}
          {brief.requirements?.length > 0 && (
            <div className="req-brief-section">
              <span className="req-brief-sec-label">{tr("明确要求")}</span>
              <ol className="req-brief-list">
                {brief.requirements.map((r, i) => (
                  <li key={i}>{r}</li>
                ))}
              </ol>
            </div>
          )}
          {brief.exclusions?.length > 0 && (
            <div className="req-brief-section">
              <span className="req-brief-sec-label">{tr("排除 / 本次不做")}</span>
              <ul className="req-brief-list">
                {brief.exclusions.map((x, i) => (
                  <li key={i}>{x}</li>
                ))}
              </ul>
            </div>
          )}
          {brief.deliverables?.length > 0 && (
            <div className="req-brief-section">
              <span className="req-brief-sec-label">{tr("交付与验收标准")}</span>
              <ul className="req-brief-list">
                {brief.deliverables.map((d, i) => (
                  <li key={i}>{d}</li>
                ))}
              </ul>
            </div>
          )}
          {brief.open_questions?.length > 0 && (
            <div className="req-brief-section">
              <span className="req-brief-sec-label">{tr("待确认疑问")}</span>
              <ul className="req-brief-list questions">
                {brief.open_questions.map((q, i) => (
                  <li key={i}>{q}</li>
                ))}
              </ul>
            </div>
          )}
        </>
      )}

      {!editing && brief.reviewers?.length > 0 && (
        <div className="req-brief-roster">
          <div className="req-brief-roster-pills">
            {brief.reviewers.map((rv) => {
              const k = reviewerKey(rv);
              const ans = respByKey.get(k);
              const ok = ans?.decision === "confirmed";
              const chg = ans?.decision === "changes_requested";
              return (
                <span
                  key={k}
                  className={`req-brief-rev-pill${ok ? " is-ok" : chg ? " is-chg" : ""}`}
                  title={ans?.at ? formatDateTime(ans.at) : undefined}
                >
                  {ok ? <Icon name="check" size={12} /> : chg ? <Icon name="alert" size={12} /> : null}
                  <span>{rv.kind === "token" ? tr("智能体：{name}", { name: rv.name }) : rv.name}</span>
                  <span>· {ok ? tr("已确认") : chg ? tr("需调整") : tr("待确认")}</span>
                </span>
              );
            })}
          </div>
          {curResponses
            .filter((r) => r.decision === "changes_requested" && r.note)
            .map((r, i) => (
              <div key={i} className="req-brief-note-item">
                <strong>{r.name}: </strong>
                <span>{r.note}</span>
              </div>
            ))}
        </div>
      )}

      {error && (
        <div className="error-text small" role="alert">
          {error}
        </div>
      )}

      {!editing && requestingChanges && (
        <div className="req-brief-change-box">
          <textarea
            rows={2}
            maxLength={1000}
            disabled={busy}
            value={changeNote}
            onChange={(e) => setChangeNote(e.target.value)}
            placeholder={tr("写明需要修改或补充的具体点，方便发起人一次性修订到位…")}
          />
          <div className="row" style={{ gap: 6 }}>
            <button type="button" className="btn primary small" disabled={busy || !changeNote.trim()} onClick={() => void sendDecision("changes_requested")}>
              {busy ? tr("提交中…") : tr("提交调整意见")}
            </button>
            <button
              type="button"
              className="btn small"
              disabled={busy}
              onClick={() => {
                setRequestingChanges(false);
                setError("");
              }}
            >
              {tr("取消")}
            </button>
          </div>
        </div>
      )}

      {!editing && !readOnly && (
        <div className="req-brief-actions">
          {brief.status === "draft" && canEditBrief && (
            <>
              <button type="button" className="btn primary small" disabled={busy} onClick={() => void publishExistingDraft()}>
                {busy ? tr("发送中…") : tr("发送给协作者确认")}
              </button>
              <button type="button" className="btn small" disabled={busy} onClick={() => openEditor(false)}>
                <Icon name="edit" size={13} /> {tr("微调内容")}
              </button>
            </>
          )}

          {(brief.status === "pending_confirmation" || brief.status === "changes_requested") && isDesignatedHumanReviewer && (
            <>
              {myResponse?.decision !== "confirmed" && (
                <button type="button" className="btn primary small" disabled={busy} onClick={() => void sendDecision("confirmed")}>
                  <Icon name="check" size={14} /> {busy ? tr("确认中…") : tr("确认无误")}
                </button>
              )}
              {!requestingChanges && (
                <button type="button" className="btn small" disabled={busy} onClick={() => setRequestingChanges(true)}>
                  {myResponse?.decision === "confirmed" ? tr("改为需调整…") : tr("提出调整…")}
                </button>
              )}
            </>
          )}

          {(brief.status === "pending_confirmation" || brief.status === "changes_requested") && canEditBrief && (
            <button
              type="button"
              className={`btn small${brief.status === "changes_requested" ? " primary" : ""}`}
              disabled={busy}
              onClick={() => openEditor(true)}
            >
              <Icon name="edit" size={13} /> {tr("修订并升级为 v{ver}", { ver: nextVer })}
            </button>
          )}

          {brief.status === "locked" && (
            <>
              {onDispatch && (
                <button type="button" className="btn primary small" onClick={() => onDispatch(message)}>
                  <Icon name="task" size={14} /> {tr("按此要求派单执行")}
                </button>
              )}
              {brief.dispatched_work_item_ids?.map((wid, idx) => (
                <button key={wid} type="button" className="btn small" onClick={() => onOpenWork?.(wid)}>
                  {brief.dispatched_work_item_ids.length > 1
                    ? tr("查看关联任务 #{n}", { n: idx + 1 })
                    : tr("查看关联任务")}
                </button>
              ))}
              {canEditBrief && (
                <button type="button" className="btn small" onClick={() => openEditor(true)}>
                  {tr("变更要求（升为 v{ver} 重审）", { ver: nextVer })}
                </button>
              )}
            </>
          )}
        </div>
      )}

      {brief.history?.length > 0 && (
        <details className="req-brief-history">
          <summary>{tr("查看历史修订版本（{n}）", { n: brief.history.length })}</summary>
          {brief.history.map((h) => (
            <div key={h.version} className="req-brief-history-item">
              <div className="row" style={{ justifyContent: "space-between", gap: 8 }}>
                <strong>
                  v{h.version} · {h.title}
                </strong>
                <span>{formatDateTime(h.archived_at)}</span>
              </div>
              {h.objective && <div style={{ marginTop: 2 }}>{h.objective}</div>}
            </div>
          ))}
        </details>
      )}
    </div>
  );
}

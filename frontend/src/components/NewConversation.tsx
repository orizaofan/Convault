import { KeyboardEvent, useEffect, useLayoutEffect, useRef, useState } from "react";
import { api, ApiToken, Conversation, spaceHash, getActiveSpaceId } from "../api";
import { AgentAvatar, WelcomeAvatar } from "./Agent";
import BreakableName from "./BreakableName";
import { roleSummary } from "./tokenSummary";
import Icon from "./Icon";
import WebClipModal from "./WebClipModal";
import { tr } from "../i18n";
import { uuid } from "../format";
import { useSingleAction } from "../useActionCooldown";
import { requestComposerFocus } from "../uiState";

/** 新建会话 (#/new, optionally #/new?title=…): one name, optional privacy / auto-index / initial agent grants,
 *  then straight into the new conversation with the message box focused. */
export default function NewConversation({
  initialTitle,
  restarted = false,
  canGrantAgents = true,
  backHash,
  onCreated,
}: {
  initialTitle: string;
  restarted?: boolean;
  canGrantAgents?: boolean;
  backHash: string;
  onCreated: () => void;
}) {
  const [title, setTitle] = useState(initialTitle);
  const sharedSpace = !!getActiveSpaceId();
  const [isPrivate, setIsPrivate] = useState(!sharedSpace && restarted);
  const [autoIndex, setAutoIndex] = useState(false);
  const [tokens, setTokens] = useState<ApiToken[]>([]);
  const [tokenError, setTokenError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [grantIds, setGrantIds] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [clipping, setClipping] = useState(false);

  useEffect(() => {
    if (!canGrantAgents || sharedSpace) {
      setTokens([]);
      return;
    }
    setTokenError(false);
    let active = true;
    api<{ items: ApiToken[] }>("GET", "/api/tokens")
      .then((r) => {
        if (active) setTokens(r.items.filter((t) => t.active && !t.all_conversations));
      })
      .catch(() => { if (active) setTokenError(true); });
    return () => {
      active = false;
    };
  }, [canGrantAgents, sharedSpace, attempt]);

  const toggleGrant = (id: string) =>
    setGrantIds((cur) => {
      const next = new Set(cur);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  const explicitIds = [...grantIds].filter((id) => {
    const t = tokens.find((x) => x.id === id);
    return t && (isPrivate || !t.all_but_private);
  });

  const request = useRef<{ payload: string; key: string }>();
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const create = useSingleAction(async () => {
    if (!title.trim() || busy) return;
    setBusy(true);
    setError("");
    try {
      const route = window.location.hash;
      const space = getActiveSpaceId();
      const fields = {
        title,
        private: isPrivate,
        auto_index: autoIndex,
        grant_token_ids: explicitIds.sort(),
      };
      const payload = JSON.stringify(fields);
      if (request.current?.payload !== payload) request.current = { payload, key: uuid() };
      const c = await api<Conversation>("POST", "/api/conversations", {
        ...fields, client_request_id: request.current.key,
      });
      request.current = undefined;
      if (getActiveSpaceId() !== space) return;
      onCreated();
      if (!mounted.current || window.location.hash !== route) return;
      requestComposerFocus();
      window.location.hash = spaceHash(`#/c/${c.id}`);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  });

  function onKey(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key !== "Escape" || e.nativeEvent.isComposing) return;
    e.preventDefault();
    window.location.hash = backHash;
  }

  return (
    <div className="new-page">
      <header className="new-page-head">
        <a className="mobile-back icon-btn" href={backHash} aria-label={tr("返回")}>
          <Icon name="back" />
        </a>
      </header>
      <form className="new-page-body" onSubmit={e => { e.preventDefault(); void create(); }}>
        <WelcomeAvatar size={58} />
        <h2>{tr("新建会话")}</h2>
        {restarted && <p role="status" className="notice small">{tr("上次的新建表单已关闭。请重新填写名称，并核对私密和授权设置。")}</p>}
        <input
          className="new-conv-title"
          autoFocus
          placeholder={tr("会话名称，如：客户A 合同资料")}
          aria-label={tr("新会话名称")}
          disabled={busy}
          value={title}
          maxLength={300}
          enterKeyHint="go"
          onChange={(e) => setTitle(e.target.value)}
          onKeyDown={onKey}
        />
        <div className="new-conv-options">
          <div className="new-conv-card">
            <label className="new-conv-toggle switch-row">
              <span className="new-conv-toggle-text">
                <span className="new-conv-toggle-title">{tr("新文件自动提取内容索引")}</span>
                <span className="muted small">{tr("PDF、Office 文档与图片文字识别")}</span>
              </span>
              <input type="checkbox" disabled={busy} checked={autoIndex} onChange={(e) => setAutoIndex(e.target.checked)} />
            </label>
            {!sharedSpace && <label className="new-conv-toggle switch-row">
              <span className="new-conv-toggle-text">
                <span className="new-conv-toggle-title">{tr("设为私密会话")}</span>
                <span className="muted small">{tr("仅单独授权的智能体可访问")}</span>
              </span>
              <input type="checkbox" disabled={busy} checked={isPrivate} onChange={(e) => setIsPrivate(e.target.checked)} />
            </label>}
            {tokenError && <p className="small" role="alert">{tr("暂时无法核对智能体访问范围。")}{" "}
              <button type="button" className="link-btn" onClick={() => setAttempt(v => v + 1)}>{tr("重试")}</button>
            </p>}
            {tokens.length > 0 && (
              <details className="new-conv-agents">
                <summary>
                  <span>{tr("同时授权给智能体")}</span>
                  {explicitIds.length > 0 && <span className="pill type-message">{tr("已选 {n} 个", { n: explicitIds.length })}</span>}
                </summary>
                <div className="new-conv-agent-list">
                  {tokens.map((t) => {
                    const autoIncluded = t.all_but_private && !isPrivate;
                    const checked = autoIncluded || grantIds.has(t.id);
                    const scope = autoIncluded ? tr("已默认包含非私密会话") : roleSummary(t);
                    return (
                      <label key={t.id} className={`new-conv-agent-row${autoIncluded ? " auto" : ""}`}>
                        <input
                          type="checkbox"
                          aria-label={`${t.name} ${scope}`}
                          checked={checked}
                          disabled={busy || autoIncluded}
                          onChange={() => toggleGrant(t.id)}
                        />
                        <AgentAvatar seed={t.id} size={26} />
                        <span className="new-conv-agent-meta">
                          <span className="new-conv-agent-name"><BreakableName name={t.name} /></span>
                          <span className="muted small new-conv-agent-sub">{scope}</span>
                        </span>
                      </label>
                    );
                  })}
                </div>
              </details>
            )}
          </div>
        </div>
        {busy && <p className="muted small" role="status">{tr("离开页面后，会话仍会继续创建。")}</p>}
        {error && (
          <div className="error-text small" role="alert">{tr("创建失败：{error}", { error })}</div>
        )}
        <div className="row">
          <button className="btn primary" disabled={!title.trim() || busy}>
            {busy ? tr("创建中…") : tr("创建")}
          </button>
          <button type="button" className="btn" disabled={busy} onClick={() => setClipping(true)}>
            <Icon name="globe" size={15} />
            {tr("剪藏网页")}
          </button>
          <a className="btn ghost" href={backHash}>{busy ? tr("离开页面") : tr("取消")}</a>
        </div>
      </form>
      {clipping && (
        <WebClipModal
          defaultPrivate={isPrivate}
          defaultAutoIndex={autoIndex}
          onClose={() => setClipping(false)}
          onClipped={(res) => {
            setClipping(false);
            onCreated();
            window.location.hash = spaceHash(`#/c/${res.conversation_id}`);
          }}
        />
      )}
    </div>
  );
}

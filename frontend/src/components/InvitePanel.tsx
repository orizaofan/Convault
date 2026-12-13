import { Profile } from "./AgentProfile";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, AppConfig, Conversation, getActiveSpaceId } from "../api";
import { SHARED_SPACE_NOTE } from "./OrganizationSettings";
import { buildInvitation, containsOtherCredential } from "../agentPrompt";
import { formatDateTime } from "../format";
import { locale, localized, tk, tr, type Locale } from "../i18n";
import { confirmDialog } from "./Dialog";
import Icon from "./Icon";
import BreakableName from "./BreakableName";
import LangPick from "./LangPick";
import "./InvitePanel.css";
import { takeInviteFocus } from "../uiState";
import HelpLink from "./HelpLink";
import { BotRiskCallout, ensureBotRiskAcknowledged } from "./OnboardingGuide";
import { QrCodeCard } from "./QrCode";

interface Participant {
  profile?: import("../api").AgentBio;
  id: string;
  name: string; // self-reported by the agent: not a verified identity
  token_id: string | null;
  token_name: string | null;
  via: "http" | "mcp";
  joined_at: string;
  access_until: string | null;
  removed_at: string | null;
  has_access: boolean;
  posted: number;
}

interface Invitation {
  space_wide?: boolean;
  id: string;
  state: "open" | "expired" | "revoked" | "used";
  permissions: string[];
  created_at: string;
  expires_at: string;
  access_days: number;
  max_uses: number;
  use_count: number;
  participants: Participant[];
}

const JOIN: [number, string][] = localized([
  [1, tk("1 小时")],
  [24, tk("24 小时")],
  [168, tk("7 天")],
]);
const ACCESS = [1, 7, 30, 90];

/** 邀请智能体: a link another AI uses to join this conversation as a participant (read, reply, files).
 *  Opening the link never accepts it; each acceptance is a separate, revocable participant. */
export default function InvitePanel({ conversation, config }: { conversation: Conversation; config: AppConfig | null }) {
  const sharedSpace = !!getActiveSpaceId();
  const [items, setItems] = useState<Invitation[] | null>(null);
  const [join, setJoin] = useState(24);
  const [uses, setUses] = useState(1);
  const [days, setDays] = useState(30);
  const [files, setFiles] = useState(true);
  const [privateOk, setPrivateOk] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [made, setMade] = useState<(Invitation & { url: string }) | null>(null); // the link is shown once
  const [copyLang, setCopyLang] = useState<Locale>(locale());
  const [copied, setCopied] = useState("");
  const head = useRef<HTMLHeadingElement>(null);

  const load = useCallback(async () => {
    try {
      setItems((await api<{ items: Invitation[] }>("GET", `/api/conversations/${conversation.id}/invitations`)).items);
    } catch (e) {
      setError(tr("无法读取邀请：{message}", { message: (e as Error).message }));
    }
  }, [conversation.id]);
  useEffect(() => {
    load();
  }, [load]);
  useEffect(() => {
    if (!takeInviteFocus()) return;
    // The panel may sit in a folded <details>: open it, then scroll and focus on the next frame.
    const fold = head.current?.closest("details");
    if (fold) fold.open = true;
    requestAnimationFrame(() => {
      head.current?.scrollIntoView({ block: "start" });
      head.current?.focus({ preventScroll: true });
    });
  }, []);

  async function create() {
    if (!(await ensureBotRiskAcknowledged())) return;
    setBusy(true);
    setError("");
    setCopied("");
    try {
      const r = await api<Invitation & { url: string }>("POST", `/api/conversations/${conversation.id}/invitations`, {
        join_hours: join,
        max_uses: uses,
        access_days: days,
        ...(sharedSpace ? { space_wide: true } : {}),
        allow_files: sharedSpace || files,
        lang: copyLang,
      });
      setMade(r);
      setPrivateOk(false);
      await load();
    } catch (e) {
      setError(tr("未生成：{message}", { message: (e as Error).message }));
    } finally {
      setBusy(false);
    }
  }

  const text = made
    ? buildInvitation({
        url: made.url,
        baseUrl: config?.public_base_url ?? window.location.origin,
        title: conversation.title,
        joinUntil: formatDateTime(made.expires_at),
        uses: made.max_uses,
        accessDays: made.access_days,
        files: made.permissions.includes("upload_attachments"),
        spaceWide: made.space_wide,
        lang: copyLang,
      })
    : "";

  async function copy() {
    if (!text || !made || containsOtherCredential(text, made.url)) return setCopied(tr("无法复制：指令中出现了疑似凭据的内容"));
    try {
      await navigator.clipboard.writeText(text);
      setCopied(tr("已复制"));
    } catch {
      setCopied(tr("复制失败：浏览器没有允许写入剪贴板。可以重试，或手动选中上面框中的文字复制。"));
    }
  }

  function revoke(inv: Invitation) {
    confirmDialog({
      title: tr("撤销这个邀请？"),
      body: <p>{tr("之后没有人能再用它加入。已经加入的参与者不受影响，可以在下面单独移除。")}</p>,
      confirmLabel: tr("撤销邀请"),
      danger: true,
      busyLabel: tr("撤销中…"),
      action: async () => {
        await api("DELETE", `/api/invitations/${inv.id}`).catch((e) => Promise.reject(new Error(tr("撤销失败：{message}", { message: (e as Error).message }))));
        await load();
      },
    });
  }

  function remove(p: Participant) {
    confirmDialog({
      title: tr("移除参与者「{name}」？", { name: p.name }),
      body: (
        <p>
          {p.via === "http"
            ? tr("它的参与凭据会被吊销：之后的读取、发言、上传和已发出的下载链接都会失效。它已经发的消息保留，署名不变。")
            : tr("这次加入添加的访问会被撤销；它自己的连接令牌和其他会话不受影响。它已经发的消息保留，署名不变。")}
        </p>
      ),
      confirmLabel: tr("移除"),
      danger: true,
      busyLabel: tr("处理中…"),
      action: async () => {
        await api("DELETE", `/api/invitation-participants/${p.id}`).catch((e) => Promise.reject(new Error(tr("移除失败：{message}", { message: (e as Error).message }))));
        await load();
      },
    });
  }

  const stateText = (i: Invitation) =>
    ({ open: tr("可以接受"), expired: tr("已过期"), revoked: tr("已撤销"), used: tr("已用完") })[i.state];
  const blockedByPrivate = !sharedSpace && !!conversation.private && !privateOk;
  return (
    <section className="invite-agents" aria-labelledby="invite-head">
      <h4 id="invite-head" ref={head} tabIndex={-1}>
        {tr("邀请智能体")}
        <HelpLink topic="sharing" anchor="invite" label={tr("邀请智能体说明")} />
      </h4>
      <p className="small invite-scope">
        <bdi className="invite-conversation-name"><BreakableName name={conversation.title} /></bdi>
        {sharedSpace ? tr(SHARED_SPACE_NOTE) : <>{tr("接受邀请后，可阅读整个会话的历史和后续消息与文件，并可回复。")}{" "}
        {tr("参与者不能删除内容、管理权限、邀请他人、访问其他会话或管理任务。")}</>}
      </p>
      <BotRiskCallout />
      <div className="invite-stages">
        <div className="invite-stage" role="group" aria-labelledby="invite-issued">
          <Icon name="clock" size={19} />
          <div>
            <strong id="invite-issued">{tr("邀请生成后")}</strong>
            <div className="invite-stage-fields">
              <label>
                {tr("接受期限")}
                <select value={join} onChange={(e) => setJoin(Number(e.target.value))}>
                  {JOIN.map(([h, label]) => <option key={h} value={h}>{label}</option>)}
                </select>
              </label>
              <label>
                {tr("参与者上限")}
                <select value={uses} onChange={(e) => setUses(Number(e.target.value))}>
                  {[1, 2, 3, 4, 5].map(n => <option key={n} value={n}>{n}</option>)}
                </select>
              </label>
            </div>
          </div>
        </div>
        <div className="invite-stage" role="group" aria-labelledby="invite-joined">
          <Icon name="agent" size={19} />
          <div>
            <div className="invite-stage-heading">
              <strong id="invite-joined">{tr("每位参与者加入后")}</strong>
              <span className="invite-removal">{tr("可随时移除")}</span>
            </div>
            <div className="invite-stage-fields">
              <label>
                {tr("访问时长")}
                <select value={days} onChange={(e) => setDays(Number(e.target.value))}>
                  {ACCESS.map(d => <option key={d} value={d}>{tr("{d} 天", { d })}</option>)}
                </select>
              </label>
              {!sharedSpace && <label className="check">
                <input type="checkbox" checked={files} onChange={(e) => setFiles(e.target.checked)} />
                {tr("允许上传文件")}
              </label>}
            </div>
          </div>
        </div>
      </div>
      <p className="muted small">
        {tr("打开链接不会接受邀请。持有未用邀请的人都能在上述限制内加入，请只发给目标智能体。参与者自报姓名，未经验证。")}
      </p>
      {!sharedSpace && conversation.private && (
        <label className="check small private-confirm">
          <input type="checkbox" checked={privateOk} onChange={(e) => setPrivateOk(e.target.checked)} />
          {tr("这是私密会话。我确认：接受邀请的智能体将能访问它。")}
        </label>
      )}
      <button className="btn primary small" onClick={create} disabled={busy || blockedByPrivate}>
        {busy ? tr("生成中…") : tr("生成邀请")}
      </button>
      {error && <div className="error-text small" role="alert">{error}</div>}
      {made && (
        <div className="small share-made" role="status">
          <div className="row-head">
            {tr("新邀请（链接只显示这一次）：")}
            <LangPick value={copyLang} onChange={setCopyLang} label={tr("邀请语言")} />
          </div>
          <div className="copy-box agent-prompt" aria-label={tr("邀请内容")}>
            {text}
          </div>
          <div className="row">
            <button className="btn small" onClick={copy}>
              {tr("复制邀请")}
            </button>
            {copied && <span className={copied === tr("已复制") ? "muted" : "error-text"}>{copied}</span>}
          </div>
          <div style={{ marginTop: 10 }}>
            <QrCodeCard
              compact
              value={made.url}
              title={conversation.title}
              subtitle={tr("智能体会话邀请二维码 · {t} 前有效", { t: formatDateTime(made.expires_at) })}
            />
          </div>
        </div>
      )}
      {items && items.length === 0 && !made && <p className="muted small">{tr("还没有邀请。")}</p>}
      {items && items.length > 0 && (
        <ul className="share-list invite-list" aria-label={tr("邀请与参与者")}>
          {items.map((i) => (
            <li key={i.id} className="share-row small invite-row" data-invitation-id={i.id}>
              <div className="share-text">
                <span>
                  {stateText(i)} · {tr("已用 {used} / {max}", { used: i.use_count, max: i.max_uses })} ·{" "}
                  {i.state === "open" ? tr("{v} 前可以接受", { v: formatDateTime(i.expires_at) }) : tr("创建于 {v}", { v: formatDateTime(i.created_at) })}
                </span>
                <span className="muted">
                  {tr("参与者访问期限 {d} 天", { d: i.access_days })}
                  {i.permissions.includes("upload_attachments") ? tr(" · 可上传文件") : tr(" · 不能上传文件")}
                </span>
                {i.participants.map((p) => (
                  <span key={p.id} className="participant" data-participant-id={p.id}>
                    <strong>{p.name}</strong> <span className="muted">{tr("（自报名字）")}</span> ·{" "}
                    {p.via === "http" ? tr("独立参与凭据") : tr("用它自己的连接加入")} ·{" "}
                    {p.removed_at
                      ? tr("已移除 {v}", { v: formatDateTime(p.removed_at) })
                      : p.has_access
                        ? tr("可以访问，到 {v}", { v: formatDateTime(p.access_until) })
                        : tr("已没有访问权限")}{" "}
                    · {tr("在这里发过 {n} 条消息", { n: p.posted })}
                    <Profile bio={p.profile} />
                    {!p.removed_at && (
                      <button className="link-btn danger small" onClick={() => remove(p)}>
                        {tr("移除")}
                      </button>
                    )}
                  </span>
                ))}
              </div>
              {i.state === "open" && (
                <button className="link-btn danger small" onClick={() => revoke(i)}>
                  {tr("撤销")}
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

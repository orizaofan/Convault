import { useCallback, useEffect, useState } from "react";
import { api, AppConfig, Conversation } from "../api";
import { formatDateTime } from "../format";
import { confirmDialog } from "./Dialog";
import { localized, tk, tr } from "../i18n";

export interface IngestStreamInfo {
  id: string;
  conversation_id: string;
  name: string;
  default_provider: string;
  bound_chat_id?: string | null;
  token_prefix: string;
  state: "active" | "expired" | "revoked";
  cursor: string | null;
  cursor_version: number;
  cursor_updated_at: string | null;
  ingested_messages: number;
  ingested_attachments: number;
  last_ingested_at: string | null;
  created_at: string;
  expires_at: string | null;
  revoked_at: string | null;
}

const PROVIDERS: [string, string][] = localized([
  ["wecom", tk("企业微信 (wecom)")],
  ["wechat", tk("微信 (wechat)")],
  ["feishu", tk("飞书 (feishu)")],
  ["dingtalk", tk("钉钉 (dingtalk)")],
  ["custom", tk("自定义数据源 (custom)")],
]);

const EXPIRY_OPTIONS: [number, string][] = localized([
  [0, tk("长期有效（推荐守护进程）")],
  [30, tk("30 天")],
  [90, tk("90 天")],
  [365, tk("365 天")],
]);

function buildPythonSnippet(baseUrl: string, conversationId: string, provider: string): string {
  const base = baseUrl.replace(/\/$/, "");
  return [
    "import hashlib, os, pathlib, requests",
    "",
    `BASE = ${JSON.stringify(`${base}/api/conversations/${conversationId}/ingest`)}`,
    'HEADERS = {"Authorization": f"Bearer {os.environ[\'CONVAULT_INGEST_KEY\']}"}',
    "",
    `# 1. ${tr("启动时读取上次提交的消费位点（类似 Kafka offset / 企微 seq）")}`,
    'state_response = requests.get(f"{BASE}/state", headers=HEADERS, timeout=15)',
    "state_response.raise_for_status()",
    "state = state_response.json()",
    `cursor = state["cursor"]  # ${tr("None 表示首次同步")}`,
    'cursor_version = state["cursor_version"]',
    "",
    "def upload_file(path: str, idem_key: str) -> str:",
    "    p = pathlib.Path(path)",
    "    raw = p.read_bytes()",
    "    sha = hashlib.sha256(raw).hexdigest()",
    '    r = requests.post(f"{BASE}/files/reuse", headers=HEADERS, json={',
    '        "sha256": sha, "size_bytes": len(raw), "filename": p.name, "idempotency_key": idem_key,',
    "    }, timeout=30).json()",
    '    if r.get("reused"):',
    '        return r["attachment_id"]',
    '    up = requests.post(f"{BASE}/files", headers=HEADERS, params={',
    '        "filename": p.name, "sha256": sha, "idempotency_key": idem_key,',
    "    }, data=raw, timeout=120)",
    "    up.raise_for_status()",
    '    return up.json()["attachment_id"]',
    "",
    `# 2. ${tr("先在你的 Bot 侧过滤水贴与闲聊，再批量幂等写入并推进 cursor（超频灌水返回 429）")}`,
    'resp = requests.post(f"{BASE}/messages", headers=HEADERS, json={',
    `    "provider": ${JSON.stringify(provider)},`,
    '    "external_chat_id": "wr_group_001",',
    '    "cursor": "108510",',
    '    "expected_cursor_version": cursor_version,',
    '    "messages": [',
    "        {",
    '            "external_message_id": "msg_108510",',
    '            "sent_at": "2026-12-06T15:30:00+08:00",',
    '            "sender": {"id": "user_01", "name": "Alice"},',
    `            "text": ${JSON.stringify(tr("同步过来的群聊记录与文件"))},`,
    '            "attachment_ids": [],',
    "        }",
    "    ],",
    "}, timeout=30)",
    '# On HTTP 409, reload /state and resume from that cursor; do not resubmit a stale batch with a new version.',
    "resp.raise_for_status()",
    'cursor, cursor_version = resp.json()["cursor"], resp.json()["cursor_version"]',
  ].join("\n");
}

export default function IngestStreams({
  conversation,
  config,
}: {
  conversation: Conversation;
  config: AppConfig | null;
}) {
  const [items, setItems] = useState<IngestStreamInfo[] | null>(null);
  const [canManage, setCanManage] = useState(true);
  const [name, setName] = useState("");
  const [provider, setProvider] = useState("wecom");
  const [days, setDays] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [created, setCreated] = useState<(IngestStreamInfo & { token: string }) | null>(null);
  const [copiedKey, setCopiedKey] = useState("");
  const [copiedCode, setCopiedCode] = useState("");

  const load = useCallback(async () => {
    try {
      const r = await api<{ items: IngestStreamInfo[]; can_manage?: boolean }>(
        "GET",
        `/api/conversations/${conversation.id}/ingest-streams`,
      );
      setItems(r.items);
      if (typeof r.can_manage === "boolean") setCanManage(r.can_manage);
    } catch (e) {
      setError(tr("无法读取外部接入列表：{message}", { message: (e as Error).message }));
    }
  }, [conversation.id]);

  useEffect(() => {
    setCreated(null);
    setCopiedKey("");
    setCopiedCode("");
    void load();
  }, [load]);

  async function create() {
    const trimmed = name.trim() || tr("企业微信同步");
    setBusy(true);
    setError("");
    setCopiedKey("");
    try {
      const r = await api<IngestStreamInfo & { token: string }>(
        "POST",
        `/api/conversations/${conversation.id}/ingest-streams`,
        {
          name: trimmed,
          default_provider: provider,
          expires_in_days: days > 0 ? days : null,
        },
      );
      setCreated(r);
      setName("");
      await load();
    } catch (e) {
      setError(tr("创建失败：{message}", { message: (e as Error).message }));
    } finally {
      setBusy(false);
    }
  }

  async function copyText(val: string, kind: "key" | "code") {
    try {
      await navigator.clipboard.writeText(val);
      if (kind === "key") setCopiedKey(tr("已复制"));
      else setCopiedCode(tr("已复制"));
    } catch {
      const msg = tr("复制失败：请手动选中上方内容复制。");
      if (kind === "key") setCopiedKey(msg);
      else setCopiedCode(msg);
    }
  }

  function revoke(s: IngestStreamInfo) {
    confirmDialog({
      title: tr("吊销外部接入密钥「{name}」？", { name: s.name }),
      body: (
        <p>
          {tr("吊销后使用该密钥的同步程序将立即无法写入新消息和文件；此前已同步进此会话的历史记录与附件完整保留。")}
        </p>
      ),
      confirmLabel: tr("确认吊销"),
      danger: true,
      busyLabel: tr("吊销中…"),
      action: async () => {
        try {
          await api("DELETE", `/api/conversations/${conversation.id}/ingest-streams/${s.id}`);
        } catch (e) {
          throw new Error(tr("吊销失败：{message}", { message: (e as Error).message }));
        }
        if (created?.id === s.id) setCreated(null);
        await load();
      },
    });
  }

  const active = items?.filter((s) => s.state === "active") ?? [];
  const ended = items?.filter((s) => s.state !== "active") ?? [];
  const baseUrl = config?.public_base_url || window.location.origin;
  const snippetProvider = created?.default_provider || active[0]?.default_provider || provider;
  const pythonSnippet = buildPythonSnippet(baseUrl, conversation.id, snippetProvider);

  const renderRow = (s: IngestStreamInfo) => (
    <>
      <span>
        <strong>{s.name}</strong> <span className="pill">{s.default_provider}</span>{" "}
        <span className="mono muted">{s.token_prefix}…</span>
      </span>
      <span className="muted">
        {tr("已同步 {msg} 条消息 · {att} 个附件", { msg: s.ingested_messages, att: s.ingested_attachments })}
        {s.cursor ? ` · ${tr("位点 {cursor}", { cursor: s.cursor })}` : ""}
        {s.bound_chat_id ? ` · ${tr("锁定群 {chat}", { chat: s.bound_chat_id })}` : ""}
      </span>
      <span className="muted">
        {s.state === "active"
          ? s.expires_at
            ? tr("到期 {v}", { v: formatDateTime(s.expires_at) })
            : tr("长期有效")
          : s.state === "revoked"
            ? tr("已吊销 {v}", { v: formatDateTime(s.revoked_at) })
            : tr("已过期 {v}", { v: formatDateTime(s.expires_at) })}
        {s.last_ingested_at ? ` · ${tr("最近写入 {v}", { v: formatDateTime(s.last_ingested_at) })}` : ""}
      </span>
    </>
  );

  return (
    <section className="ingest-streams" aria-label={tr("外部消息流接入")}>
      <p className="muted small">
        {tr("为此会话签发只写接入密钥（cvk_…），按位点（cursor）幂等同步经你的 Bot 筛选后的高价值记录与文件。每条流锁定单一外部群并限制写入频率（429），严禁将未筛选群聊全量倾倒进来。")}
      </p>

      {canManage && !conversation.archived && (
        <div className="share-form-card">
          <input
            className="share-note-input"
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={120}
            placeholder={tr("接入流名称（例如：企微客户群同步）")}
            aria-label={tr("接入流名称")}
          />
          <div className="share-form">
            <label className="small">
              {tr("默认来源标识")}
              <select value={provider} onChange={(e) => setProvider(e.target.value)} aria-label={tr("默认来源标识")}>
                {PROVIDERS.map(([val, label]) => (
                  <option key={val} value={val}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
            <label className="small">
              {tr("有效期")}
              <select value={days} onChange={(e) => setDays(Number(e.target.value))} aria-label={tr("接入密钥有效期")}>
                {EXPIRY_OPTIONS.map(([d, label]) => (
                  <option key={d} value={d}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <div className="share-form-actions">
            <button className="btn primary small" onClick={create} disabled={busy}>
              {busy ? tr("创建中…") : tr("创建会话接入密钥")}
            </button>
          </div>
        </div>
      )}

      {error && (
        <div className="error-text small" role="alert">
          {error}
        </div>
      )}

      {created && (
        <div className="small share-made" role="status">
          <div>
            {tr("新接入密钥「{name}」（只显示这一次，请存入同步程序的环境变量 CONVAULT_INGEST_KEY）：", {
              name: created.name,
            })}
          </div>
          <div className="copy-box mono">{created.token}</div>
          <div className="row">
            <button className="btn primary small" onClick={() => copyText(created.token, "key")}>
              {tr("复制密钥")}
            </button>
            {copiedKey && <span className={copiedKey === tr("已复制") ? "muted" : "error-text"}>{copiedKey}</span>}
          </div>
        </div>
      )}

      {active.length > 0 && (
        <ul className="share-list" aria-label={tr("有效的外部接入流")}>
          {active.map((s) => (
            <li key={s.id} className="share-row small" data-ingest-id={s.id}>
              <span className="share-text">{renderRow(s)}</span>
              {canManage && (
                <button className="link-btn danger small" onClick={() => revoke(s)}>
                  {tr("吊销")}
                </button>
              )}
            </li>
          ))}
        </ul>
      )}

      {items && active.length === 0 && !created && (
        <p className="muted small">{tr("目前没有为此会话配置外部消息流接入。")}</p>
      )}

      {(active.length > 0 || created) && (
        <details className="panel-fold" open={Boolean(created)}>
          <summary>{tr("Python 消费同步示例（位点续传 + 文件秒传 + 批量幂等）")}</summary>
          <pre className="copy-box mono small" style={{ whiteSpace: "pre-wrap", maxHeight: 240, overflowY: "auto" }}>
            {pythonSnippet}
          </pre>
          <div className="row" style={{ marginTop: 6 }}>
            <button className="btn small" onClick={() => copyText(pythonSnippet, "code")}>
              {tr("复制同步代码模板")}
            </button>
            {copiedCode && <span className={copiedCode === tr("已复制") ? "muted" : "error-text"}>{copiedCode}</span>}
          </div>
        </details>
      )}

      {ended.length > 0 && (
        <details className="panel-fold">
          <summary>{tr("已失效（{n}）", { n: ended.length })}</summary>
          <ul className="share-list">
            {ended.map((s) => (
              <li key={s.id} className="share-row small">
                <span className="share-text">{renderRow(s)}</span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}

import { Fragment, useState } from "react";
import type { ApiToken, AppConfig } from "../api";
import { formatDateTime } from "../format";
import { tr } from "../i18n";
import { ago } from "./Agent";
import { notify } from "./Dialog";
import Icon from "./Icon";

async function copy(value: string) {
  try {
    await navigator.clipboard.writeText(value);
    notify(tr("已复制"), "info");
  } catch { notify(tr("浏览器未允许访问剪贴板，请手动选中复制。")); }
}

function verificationPrompt(id: string) {
  return tr("仅在本连接调用一次 whoami({})，核对 connection_id 应为 {id}。不读会话、不领任务、不输出密钥。若不一致、返回 401 或工具不可用，停止并说明原因，不尝试其他连接或密钥。", { id });
}

function connectionURL(config: AppConfig | null) {
  try {
    const url = new URL(config?.mcp_url || "/mcp", location.origin);
    if (["http:", "https:"].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash) return url;
  } catch { /* Invalid operator setting. */ }
}

function skillPrompt(config: AppConfig | null) {
  const url = connectionURL(config);
  if (!url || !url.pathname.endsWith("/mcp")) return "";
  const pins = (config?.agent_skills ?? [])
    .filter(s => ["convault-work", "convault-review"].includes(s.name) && /^[a-f0-9]{64}$/.test(s.sha256))
    .map(s => [s.name, "v" + s.sha256.slice(0, 12), new URL("agent/skills/" + s.name + "/SKILL.md", url).href,
      "convault://skills/" + s.name, "SHA-256 " + s.sha256].join("  "));
  if (!pins.length) return "";
  return [
    tr("自检通过后，请为当前智能体安装以下 Skill。仅从列出的地址匿名下载原文，不传密钥、不跟随重定向，或读取本连接的同名 MCP 资源。逐份核对原始字节的 SHA-256 和名称，校验不符立即停止。"),
    ...pins,
    tr("优先使用客户端原生安装方式。仅向当前智能体专用或明确授权的工作区技能目录写入 <名称>/SKILL.md，保持原文并回读校验。不要写全局目录、业务仓库或跟随符号链接。同版复用，不同版提示更新，保留现有文件。无权限、目录不明确或无法校验时不写盘，按需读取本连接的 MCP 资源。本轮直接阅读适用的指导，分别报告版本、安装和读取状态。不要领取或执行任务。"),
  ].join("\n");
}

/** One line says whether the client has ever connected; the individual checks fold away once it has. */
export function BotCheck({ config, token, refresh, loading, expanded = false }: { config: AppConfig | null; token: ApiToken; refresh: () => void; loading: boolean; expanded?: boolean }) {
  const skills = skillPrompt(config);
  const scoped = token.space_wide || token.all_conversations || token.all_but_private || token.conversations.length > 0;
  const connected = token.active && !!token.last_mcp_success_at;
  const canRead = token.active && scoped && token.permissions.includes("read");
  const executes = token.active && token.permissions.includes("execute_work");
  const checks: [string, string, boolean][] = [
    [tr("令牌状态"), token.active ? tr("有效") : tr("不可用"), token.active],
    [tr("MCP 最近成功调用"), token.last_mcp_success_at ? formatDateTime(token.last_mcp_success_at) : tr("暂无记录，请调用 whoami"), !!token.last_mcp_success_at],
    [tr("会话读取"), canRead ? tr("按授权范围读取") : tr("尚无读取范围"), canRead],
    [tr("任务执行"), executes ? tr("已授权执行") : tr("未开放"), executes],
  ];
  return <details className="bot-check" open={expanded || !connected}>
    <summary>
      <span className={`bot-check-dot${connected ? " ok" : ""}`} aria-hidden="true" />
      <strong>{tr("接入自检")}</strong>
      <span className="muted">{connected ? tr("曾成功接入 · {v}", { v: ago(token.last_mcp_success_at) }) : tr("还没有成功接入")}</span>
    </summary>
    <dl className="token-facts">
      {checks.map(([label, value, ok]) => <Fragment key={label}>
        <dt>{label}</dt>
        <dd className={ok ? "" : "muted"}>{ok && <Icon name="check" size={13} />}<span>{value}</span></dd>
      </Fragment>)}
    </dl>
    <div className="bot-check-foot">
      {token.active && !connected && <button type="button" className="btn small" onClick={() => copy(verificationPrompt(token.id))}>
        {tr("复制自检指令")}
      </button>}
      {token.active && skills && <button type="button" className="btn small"
        onClick={() => copy(verificationPrompt(token.id) + "\n" + skills)}>
        {tr("复制 Skill 安装指令")}
      </button>}
      <button type="button" className="btn small" onClick={refresh} disabled={loading}>{tr("刷新自检")}</button>
      <span className="muted small">{tr("只看已有记录，不代表当前在线。")}</span>
    </div>
  </details>;
}

export function BotConnect({ config, secret, id }: { config: AppConfig | null; secret: string; id: string }) {
  const [client, setClient] = useState("prompt");
  const target = connectionURL(config);
  if (!target) {
    return <section className="bot-connect">
      <p role="alert">{tr("MCP 地址无效，请联系管理员检查服务地址。")}</p>
      <details><summary>{tr("手动查看密钥")}</summary><code className="copy-box mono">{secret}</code></details>
    </section>;
  }
  const url = target.href;
  // Only public connection IDs enter the templates. A name can be duplicated, edited or untrusted.
  const suffix = id.replace(/^tok_/, "");
  const server = "convault_" + suffix.slice(-16);
  const variable = "CONVAULT_TOKEN_" + suffix.toUpperCase();
  const skills = skillPrompt(config);
  const prompt = tr("请只为当前智能体添加 Streamable HTTP MCP 连接 {server}，地址为 {url}，请求头 X-Convault-Identity 设为 {id}。用此连接的私有凭据库提供 Bearer 密钥。若客户端只支持环境变量，仅向该智能体进程注入 {variable}。不要写入全局环境变量、Shell 启动文件或共享配置。遇到同名配置先停止，不覆盖。缺少密钥时请我在客户端本地填写，勿在聊天中索取或显示密钥。", { server, url, id, variable }) +
    "\n" + tr("如需重载，仅刷新本连接。不能刷新时说明待重载，重载后再做以下步骤。") +
    "\n" + verificationPrompt(id) + (skills ? "\n" + skills : "");
  const headers = { Authorization: "Bearer <LOCAL_SECRET>", "X-Convault-Identity": id };
  const templates: Record<string, string> = {
    prompt,
    openclaw: "OpenClaw · " + prompt,
    codex: '[mcp_servers.' + server + ']\nurl = ' + JSON.stringify(url) +
      '\nbearer_token_env_var = "' + variable + '"\nhttp_headers = { "X-Convault-Identity" = "' + id + '" }',
    claude: JSON.stringify({ mcpServers: { [server]: { type: "http", url, headers } } }, null, 2),
    json: JSON.stringify({ mcpServers: { [server]: { url, headers } } }, null, 2),
  };
  return <section className="bot-connect">
    <ol className="connect-steps">
      <li>
        <h4>{tr("保存密钥")}</h4>
        <p className="muted small">{tr("只在受信任的客户端保存密钥。不要把密钥发到聊天里。")}</p>
        <button type="button" className="btn small" onClick={() => copy(secret)}>{tr("复制令牌")}</button>
        <details><summary>{tr("手动查看密钥")}</summary><code className="copy-box mono">{secret}</code></details>
      </li>
      <li>
        <h4>{tr("配置客户端")}</h4>
        <label className="field"><span>{tr("接入方式")}</span>
          <select value={client} onChange={e => setClient(e.target.value)}>
            <option value="prompt">{tr("交给智能体配置")}</option>
            <option value="openclaw">OpenClaw · {tr("交给智能体配置")}</option>
            <option value="codex">Codex · config.toml</option>
            <option value="claude">Claude Code</option>
            <option value="json">{tr("通用 MCP / JSON 模板")}</option>
          </select>
        </label>
        <p className="muted small">{client === "json" || client === "claude"
          ? tr("在此智能体的私有配置中替换 <LOCAL_SECRET>，不要将配置发到聊天或提交到仓库。")
          : client === "codex" ? tr("仅向此智能体的进程注入 {variable}，不要写入系统环境或 Shell 启动文件。", { variable })
            : tr("每个智能体单独保存连接和密钥。复制的说明不含密钥。")}</p>
        {skills && (client === "prompt" || client === "openclaw") && <p className="muted small">{tr("自检通过后，智能体会尝试安装任务交付和复核 Skill。不能安装时可按需读取。")}</p>}
        <pre dir="auto">{templates[client]}</pre>
        <button type="button" className="btn primary" onClick={() => copy(templates[client])}>{tr("复制接入说明")}</button>
      </li>
    </ol>
  </section>;
}

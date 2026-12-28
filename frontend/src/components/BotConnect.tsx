import { Fragment, useState } from "react";
import type { ApiToken } from "../api";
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

function verificationPrompt() {
  return tr("只验证本次配置的 Convault MCP 连接。用客户端原生工具发现功能查找 list_my_workspaces，可查阅该连接内置的工具说明。只调用一次 list_my_workspaces({})，不读取会话、不领取任务、不输出密钥或项目列表。若工具未显示，刷新工具列表一次再查找。仍不可用时，区分未发现工具与调用失败，报告具体原因，不切换连接。");
}

/** One line says whether the client has ever connected; the individual checks fold away once it has. */
export function BotCheck({ token, refresh, loading, expanded = false }: { token: ApiToken; refresh: () => void; loading: boolean; expanded?: boolean }) {
  const scoped = token.space_wide || token.all_conversations || token.all_but_private || token.conversations.length > 0;
  const connected = token.active && !!token.last_mcp_success_at;
  const canRead = token.active && scoped && token.permissions.includes("read");
  const executes = token.active && token.permissions.includes("execute_work");
  const checks: [string, string, boolean][] = [
    [tr("令牌状态"), token.active ? tr("有效") : tr("不可用"), token.active],
    [tr("MCP 最近成功调用"), token.last_mcp_success_at ? formatDateTime(token.last_mcp_success_at) : tr("暂无记录，请调用 list_my_workspaces"), !!token.last_mcp_success_at],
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
      {token.active && !connected && <button type="button" className="btn small" onClick={() => copy(verificationPrompt())}>
        {tr("复制自检指令")}
      </button>}
      <button type="button" className="btn small" onClick={refresh} disabled={loading}>{tr("刷新自检")}</button>
      <span className="muted small">{tr("只看已有记录，不代表当前在线。")}</span>
    </div>
  </details>;
}

export function BotConnect({ endpoint, secret }: { endpoint: string; secret: string }) {
  const [client, setClient] = useState("prompt");
  let target: URL | undefined;
  try { target = new URL(endpoint, location.origin); } catch { /* Invalid operator setting. */ }
  if (!target || !["http:", "https:"].includes(target.protocol) || target.username || target.password || target.search || target.hash) {
    return <section className="bot-connect">
      <p role="alert">{tr("MCP 地址无效，请联系管理员检查服务地址。")}</p>
      <details><summary>{tr("手动查看密钥")}</summary><code className="copy-box mono">{secret}</code></details>
    </section>;
  }
  const url = target.href;
  const prompt = tr("请将 Convault 配置为 Streamable HTTP MCP 服务，地址为 {url}。令牌从本地环境变量 CONVAULT_TOKEN 读取，用作 Bearer 凭据。不要打印或回传密钥。", { url }) + "\n" + verificationPrompt();
  const templates: Record<string, string> = {
    prompt,
    openclaw: "OpenClaw · " + prompt,
    codex: '[mcp_servers.convault]\nurl = ' + JSON.stringify(url) + '\nbearer_token_env_var = "CONVAULT_TOKEN"',
    claude: 'claude mcp add --transport http convault ' + "'" + url.replace(/'/g, "'\\''") + "'" +
      ' --header "Authorization: Bearer ${CONVAULT_TOKEN:?}"',
    json: JSON.stringify({ mcpServers: { convault: { url, headers: { Authorization: "Bearer <CONVAULT_TOKEN>" } } } }, null, 2),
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
        <p className="muted small">{client === "json" ? tr("在本地用令牌替换整个 <CONVAULT_TOKEN> 占位符。") :
          tr("先在客户端环境中设置 CONVAULT_TOKEN。下方复制的配置不含密钥。")}</p>
        {client === "claude" && <p className="small">{tr("该命令会将密钥传给本机 Claude Code 并存入其配置，仅在可信设备上运行。")}</p>}
        <pre dir="auto">{templates[client]}</pre>
        <button type="button" className="btn primary" onClick={() => copy(templates[client])}>{tr("复制接入说明")}</button>
      </li>
    </ol>
  </section>;
}

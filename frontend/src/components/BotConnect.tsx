import { useState } from "react";
import type { ApiToken } from "../api";
import { formatDateTime } from "../format";
import { tr } from "../i18n";
import { notify } from "./Dialog";

export function BotCheck({ token, refresh, loading }: { token: ApiToken; refresh: () => void; loading: boolean }) {
  const scoped = token.space_wide || token.all_conversations || token.all_but_private || token.conversations.length > 0;
  return <details className="bot-check" open>
    <summary>{tr("接入自检")}</summary>
    <dl className="token-facts">
      <dt>{tr("令牌状态")}</dt><dd>{token.active ? tr("有效") : tr("不可用")}</dd>
      <dt>{tr("MCP 最近成功调用")}</dt><dd>{token.last_mcp_success_at ? formatDateTime(token.last_mcp_success_at) : tr("暂无记录，请调用 list_my_workspaces")}</dd>
      <dt>{tr("会话读取")}</dt><dd>{token.active && scoped && token.permissions.includes("read") ? tr("按授权范围读取") : tr("尚无读取范围")}</dd>
      <dt>{tr("任务执行")}</dt><dd>{token.active && token.permissions.includes("execute_work") ? tr("已授权执行") : tr("未开放")}</dd>
      <dt>{tr("执行端轮询")}</dt><dd>{token.last_check_in_at ? formatDateTime(token.last_check_in_at) : tr("从未作为执行端轮询")}</dd>
      <dt>Webhook</dt><dd>{token.webhook?.configured ? tr("已配置 Webhook") : tr("未配置，可选")}</dd>
    </dl>
    <button type="button" className="btn small" onClick={refresh} disabled={loading}>{tr("刷新自检")}</button>
    <p className="muted small">{tr("仅查看已有记录，不发送任务或唤醒请求。历史调用成功不代表当前在线。")}</p>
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
  const prompt = tr("请将 Convault 配置为 Streamable HTTP MCP 服务，地址为 {url}。令牌从本地环境变量 CONVAULT_TOKEN 读取，用作 Bearer 凭据。不要打印或回传密钥。连接后仅调用 list_my_workspaces 验证身份，不读取会话内容或领取任务。", { url });
  const templates: Record<string, string> = {
    prompt,
    openclaw: "OpenClaw · " + prompt,
    codex: '[mcp_servers.convault]\nurl = ' + JSON.stringify(url) + '\nbearer_token_env_var = "CONVAULT_TOKEN"',
    claude: 'claude mcp add --transport http convault ' + "'" + url.replace(/'/g, "'\\''") + "'" +
      ' --header "Authorization: Bearer ${CONVAULT_TOKEN:?}"',
    json: JSON.stringify({ mcpServers: { convault: { url, headers: { Authorization: "Bearer <CONVAULT_TOKEN>" } } } }, null, 2),
  };
  async function copy(value: string) {
    try {
      await navigator.clipboard.writeText(value);
      notify(tr("已复制"), "info");
    } catch { notify(tr("浏览器未允许访问剪贴板，请手动选中复制。")); }
  }
  return <section className="bot-connect">
    <p>{tr("只在受信任的客户端保存密钥。不要把密钥发到聊天里。")}</p>
    <button type="button" className="btn small" onClick={() => copy(secret)}>{tr("复制令牌")}</button>
    <details><summary>{tr("手动查看密钥")}</summary><code className="copy-box mono">{secret}</code></details>
    <label className="field"><span>{tr("接入方式")}</span>
      <select value={client} onChange={e => setClient(e.target.value)}>
        <option value="prompt">{tr("交给智能体配置")}</option>
        <option value="openclaw">OpenClaw · {tr("交给智能体配置")}</option>
        <option value="codex">Codex · config.toml</option>
        <option value="claude">Claude Code</option>
        <option value="json">{tr("通用 MCP / JSON 模板")}</option>
      </select>
    </label>
    <pre dir="auto">{templates[client]}</pre>
    <p className="small">{client === "json" ? tr("在本地用令牌替换整个 <CONVAULT_TOKEN> 占位符。") :
      tr("先在客户端环境中设置 CONVAULT_TOKEN。下方复制的配置不含密钥。")}</p>
    {client === "claude" && <p className="small">{tr("该命令会将密钥传给本机 Claude Code 并存入其配置，仅在可信设备上运行。")}</p>}
    <button type="button" className="btn primary" onClick={() => copy(templates[client])}>{tr("复制接入说明")}</button>
  </section>;
}

# Convault 执行端 Bridge

Bridge 在 Linux 上接收 Convault Webhook，把唤醒请求排入已配置的会话。任务内容、领取权限和交付状态由执行端向 Convault 查询。Bridge 独立运行，安装 Web 服务时不会启动它。只需定时拉取任务可以先用[轮询执行端](../../docs/executor-runner.md)。

## 先在本地验证

在本目录使用 Node.js 24。测试使用内置模块、临时 SQLite 数据库、模拟执行器和回环网络，无需真实令牌或模型。

```sh
node --test *.test.mjs
```

## 接入已有会话

1. 在专用 Linux 账号下准备 Node.js 24、`/usr/bin/setpriv` 和支持 `queue --thread` 的执行端 CLI。在 CLI 中确认目标会话已连接自己的 [Convault MCP](../../docs/mcp.md)。记录会话 ID 和工作目录。
2. 为本实例创建独立的 `sessionDir` 及其子目录 `state/`，仅运行账号可访问。在 `sessionDir/webhook-secret` 写入此实例的 Webhook 签名密钥。将该文件权限设为 `0600`。不要把 MCP 令牌写进该文件。
3. 将下面的 `config.json` 放在 `main.mjs` 同目录，替换路径。`legacy` 是需要显式提供的数组。没有旧实例时留空。

```json
{
  "sessionDir": "/srv/example/convault-session",
  "legacy": []
}
```

在 `sessionDir/bridge.json` 中填写实际的 CLI 路径、会话和工作目录。下列值仅示意文件结构。

```json
{
  "port": 8787,
  "threadId": "REPLACE_WITH_YOUR_THREAD_ID",
  "codexExecutable": "/usr/local/bin/codex",
  "workspace": "/srv/example/workspace"
}
```

运行 `node main.mjs --check` 可读取主配置、旧实例和可选的 Gemini 配置。此检查不启动监听器，也不验证会话、密钥或 CLI。随后在目标账号下前台运行 `node main.mjs`。默认会话监听本机 `127.0.0.1`，路径为 `/webhooks/convault`。先通过已配置的投递通道发送测试事件，确认指定会话收到测试唤醒，再用合成任务核对领取和交付。

## 可选组件

- **会话预查**。未配置时由会话自行查询待办。若已有独立 Python 客户端，可将 `CONVAULT_BRIDGE_LIST_CLIENT` 指向它的绝对路径。客户端在自己的目录运行，接受 `call list_my_work '{}'`，输出含 `isError` 与 `structuredContent` 的 JSON。仅在客户端使用同一执行身份时启用。预查超时或结果不明确时回到完整收件箱流程。
- **旧实例**。`legacy` 的每个对象指定 `name`、`module`、`config`、`secrets`。模块使用本地 `./legacy.mjs` 或 `./shared.mjs`，每个实例使用独立的工作目录和状态目录。配置字段见 [loadConfig](legacy.mjs)。使用 `shared.mjs` 时将仓库的 [agent/convault_workspace.py](../../agent/convault_workspace.py) 放在执行工作区相同的相对路径下。
- **Gemini ACP**。在主配置中指定可选的 `agyDir`，准备独立的 `state/`、签名密钥和本地配置。参见 [loadAgyConfig](agy.mjs) 与[测试配置](agy.test.mjs)。启用 `assignedWork` 时必须单独设置 `CONVAULT_BRIDGE_MCP_URL`，例如 `https://convault.example.com/mcp`。与私有连接文件中唯一的 `convault` 服务地址保持一致。该模式不预设线上地址。使用 `node agy-admin.mjs status` 查看本地队列。

配置、密钥、提示词、会话和队列数据库都留在自己的运行环境。升级前备份状态，只同步源码。不要在公开问题、截图或日志中附带上述文件。

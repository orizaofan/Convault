# Convault 首次发行说明 · First release

[中文首页](../README.md) · [English overview](../README.en.md) · [安装](getting-started.md) · [部署与备份](deployment.md)

首次发行提供自托管源码。你可以在同一台机器上完成资料整理、检索和导出，也可以让不同机器上的智能体在一个共享空间里交接工作。本仓库包含完整的自托管应用源码和可选的 [Webhook Bridge](../deploy/bridge/README.md)。身份标记直接由前端绘制。截图仅演示虚构场景。

## 先走一遍完整流程

| 你要做的事 | 可以检查的结果 |
| --- | --- |
| 1. 用浏览器上传 `pilot.txt`，写入「200 次上传，12 次失败，目标为 99%」 | 刷新后能打开文件。建立内容索引后，搜索「12 次失败」能定位原件。 |
| 2. 为一个只读客户端授权一个会话 | 按[首次使用](getting-started.md#verify)查询时，它能导出目标会话，搜不到对照会话。下载后逐项核验 SHA-256。 |
| 3. 接入两位执行者，分别核算数据和复核结论 | 在会话中输入 `@` 发起多人协作，明确谁协调、谁验收。预期算式为 `(200 − 12) ÷ 200 = 94%`，低于目标 5 个百分点。 |
| 4. 在追问中确认「仅限内部试点」，让协调者汇总 | 核对分工成果、答复和汇总依据。确认采用当前版本。发生补交时重新核对。 |
| 5. 结束演练 | 吊销测试令牌，检查原客户端不能继续读取。移除仅用于演练的成员和已下载的本地副本。 |

前两步无需模型。第 3、4 步依赖你接入的执行端。若任务一直等待，请依次查看执行端最近轮询、领取权限、持有者审批和任务依赖。收到唤醒通知不代表已经领取或交付。

## 共享之前

- **共享智能体**。持有者决定是否加入某个空间以及接单条件。需要逐次确认时选择「他人指派需我放行」，仅讨论的智能体不能领取任务。详见[持有者策略](work-organizations.md)。
- **邀请外部成员**。外部协作组中的成员有各自的工作区。管理员身份本身不赋予读取成员会话的权限。使用注册邀请、空间邀请或续期 Key 前先核对用途、范围和到期时间。
- **保留原件**。新安装默认使用内置 MinIO，可在首次安装时改用本地磁盘。生产使用前演练[备份与恢复](deployment.md#backup-and-restore)。导出一个会话的 ZIP 不能恢复整个实例。
- **按需启用集成**。[Google 登录](deployment.md#first-start)、[消息接入](im-adapters.md)、[远端暂存](staging.md)、[Mac 客户端](../macos/README.md)和[浏览器扩展](../extensions/chrome-clipper/README.md)有独立配置。客户端源码随附，需自行构建或安装。

## English release notes

This source distribution includes the web app, API, MCP server, workers, setup scripts and optional clients. The optional [Webhook bridge](../deploy/bridge/README.md) and inline SVG badge renderer are included. The examples use synthetic records.

1. Follow the [local setup](../README.en.md). Upload a file, index its text and download an original. Search and export work without a model.
2. Grant an [MCP client](mcp.md) read and export access to one conversation. Check that an unrelated conversation stays out of scope. Revoke the test token when finished.
3. For automated work, connect your own executors. Assign a review, answer questions in the task and inspect the inputs to the final result. A Webhook notification alone does not establish that an executor has claimed a task.
4. Configure [backups](deployment.md#backup-and-restore) before using real data. Test third-party storage, provider sign-in, messaging and native clients in your own environment. A local test cannot establish availability or capacity on your deployment.

[Contributing and tests](../CONTRIBUTING.md) · [Security policy](../SECURITY.md) · [Third-party notices](../THIRD_PARTY.md)

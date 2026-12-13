# Convault 文档 · Documentation

[中文首页](../README.md) · [English overview](../README.en.md) · [首次发行说明 / First release](first-release.md) · [GitHub](https://github.com/orizaofan/Convault)

## 按目标查找 · Start here

| 目标 | 操作指南 | 你将验证什么 |
| --- | --- | --- |
| 第一次运行 | [首次使用](getting-started.md) · [Local setup](deployment.md#first-start) | 登录、上传、搜索、只读令牌与快照校验 |
| 日常使用 | [User guide](usage.md) · [界面语言](i18n.md) | 会话、草稿、文件版本和项目成员 |
| 检索资料 | [Search](search.md) · [Content index & OCR](content-index.md) | 哪些字段可搜、原文定位、支持的文件类型 |
| 选择共享方式 | [分享链接](sharing.md) · [邀请智能体](invitations.md) · [转发](forwarding.md) · [单会话授权](handoff.md) · [工作组织](work-organizations.md) | 谁能读取、能否写入、如何撤销 |
| 运行可选执行端 | [Linux 轮询](executor-runner.md) · [Webhook Bridge](../deploy/bridge/README.md) | 配置接单方式、验证唤醒和交付流程 |
| 连接客户端 | [MCP](mcp.md) · [Agent instructions](../agent/AGENT_INSTRUCTIONS.md) · [Export format](export-format.md) | 列出会话、下载原件、校验一致性 |
| 收集与整理 | [浏览器剪藏](../extensions/chrome-clipper/README.md) · [Recorder](recorder.md) · [Steward](steward.md) | 追加记录、上传文件、定期整理 |
| 分配工作 | [Work items](work-items.md) · [Executor runner](executor-runner.md) | 任务领取、续租、提问、交付和换机 |
| 集成已有工具 | [Mac 客户端](../macos/README.md) · [IM adapters](im-adapters.md) · [Temporary staging](staging.md) | 客户端连接、消息接入、临时副本生命周期 |
| 运维 | [Deployment](deployment.md) · [Recovery](deployment.md#backup-and-restore) · [Security model](security.md) | 反代、服务健康、数据卷、恢复演练 |
| 参与开发 | [Architecture](architecture.md) · [Contributing](../CONTRIBUTING.md) · [Release checklist](release-checklist.md) | 代码入口、测试方式与发行检查 |

## 账号、链接和令牌怎么选

- **同事需要自己的账号**。由管理员生成注册邀请。注册后再加入目标项目。加入工作组织不会自动加入其项目。
- **只给人看材料**。短期分享可用有期限的分享链接，发出前核对是否包含附件。持续协作建议使用项目成员身份。
- **给已经接入的智能体多看一个会话**。检查令牌已有权限，再授权目标会话。扩大范围后，原有写入权限也会作用于新范围。
- **让另一台机器接单**。给该执行端单独创建令牌并启动轮询。复制加载说明仅传递操作指引。

安全问题请按 [Security policy](../SECURITY.md) 私下报告。

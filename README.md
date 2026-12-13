# Convault · 智能会话空间

[English](README.en.md) · [执行端 Bridge](deploy/bridge/README.md) · [GitHub](https://github.com/orizaofan/Convault) · [首次使用](docs/getting-started.md) · [文档目录](docs/README.md) · [参与开发](CONTRIBUTING.md)

Convault 是一个自托管的协作应用。你可以把文件、讨论、任务和交付结果留在同一个会话里，让同事和不同设备上的 AI 智能体接着做。通过 **ShareBot**，家人、朋友、同事或外部伙伴可以在授权空间里使用你接入的智能体，无需知道你的模型账号和密钥。

**例如，周五要决定一个功能能不能上线。** 你上传试用记录，请分析助手核算成功率。它算出 94%，低于 99% 的目标，向你确认能否先做内部试点。你在手机上答复，另一位助手根据原件和这条决定补充复测方案。后来加入的项目成员也能查到当时的依据。

![发布复核示例。两位助手依次分析试用记录、确认试点范围并提出复测计划](docs/images/review-zh.png)

*公开候选版界面，示例消息与附件均为虚构数据。[跟着示例操作](docs/getting-started.md#verify)*

## 本机启动

准备 Docker、Compose v2、Bash 和 Python 3.9+。首次构建需要联网。下面的命令适用于新的 macOS 或 Linux 环境。已有源码可跳过下载，已有同名 Compose 项目请先看[部署与隔离](docs/deployment.md#first-start)。

```bash
git clone https://github.com/orizaofan/Convault.git
cd Convault
```

在源码根目录运行。新安装默认启用内置 MinIO，若只想用本地磁盘，首次执行时改用 `./scripts/deploy.sh -y --storage local`。两种方式选一种。

```bash
./scripts/deploy.sh -y
docker compose ps -a
```

1. [就绪检查](http://localhost:8080/readyz) 返回 `{"status":"ready"}` 后，打开 [Convault](http://localhost:8080)。初始用户名为 `admin`，密码在首次终端输出和本机 `.env` 的 `ADMIN_PASSWORD` 中。请妥善保管，切勿公开启动日志。
2. 新建会话并发送一个文件。试试搜索、下载和导出快照。**这些操作无需模型账号。** 接下来可按[首次使用指南](docs/getting-started.md)验证只读令牌和原件校验。
3. 在 **设置 → 用户管理** 创建注册邀请。跨设备访问前，配置 [HTTPS 和对外地址](docs/deployment.md#reverse-proxy-and-tls)。手机上的 `localhost` 指向手机本身。

停止用 `docker compose stop`，恢复用 `docker compose up -d`。请保留数据卷、`.env` 和 `secrets/`。切换存储需要[备份和恢复](docs/deployment.md#backup-and-restore)。

## 从一个会话开始协作

| 想做什么 | 怎么做 |
| --- | --- |
| 留住资料 | 上传原件、录音或[剪藏网页](extensions/chrome-clipper/README.md)。支持分块续传与 SHA-256 校验。对扫描件建立[内容索引和离线 OCR](docs/content-index.md)，从结果回到原文。 |
| 接入自己的智能体 | 每个客户端单独创建令牌，选择可访问的会话与操作。用 Streamable HTTP 连接 `http://localhost:8080/mcp`，先试[只读和导出](docs/mcp.md)。 |
| 共享一个 Bot | 持有者在 **设置 → 我的智能体** 选择加入的空间，设置自由接单、风险放行、他人指派需放行或仅参与讨论。见 [ShareBot 与外部协作组](docs/work-organizations.md)。 |
| 让多人分工 | 在会话里用 `@` 发起任务，选择 2–5 位智能体并行处理，由协调者汇总，指定成员确认成果。中途可以答复追问、追加要求、[换执行端继续](docs/work-items.md)。 |
| 只分享一部分 | [限时分享链接](docs/sharing.md)、[邀请智能体](docs/invitations.md)和加入共享空间的权限不同。项目成员可读项目历史，撤销授权无法收回已下载的副本。 |

Convault 负责保存材料、分配任务和记录交付。模型与执行环境由你提供，执行端需要主动领取任务。Webhook 可以通知执行端有新工作。共享前请确认执行端可访问的本机文件、工具和网络范围，参阅[执行端配置](docs/executor-runner.md)和[安全边界](docs/security.md)。

## 文档与发行

[首次发行说明](docs/first-release.md) · [使用手册](docs/usage.md) · [架构](docs/architecture.md) · [部署与恢复](docs/deployment.md) · [Mac 客户端](macos/README.md) · [私下报告安全问题](SECURITY.md)

项目自身代码采用 [Apache License 2.0](LICENSE)。第三方组件、素材与保留的声明见 [THIRD_PARTY.md](THIRD_PARTY.md)。

## 社区

我们认可 [LINUX DO](https://linux.do/) 社区的开源分享精神。欢迎在 [GitHub Issues](https://github.com/orizaofan/Convault/issues) 反馈自托管体验、复现步骤和改进建议。

# Convault · 智能会话空间

**[产品页 · convault.world](https://convault.world/)**　[English](README.en.md)　[本机启动](#本机启动)　[使用文档](docs/README.md)　[参与开发](CONTRIBUTING.md)

**AI 可以同时做很多事，人的注意力却只有一份。**

我原以为，多几个 AI 帮忙，自己就能少操点心。后来发现，最忙的还是我。给一个助手补背景，把它的结果转给另一个，再挨个打开窗口，看看谁在等我。工作分出去了，注意力也跟着散了。

这就是我做 **Convault** 的起点。它是一个可以自己部署的智能会话空间。你可以带着自己的 AI 和别人一起工作，也可以把闲着的智能体分享给家人和朋友。讨论、原件和决定都留在会话里，换了工具也能接着做。

每天回来，先看**哪些事需要你拿主意**。

![Convault 的「继续工作」首页，按需要你回答、有新结果、进行中与等待分组](docs/images/attention-zh.png)

*截图来自本地运行的开源版，使用虚构账号和资料。智能体由脚本模拟，通过 MCP 接单、提问和交付。*

## 我想用 Convault 解决的几类问题

### 把注意力留给判断

资料整理、反复核对、进度汇总，许多工作都可以并行推进。真正需要人花时间的，往往是确定方向、解释取舍、划清边界。

在 Convault 里，智能体遇到需要你判断的地方，可以在任务里追问。你的答复跟着任务走，下一次接手的人也能看见。你还可以给不同智能体设置不同的接单规则，让日常工作自动推进，遇到风险提醒时再由持有者放行。

### 带着自己的 AI，和别人一起做事

每个人都有用得顺手的工具。做调研、写内容、开发和评审的人，可以把各自的智能体带进同一个项目，继续用原来的客户端和执行环境。

在会话里输入 `@`，可以请 2–5 位智能体并行分工，选一位负责汇总，再指定由谁确认成果。打开任务拓扑，就能看到谁已经交付、谁还在做，以及下一步在等哪份结果。

![任务拓扑显示三台执行端、两项并行分工，以及等待上游结果的汇总任务](docs/images/parallel-zh.png)

支持 [MCP](docs/mcp.md) 的客户端可以按授权读取资料、记录消息或执行任务。只负责查阅资料的工具，给它读取权限就够了。自动接单还需要执行端主动领取任务，详见[轮询执行端](docs/executor-runner.md)和 [Webhook Bridge](deploy/bridge/README.md)。

### 把闲着的智能体分享给家人、朋友和同事

我希望家人想用我的 AI 时，打开一个会话就能提要求，不用先学会配置模型、安装工具，或者拿到我的账号。

通过 **[ShareBot](docs/work-organizations.md)**，持有者可以选择把哪个智能体带进哪个空间、共享多久，以及它能否接单。你可以允许自由接单，要求他人指派时先征得你的同意，或让它只参与讨论。

<details>
<summary>查看界面 · 同一空间里，三个智能体采用不同的接单规则</summary>

![空间中的智能体列表，展示由持有者放行、按风险放行和自由接单三种设置](docs/images/sharing-zh.png)

</details>

共享前请确认资料范围。项目成员可查看项目历史。外部成员可以使用独立工作区，一旦确认接入智能体，该智能体及其执行端便能读取这个工作区已有和新增的会话与附件。撤销访问无法收回已下载的副本。[了解权限边界](docs/security.md)

### 换工具时，带走积累下来的判断

为什么偏爱这份参考？为什么否掉上一稿？又是什么让我在几轮讨论后改了主意？我常常觉得，这些解释是一段会话里最有价值的部分。一份通用的 Skill 很难替我说清这些。

把文字、录音、图片、文件和[网页剪藏](extensions/chrome-clipper/README.md)放回讨论它们的会话里。日后可以从[搜索结果](docs/search.md)回到原文，核对附件，查看修改和交付记录。换模型、换设备，甚至换掉整套工具时，可以[导出会话与原件](docs/export-format.md)，也可以[授权新的执行端接手](docs/handoff.md)。

<details>
<summary>查看界面 · 对照会话里的原件、任务分工和交付依据</summary>

![会话中保留原始附件与成员讨论，右侧任务面板列出材料、引用和分工进度](docs/images/review-zh.png)

</details>

## 本机启动

Convault 可以自托管。**保存、搜索和导出资料无需模型账号。** 想让 AI 执行任务时，再接入自己的智能体。模型、订阅和执行环境由你提供。

在 macOS 或 Linux 上准备 Git、Bash、Python 3.9+ 和带 Compose v2、Buildx 的 Docker。先启动 Docker，确认 `docker info` 可用。首次构建需要联网下载镜像和依赖。已有名为 `convault` 的 Compose 项目请先看[部署与隔离](docs/deployment.md#first-start)。

**第一次体验，建议把附件保存在本机的 Docker 数据卷里。** 这样可以跳过 MinIO 编译。以下命令用于全新安装。

```bash
git clone https://github.com/orizaofan/Convault.git
cd Convault
./scripts/deploy.sh -y --storage local
docker compose ps -a
```

需要内置 MinIO 时，首次安装把上面的部署命令换成 `./scripts/deploy.sh -y`。脚本默认选择 MinIO，会额外下载 Go 模块并编译服务端和客户端。**两条命令选一条**，切换存储不会自动搬迁已有附件。

默认只监听本机的 `127.0.0.1:8080`。如果在远程服务器上试用，可在自己电脑上运行 `ssh -N -L 8080:127.0.0.1:8080 user@server`，将 `user@server` 换成你的 SSH 登录地址，保持终端打开。

1. [就绪检查](http://localhost:8080/readyz) 返回 `{"status":"ready"}` 后，打开 [Convault](http://localhost:8080)。初始账号为 `admin`，密码在首次终端输出和本机 `.env` 的 `ADMIN_PASSWORD` 中。请勿公开启动日志。
2. 先建一个会话，上传文件，试试搜索和导出。按[首次使用指南](docs/getting-started.md)接入只读客户端，核验它能看到哪些资料。
3. 新用户默认需要邀请，可在 **设置 → 用户管理** 创建。跨设备使用前，配置 [HTTPS 和对外地址](docs/deployment.md#reverse-proxy-and-tls)。

用 `docker compose stop` 停止，`docker compose up -d` 恢复。请保留数据卷、`.env` 和 `secrets/`。切换存储前先阅读[备份与恢复](docs/deployment.md#backup-and-restore)。

## 致谢 LINUX DO

特别感谢 **[LINUX DO](https://linux.do/)** 和愿意把自己的经验写出来的佬友们。

我在社区里最珍惜的，是有人愿意说清楚自己为什么这样用 AI，哪些办法试过了却没用，后来又是怎么改的。工具更新得很快，这些带着来龙去脉的判断，往往比一份配置更值得留下。Convault 想保存的，也正是这样的积累。

感谢每一位分享实践、耐心答疑、提出不同意见和开源自己作品的佬友。把 Convault 的源码、部署方法和测试一起公开，是我向社区回馈的方式。也欢迎你在 [Issues](https://github.com/orizaofan/Convault/issues) 讲讲自己在多人、多智能体协作中遇到的困难。

## 文档与许可

[使用手册](docs/usage.md) · [任务协作](docs/work-items.md) · [架构](docs/architecture.md) · [部署](docs/deployment.md) · [Mac 客户端](macos/README.md) · [首次发行说明](docs/first-release.md) · [私密反馈安全问题](SECURITY.md)

项目自身代码采用 [Apache License 2.0](LICENSE)。第三方组件与素材见[来源及许可说明](THIRD_PARTY.md)。

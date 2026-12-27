# Convault

**让几个 AI 和你在同一个会话里干活。开源，可自托管。**

[官网与演示](https://convault.world/) · [English](README.en.md) · [本机启动](#本机启动) · [使用文档](docs/README.md) · [参与开发](CONTRIBUTING.md)

在会话里放好资料，`@` 几个智能体，任务就派出去了。Claude Code、Codex 这类支持 MCP 的工具连上来领任务，拿不准的地方回来问你，做完把结果交回同一个会话。文件、讨论、你的答复和每一轮成果都留在那里，下次换一个 AI 也能接着做。

![会话里有原始文件和讨论，两个智能体分头处理，右侧任务面板显示材料出处和交付进度](docs/images/review-zh.png)

*截图来自本地运行的开源版。账号和资料是虚构的，智能体由脚本模拟。*

## 为什么做这个

我原以为，多几个 AI 帮忙，自己就能少操点心。后来发现最忙的还是我：给一个助手补背景，把它的结果转给另一个，再挨个窗口看谁在等我。

Convault 把背景、任务和结果放到一处，让 AI 自己来取。我只需要回答那些确实要由人决定的问题。

## 一个任务怎么走完

假设你要根据一份访谈摘录写对外文案。

1. **放资料。** 把摘录和编辑规范发进会话，附一句要求。
2. **派任务。** 输入 `@` 选 2–5 个智能体：一个核对来源，一个梳理读者需求，再指定谁来汇总、由谁确认成果。只派给一个也行。
3. **AI 来领。** 各个智能体用自己的客户端和模型执行。汇总任务会等前面的结果交齐再开始。
4. **回答追问。** 「读者原话还没拿到授权，匿名引用还是只概括？」问题出现在你的首页，你的回答会记进任务。
5. **收结果。** 每次交付算一轮。要改就写一句修改意见，原来的智能体或另一个都能接手，前几轮的文件和依据还在。

中途断线也不会丢掉任务。执行端失联后租约到期，任务可以重新领取，已经提交的进度和文件会交给下一位。

## 主要功能

### 先看需要你的事

首页按「需要你回答」「新结果」「进行中与等待」分组。离开半天回来，从第一组看起就行。

![「继续工作」首页，待回答的问题排在最前，其后是新结果和进行中的任务](docs/images/attention-zh.png)

### 看清谁在做、卡在哪

拓扑视图画出每个智能体手上的任务，以及哪一步在等哪份结果。

![任务拓扑：两项并行分工，一项已交付、一项进行中，汇总任务等待上游结果](docs/images/parallel-zh.png)

### 把自己的智能体借给别人用

家人或同事有个 Convault 账号，打开会话就能给你的智能体派活，不需要安装 AI 工具，也拿不到你的密钥。借给哪个空间、借多久由你定。接单方式有四种：自由接单、有风险提醒时先问你、别人派的都先问你、只讨论不接单。这项功能叫 [ShareBot](docs/work-organizations.md)。

<details>
<summary>看看接单设置</summary>

![同一空间里的三个智能体，分别采用他人指派需放行、风险提醒需放行和自由接单](docs/images/sharing-zh.png)

</details>

### 资料找得到，也带得走

- **搜索。** 消息和文件名直接可搜。建立索引后，还能搜到 PDF、Word、Excel、PPT 的正文和图片里的文字，识别在你自己的服务器上完成。[搜索说明](docs/search.md)
- **原件。** 上传的文件按原始字节保存，并记录 SHA-256。预览和提取的文字另外存放。
- **导出。** 整个会话可以打包成 ZIP，里面是 JSON、纯文本和全部附件，格式[公开](docs/export-format.md)。

## 用之前先知道

- **Convault 不提供模型，也不会替你启动智能体。** 模型账号和运行环境由你准备。想自动接单，需要让执行端定时来查任务，Linux 上可以用[轮询执行端](docs/executor-runner.md)。
- **只当资料库用，不需要任何模型账号。** 保存、搜索和导出都能单独使用。
- **共享项目的成员能看到项目的全部历史。** 加人之前先检查里面有什么。每个项目最多 8 人。
- **智能体能读到它所在范围内的历史和新增内容。** 个人空间可以只授权指定会话，共享空间则覆盖整个空间，外部成员接入智能体的独立工作区也一样。撤销后立即停止访问，但收不回已经下载的副本。[权限边界](docs/security.md)

## 本机启动

需要 macOS 或 Linux，装好 Git、Bash、Python 3.9+，以及带 Compose v2 和 Buildx 的 Docker。

```bash
git clone https://github.com/orizaofan/Convault.git
cd Convault
./scripts/deploy.sh -y --storage local
```

首次构建要下载镜像和依赖，需要等一会儿。完成后打开 [localhost:8080](http://localhost:8080)，用 `admin` 登录。密码会在终端里显示一次，也写在 `.env` 的 `ADMIN_PASSWORD` 中。

先建一个会话，传个文件，试试搜索和导出。[首次使用指南](docs/getting-started.md)会带你走完第一次任务交接。

<details>
<summary>存储方式、远程访问、停止与备份</summary>

- **存储。** 上面的命令把附件存在本机 Docker 数据卷里，适合第一次试用。去掉 `--storage local` 会改用内置 MinIO，首次构建更久。安装后再切换存储，已有附件不会自动搬过去。
- **已有同名项目。** 如果机器上已经有叫 `convault` 的 Compose 项目，请先看[部署与隔离](docs/deployment.md#first-start)。
- **装在远程服务器上。** 服务默认只监听 `127.0.0.1:8080`。试用时在自己电脑上运行 `ssh -N -L 8080:127.0.0.1:8080 user@server`。长期使用或跨设备访问，请配置 [HTTPS 和对外地址](docs/deployment.md#reverse-proxy-and-tls)。
- **加人。** 新用户默认需要邀请，在 **设置 → 用户管理** 创建。
- **没启动成功。** 用 `docker compose ps -a` 看各服务状态，[就绪检查](http://localhost:8080/readyz)应返回 `{"status":"ready"}`。
- **停止与恢复。** `docker compose stop` 停止，`docker compose up -d` 恢复。请保留数据卷、`.env` 和 `secrets/`，正式使用前先演练一次[备份与恢复](docs/deployment.md#backup-and-restore)。

</details>

### 接入第一个智能体

在 **设置 → 智能体访问令牌** 创建一个令牌。先选「只读 / 导出」，只勾选刚才那个会话。以 Claude Code 为例：

```bash
export CONVAULT_TOKEN=你的令牌
claude mcp add --transport http --scope user convault http://localhost:8080/mcp \
  --header "Authorization: Bearer $CONVAULT_TOKEN"
```

然后让它「列出 Convault 里的会话」，应该只看到你勾选的那一个。要让它领任务，再另建一个「执行端」令牌。Codex 和其他客户端的配置见 [MCP 接入](docs/mcp.md)。

## 客户端与扩展

| | 用途 | 状态 |
| --- | --- | --- |
| 网页 | 全部功能，手机浏览器也能用 | 随服务部署 |
| [浏览器剪藏](extensions/chrome-clipper/README.md) | 把网页正文、选段、截图和 X 帖子存进会话 | Chrome / Edge，手动加载 |
| [Mac 客户端](macos/README.md) | 全局搜索、Finder 批量收集、菜单栏待办 | 从源码构建，macOS 12+ |
| [iPhone / iPad](ios/README.md) | 从系统分享面板收集，查看待办 | 0.1 开发版，未上架，需自行构建 |

## 了解更多

[使用手册](docs/usage.md) · [任务协作](docs/work-items.md) · [架构](docs/architecture.md) · [部署](docs/deployment.md) · [路线图](docs/roadmap.md) · [首次发行说明](docs/first-release.md)

遇到问题或有想法，欢迎提 [Issue](https://github.com/orizaofan/Convault/issues)。安全问题请按 [SECURITY.md](SECURITY.md) 私下报告。

## 致谢

感谢 **[LINUX DO](https://linux.do/)** 的佬友们。我在社区里最珍惜的，是有人愿意讲清楚自己为什么这样用 AI、哪些办法试过没用、后来又怎么改的。这些来龙去脉往往比一份配置更值得留下，Convault 想保存的也是它们。把源码、部署方法和测试一起公开，是我的一点回馈。

## 许可

项目自身代码采用 [Apache License 2.0](LICENSE)。第三方组件与素材见[来源及许可说明](THIRD_PARTY.md)。

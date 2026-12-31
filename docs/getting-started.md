# 从空目录到第一次交接

[返回首页](../README.md) · [文档目录](README.md) · [English quick start](../README.en.md)

准备浏览器、Bash、Python 3.9+、带 Compose v2 的 Docker 和一份源码。即使没有模型账号，也能完成前四步。

<a id="setup"></a>
## 1. 生成本机配置

进入含有 `docker-compose.yml` 的源码目录。首次运行需要联网下载镜像和依赖。先运行 `docker compose ls -a`，如果有同名项目 `convault`，请先[隔离项目](deployment.md#first-start)。以下示例适用于 macOS 或 Linux 终端。

如果你已按首页运行部署脚本，请核对第 2 步的服务状态后直接登录。想分步观察配置生成与容器启动，可以先只生成 `.env`（文件权限为 `0600`）。以下命令适用于全新安装，附件保存在本机 Docker 数据卷中。

```bash
./scripts/deploy.sh -y --storage local --no-start
```

在本机编辑器里查看 `.env` 中的 `ADMIN_PASSWORD`（脚本终端也会在首次生成时提示一次），保存在密码管理器里。不要把配置文件、终端截图或完整的 `docker compose config` 输出发到公开讨论。

## 2. 构建并启动服务

需要内置 MinIO 时，在上一步首次生成配置时去掉 `--storage local`。首次构建还会下载 Go 模块并编译 MinIO 服务端和客户端。部署脚本的 `--wait` 只控制容器启动后等待就绪的时间，构建耗时另计。

```bash
docker compose config --quiet
docker compose build
docker compose up -d --no-build
docker compose ps -a
```

| 观察到的状态 | 含义 |
| --- | --- |
| `migrate`、`ui-assets`（以及默认模式下的 `minio-init`）退出码为 0 | 数据库迁移、对象存储只读策略和前端资源归档已执行完毕。 |
| `db`、`app`、`worker`、`indexer`、`provisioner`（及 `minio`）持续运行 | 数据库、网页、后台任务、索引和空间初始化进程已启动。等待各服务健康检查通过。 |
| [就绪地址](http://localhost:8080/readyz) 返回 `{"status":"ready"}` | 应用能查询数据库并连接原件存储。还需单独验证后台任务。 |

用 `admin` 和首次生成的密码登录 [本机服务](http://localhost:8080)。只需创建账号时，在 **设置 → 用户管理 → 生成注册邀请链接** 创建邀请，私下发给对方。

多人一起试用时，直接新建标准项目空间，在 **邀请同事** 中选成员角色和人数，生成一条链接或二维码发给受邀人。默认按剩余席位生成，7 天有效。新同事还没有账号时，有项目管理权限的系统管理员可以勾选 **允许新同事用此链接注册**。注册后会回到邀请页，由本人确认加入。加入后能看到项目全部历史会话、附件与任务，请先核对受邀人和项目内容。智能体授权仍需单独办理。

## 3. 准备一份可复核的材料

1. 创建会话「发布复核」。在电脑上新建 `pilot.txt`，写入「200 次上传，12 次失败，正式发布目标为 99%。」把文件和消息「请计算成功率并判断能否发布」一起发送。
2. 打开「文件」，建立或更新内容索引。等状态变为可搜索后，搜索「正式发布目标」，确认能从结果回到原附件。文件名和消息文字可直接搜索。
3. 再创建「其他资料」会话，放一条无关测试消息，稍后用它检查访问范围。请全程使用虚构数据。

<a id="verify"></a>
## 4. 用只读客户端检查授权与原件

在个人空间打开 **设置 → 智能体访问令牌**。创建名为 `review-reader` 的令牌，选 **只读 / 导出** 和 **只限选定的会话**，只勾选「发布复核」。请核对摘要中的会话数量。选择「全部会话，私密的除外」还会包含以后新增的非私密会话。

使用 MCP 客户端时，选择「交给智能体配置」，复制接入说明。密钥只填在本地客户端。智能体核对身份后，会尝试安装任务交付和复核两个 Skill。客户端可能要求重新加载连接或批准写入。没有专用目录或写入权限时，仍可按需读取。已接入的智能体可在「接入自检」里复制 Skill 安装指令，不必重新创建令牌。

若使用命令行检查原件，在源码根目录启动 Bash。整个括号块在子进程内执行，提示时粘贴这个只读连接的令牌。密钥仅提供给本次检查，不修改当前终端、其他智能体或系统配置。

```bash
(
  set -e
  read -r -s -p "review-reader token: " review_key
  echo
  review_workspace() {
    CONVAULT_TOKEN_REVIEW="$review_key" python3 agent/convault_workspace.py "$1" \
      --server http://localhost:8080 --token-env CONVAULT_TOKEN_REVIEW "${@:2}"
  }
  review_workspace find --name "发布复核"
  review_workspace find --name "其他资料"
  review_workspace load --name "发布复核" --dest "$HOME/convault-review"
)
```

第一次查询应列出会话 ID，第二次应显示 `no matches`。如果第二次也列出了会话，先检查令牌范围。`load` 通过 MCP 请求快照，校验归档和每个附件的 SHA-256，再解压。打开输出路径中的 `manifest.json` 和 `attachments/` 核对原件。重名时按提示改用 `load --id` 加准确的会话 ID。

用完后在网页吊销测试令牌，并妥善处理本地副本。

如果你只想整理资料，做到这里就可以了。若想让另一个人使用你接入的 Bot，继续阅读 [ShareBot 与外部协作组](work-organizations.md)。

## 5. 让执行端接单

另建一个 **执行端** 令牌，选择 **只限选定的会话** 并勾选「发布复核」，按照 [MCP 接入说明](mcp.md) 配置自己的智能体。指派新任务时，执行端也会获得任务所在会话的访问权。通过消息菜单「以此创建任务」指定执行者。可以把下面这段话作为任务要求。

> 请读取 pilot.txt，列出成功次数、计算公式和达标结论。如果未达标，请先问我是否允许小范围试点，再给出建议。

确认执行端调用 `list_my_work`、领取任务并提交结果。预期成功率为 94%，低于 99%。如果智能体提问，回答「只允许内部试点」，检查新一轮结果是否体现这个限制。输出质量取决于客户端和模型。持续运行可参考 [Linux 定时执行端](executor-runner.md)。

## 常见问题

| 现象 | 先检查什么 |
| --- | --- |
| 8080 已占用 | 在首次启动前一起修改 `CONVAULT_PORT` 和 `PUBLIC_BASE_URL`，例如 `18080` 和 `http://localhost:18080`。所有示例同步换端口。 |
| 迁移退出码非零 | 私下查看 `docker compose logs --tail=80 migrate db`。检查数据库密码、角色配置、数据库是否已经初始化、当前项目和卷是否正确。保留原卷。 |
| 改了密码仍无法登录 | `ADMIN_PASSWORD` 只用于初始化。已有账号用 `docker compose exec app python -m app.cli set-password --username admin` 交互重设。 |
| 手机打不开链接 | 回环地址仅本机可用。先完成 [HTTPS 反向代理](deployment.md#reverse-proxy-and-tls)，再用手机访问同一域名。 |
| MCP 返回 401，或查询不到会话 | 核对服务地址、令牌有效期、读取权限、会话范围和归档状态。工具的 `CONVAULT_URL` 填根地址，MCP 客户端地址才带 `/mcp`。 |
| 导出或索引一直等待 | 检查 `worker` 或 `indexer` 的健康状态。新账号或空间未就绪则检查 `provisioner`。 |
| 可以查资料，任务却无人领取 | 检查 `execute_work`、任务指派和最近轮询记录。服务端不会替你运行外部模型。 |

停止服务用 `docker compose stop`。保留数据请勿执行 `docker compose down -v`。下一步可以[演练恢复](deployment.md#backup-and-restore)。

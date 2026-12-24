# 按任务隔离的执行端

适用于一个 Codex 或 Antigravity 身份接收多项正式任务。启动时、每隔 10 秒和收到签名通知时查询最新待办。默认单路，可配置两路。空间之间轮换，不以通知正文作为执行指令。普通聊天、管家巡检和需求整理继续使用原有入口。旧的固定会话与本模式分别运行，切换时请停止同一令牌原先的自动接单服务，避免两个消费者争领。更新 Web 应用不会自动切换执行端。

## 配置与运行

每个客户端和服务器组合使用独立的私有目录，权限 0700。目录内的 `token` 文件只放此执行端的 Convault 令牌，权限 0600。先以运行服务的用户登录相应的官方客户端。使用 Node.js 24、Python 3 和仓库内的 `agent/convault_workspace.py`。目录中的 `config.json` 示例

```json
{
  "client": "codex",
  "executable": "/usr/local/bin/codex",
  "endpoint": "https://convault.example.com/mcp",
  "capabilities": "text",
  "slots": 2,
  "hostSlots": 2,
  "turnTimeoutSeconds": 1800
}
```

Antigravity 使用 `"client": "agy"` 和实际的 agy 绝对路径。可指定 `python` 路径。根据机器实际负载设置整机 `hostSlots`，同一台主机各执行端保持一致。每分钟调用工作区助手测量并上报状态。签收时服务端仍会核对授权、依赖、容量和租约。接入自托管服务时使用 HTTPS，本机联调也支持 `http://127.0.0.1:端口/mcp`，附件仅允许同源传输。需要 Webhook 时增加 `port` 和权限 0600 的 `webhook-secret` 文件，监听本机 `/webhooks/convault`。通知回执只代表收到唤醒。

Codex 和 Antigravity 共用恢复流程。执行端确认原进程退出、收到本次租约释放回执后，先核对空间、会话、任务版本、能力和容量。核验通过后，执行端在新进程启动期间自动重签。版本变化、风险提示、额外要求或协作分支等情况走常规查询。跨空间按轮次取任务，恢复任务只在所属空间内优先。

按提示调用 `claim_work_item({})` 时，已重签的会话只取回本轮回执，不重复发起签收。若桥接只完成了预评估，同一调用会签收已核验的唯一任务。成功后，`report_work_progress`、`read_work_history`、`read_work_attachment` 和 `submit_work_result` 可省略 `run_id`。显式传入不匹配的编号会被拒绝。常规签收仍须传入 `run_id`。

默认沿用 Antigravity 客户端的思考档位，无需降档即可快速恢复。若需调整，可在执行端的 `config.json` 设置 `"recoveryThoughtLevel": "low"`，可选值为 `low`、`medium`、`high` 和 `xhigh`。只在新建的快速恢复会话中、且 ACP 声明支持该档位时设置，影响该会话的整个恢复过程。较低档位不保证更快签收。首次领取及普通聊天不受影响。

```sh
node deploy/bridge/main.mjs --tasks /path/to/private-directory --check
node deploy/bridge/main.mjs --tasks /path/to/private-directory
```

预检检查文件、参数和本机测量助手，不领取任务。第二条命令在前台运行。需要自动重启时，先停止同一目录下的前台实例，再按下文托管。状态保存在该目录的 `tasks.sqlite`，每一单使用独立工作目录。私有目录内的 `leases/` 临时保存活动运行的凭据，目录权限 0700、文件权限 0600。切勿共享、提交、同步或把该目录挂载到其他执行机。

## 托管运行

在仓库根目录执行。用 `python3 deploy/bridge/task-service.py` 生成当前用户的服务定义，参数依次为平台、私有目录和实例名。配置只包含可执行文件与目录路径，不嵌入令牌。确保 `node` 指向 Node.js 24，客户端已在同一系统用户下登录，配置中建议为 `python` 指定绝对路径。为每个实例选独立的名称和私有目录。仓库或 Node 移动后重新生成。首次安装前检查同名服务和文件，避免覆盖已有配置。

macOS 登录后由 launchd 托管。示例使用 `codex` 作为实例名。日志在私有目录的 `runner.log`，按使用量安排日志轮转。

~~~sh
dir="$HOME/.convault/codex"
node deploy/bridge/main.mjs --tasks "$dir" --check
mkdir -p "$HOME/Library/LaunchAgents"
plist="$HOME/Library/LaunchAgents/org.convault.tasks.codex.plist"
python3 deploy/bridge/task-service.py launchd "$dir" codex > "$plist" &&
  plutil -lint "$plist" &&
  launchctl bootstrap "gui/$(id -u)" "$plist"
launchctl print "gui/$(id -u)/org.convault.tasks.codex"
~~~

停用时先执行 `launchctl bootout "gui/$(id -u)/org.convault.tasks.codex"`，再将该 plist 移出 LaunchAgents。直接终止服务进程会触发重新启动。

Linux 使用当前用户的 systemd 实例。用户管理器需保持运行。连续故障触发启动限流时，检查配置和日志，修复后执行 `systemctl --user reset-failed "$unit"` 并重新启动。

~~~sh
dir="$HOME/.convault/codex"
node deploy/bridge/main.mjs --tasks "$dir" --check
unit=org.convault.tasks.codex.service
mkdir -p "$HOME/.config/systemd/user"
python3 deploy/bridge/task-service.py systemd "$dir" codex > "$HOME/.config/systemd/user/$unit" &&
  systemctl --user daemon-reload &&
  systemctl --user enable --now "$unit"
systemctl --user status "$unit"
journalctl --user -u "$unit" -n 30
~~~

停用时执行 `systemctl --user disable --now "$unit"`。两种托管方式都让客户端留在服务的进程组内，便于服务退出后清理。请勿单独设置 `CONVAULT_TASK_SERVICE`。停止服务前先等待正在执行的任务交付。

## 隔离与恢复边界

- 每次尝试新建客户端会话。模型只看到当前任务的待办、材料和获准工具，不开放整段会话历史。执行目录按连接、空间、会话和任务区分。同一任务的后续尝试通过服务端上下文、进度、前次结果和上传记录恢复。已校验的小型 TXT 附件（不超过 16 KiB）可以直接通过工具结果读取。
- 这是客户端会话、任务工具和工作目录的隔离。同一系统用户下的客户端仍可能使用本机权限。对相互不信任的租户需另行隔离系统账号或执行环境。操作共享文件或同一桌面时保留单路。
- 运行租约 60 秒，正常每 15 秒尝试续租。客户端异常退出或服务重启后核对服务端待办、原运行和本机进程。仅在确认该进程已经退出、任务仍由本身份持有且没有等待或交接时，用原租约调用 `release_work_item`，收到回执后重新查询可领取任务。服务端把这类首次尝试记为 `released`，原进度仍可查。无法确认时按租约到期流程处理。已交付、已取消、等用户回答或等放行的任务不会被自动重领。非 Convault 外部操作的副作用仍须核实。
- 普通失败仍有三次启动上限。出现 `next=review` 时检查运行、交付、权限与客户端登录情况。修复后用原任务补充或续办生成新版本。其他可领取任务继续运行。
- 已确认的连接中断、超时或响应截断会记录 `next=network_recovery`，即使已尝试三次也会继续核对。队列查询每次限时 3 秒，网络失败约 1 秒后再查。重启客户端的退避依次为 1、2、4 秒，后续保持 4 秒。每次必须先查到仍可领取的任务，并有空闲槽位。日志中 `client_started` 表示创建了客户端进程，`session` 表示取得会话号，`status=claimed` 表示收到签收回执。分开统计这三个时间点。
- 签收回执丢失后，执行端用任务版本和原幂等键核对服务端仍由本身份持有的运行。已确认的同一次签收可在当前会话继续。若客户端已退出，核实原租约后再释放。交付响应丢失时重新查询待办，已完成的任务不会补交。检查启动日志的会话编号、服务端 `work_runs` 和最终消息。

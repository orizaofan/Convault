# 内网复测时定位 410 和 503

## 现场先保留请求 ID

在浏览器网络面板或 Agent 的 HTTP 响应头里复制 `X-Request-ID`，再记下带时区的时间、HTTP 方法和状态。MCP 调用和后续下载是两次请求，各有独立 ID。看不到响应头时，记下故障时刻、工具名、是否为 Range 请求和附件 ID 末 12 位。不要转发下载链接、HAR、Cookie、文件名、原文或密钥。

在应用的 Compose 目录按实际项目参数运行。将 rid 替换为 32 位小写十六进制请求 ID。第二条检索命令在入口机使用，路径按实际配置调整。

```sh
rid='0123456789abcdef0123456789abcdef'
docker compose logs --since 15m --timestamps --no-color app | grep -F -- "$rid"
grep -F -- "request_id=$rid " /var/log/nginx/convault.access.log
```

如果只知道时间或附件后缀，先筛应用侧的 JSON 事件，再用其中的 request_id 查入口。下列命令提取单行 JSON，兼容 Compose 和 Python 的日志前缀。

```sh
docker compose logs --since 15m --no-color app |
  sed -En 's/^.*(\{"event":"(http_failure|mcp_attachment_issue)".*\})$/\1/p'
```

## 先判定哪一层返回错误

| 入口与应用证据 | 判断 |
|---|---|
| 入口 503，upstream_status 为 "-" | 本层没有记录到上游响应，先查该入口的限流、维护或路由配置 |
| 入口 503，upstream_status 为 "503"，同 ID 有 http_failure | 应用返回 503，按下表看 stage、reason、storage_status 和 storage_code |
| 上游 503，但只有入口日志 | 核对实例、版本、时间和日志级别，再查应用进程、前置服务及上游代理。仅凭缺一条日志无法确定原因 |
| 入口没有对应 ID | 查实际入口主机、域名、轮转日志和更外层网关。客户端可能拿到外部代理生成的 ID |
| HTTP 200，事件为 mcp_attachment_issue | 附件操作未完整成功，看 tool 和 issue。另行下载时查该次下载的 ID |

Nginx 可能记录多个上游尝试。upstream_seconds 和入口总耗时单位为秒，应用 duration_ms 单位为毫秒。instance 是随机进程实例标识，重启后变化。attachment_suffix 仅供同一时间窗口内辅助比对，不能用来授权或单独证明对象身份。

## 按失败阶段缩小范围

| stage 或 issue | 建议检查 |
|---|---|
| local_stat / path_missing | 同一副本的存储目录、卷、路径和 errno。多副本时按 instance 对比。不能直接判定文件已删除 |
| head_object / get_object / get_range / read_head | 分别对应对象元数据、完整下载、分段下载和读取文件开头。HEAD 成功仍可能在 GET 时失败 |
| bucket_check / head_bucket | 初始化或健康探测失败。核对桶配置、权限和存储连通性 |
| storage_status 为 404 | 若有 NoSuchKey、NoSuchBucket 等可进一步区分。S3 HEAD 可能仅提供数字 404，需要复核桶和前缀 |
| storage_status 为 403 或 503 | 看 AccessDenied、SlowDown 等白名单错误码。没有响应时看 error_type 中的连接或读取超时 |
| materialize / archive_open / pdf_io | 原件读取、本地缓存或预览 I/O。对照同附件授权 GET |
| pdf_render | busy 为渲染槽忙，timeout 为渲染超时。可对比同一时刻其他文件 |
| database_check / storage_check | 数据库或存储健康检查失败。/readyz 成功不验证单个对象 |
| gcs_admission / gcs_transfer | 云暂存并发繁忙或传输失败。前者保留 Retry-After |
| export_download / file_download / staged_download | 导出未就绪、文件缺失或暂存副本不可用 |
| public_link / invitation | 分享、征询或邀请不可用。过期、撤销等状态可能合并 |
| missing / reader_unavailable / busy_retry_same_read / checksum_mismatch | 分别检查原件、indexer 和读取 socket、并发容量、文件完整性 |

例如同一请求出现 `status=503`、`stage=get_range`、`storage_status=403`、`storage_code=AccessDenied`，说明读取对象指定字节时上游拒绝了访问。优先查该实例的读取权限。下载授权过期一般返回 401。响应头发出后才断流可能仍显示 200/206，此时还要核对实收字节数。

## 启用和检查

- 更新应用后，直接访问应用即可得到响应 ID。使用仓库 Nginx 模板时，同步更新 `deploy/nginx/convault-security-http.conf` 和 `convault-security-server.conf`，分别放在 http 和相应 server 作用域。确认访问日志使用 `convault_secure`，检查完配置再按内网流程重载。无需数据库迁移。
- 应用为每次请求生成新 ID，忽略客户端传入的 ID。入口使用应用响应 ID，缺失或格式异常时使用 Nginx 自己的 ID。若 location 自定义 add_header，请同时保留 X-Request-ID 及原有安全响应头。检查父级 add_header 继承规则，不要丢失原有安全配置。
- 使用 `nginx -t` 验证。更新后用 `curl -sS -D - -o /dev/null "$BASE/readyz" | grep -i '^x-request-id:'` 读取唯一响应 ID，其中 BASE 是内网入口根地址。对照两侧访问日志。代理与应用时间需同步。
- 应用事件使用 WARNING 级别，保留 INFO 可同时查看常规访问记录。Nginx 和 Uvicorn 访问记录隐藏客户端地址、查询串、文件名和动态路径。按客户端地址排查时需使用本单位获授权的网络侧记录。日志仍应限制访问，外发前复核。第三方网关、客户端和历史日志需分别检查。

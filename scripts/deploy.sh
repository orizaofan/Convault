#!/usr/bin/env bash
# One-click deployment script for self-hosting Convault.
# Generates/updates .env (preserving existing DB/MinIO secrets), builds & starts
# Docker Compose services, and waits for /readyz health readiness.
#
# Usage:
#   ./scripts/deploy.sh -y                                  # Zero-prompt 1-click local deploy
#   ./scripts/deploy.sh -y --url https://convault.example.com --port 8080
#   ./scripts/deploy.sh                                     # Guided interactive 1-click deploy
#   ./scripts/deploy.sh -y --storage local --no-start       # Generate .env only

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE="${CONVAULT_ENV_FILE:-$ROOT_DIR/.env}"

NON_INTERACTIVE=0
NO_START=0
NO_BUILD=0
WAIT_SECONDS="${CONVAULT_READY_TIMEOUT:-120}"

usage() {
  cat <<'EOF'
Convault 一键部署脚本 / One-Click Deployment

用法 / Usage:
  ./scripts/deploy.sh [options]

常用选项 / Options:
  -y, --non-interactive       免交互一键部署（自动生成强随机密钥并默认优选内置 MinIO）
  --url <PUBLIC_BASE_URL>     对外访问地址（如 https://convault.example.com，默认 http://localhost:8080）
  --bind <ADDR>               宿主机监听地址（默认 127.0.0.1；局域网直连可填 0.0.0.0）
  --port <PORT>               宿主机监听端口（默认 8080）
  --storage <minio|local|s3>  文件存储后端（默认优选 minio；轻量单机可选 local）
  --admin <USERNAME>          初始管理员账号（默认 admin）
  --admin-password <PASS>     初始管理员密码（至少 10 位；不填则首次自动生成 16 位强密码）
  --no-build                  启动容器时跳过镜像构建（使用已有镜像）
  --no-start                  仅生成或更新 .env 配置，不拉起 Docker 容器
  --wait <SECONDS>            等待 /readyz 就绪的超时秒数（默认 120）
  -h, --help                  显示本帮助信息
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    -y|--non-interactive)
      NON_INTERACTIVE=1
      shift
      ;;
    --url)
      [[ $# -ge 2 ]] || { echo "[!] --url 需要参数" >&2; exit 2; }
      export PUBLIC_BASE_URL="$2"
      shift 2
      ;;
    --bind)
      [[ $# -ge 2 ]] || { echo "[!] --bind 需要参数" >&2; exit 2; }
      export CONVAULT_BIND="$2"
      shift 2
      ;;
    --port)
      [[ $# -ge 2 ]] || { echo "[!] --port 需要参数" >&2; exit 2; }
      export CONVAULT_PORT="$2"
      shift 2
      ;;
    --storage)
      [[ $# -ge 2 ]] || { echo "[!] --storage 需要参数 (minio|local|s3)" >&2; exit 2; }
      export STORAGE_CHOICE="$2"
      shift 2
      ;;
    --admin)
      [[ $# -ge 2 ]] || { echo "[!] --admin 需要参数" >&2; exit 2; }
      export ADMIN_USERNAME="$2"
      shift 2
      ;;
    --admin-password)
      [[ $# -ge 2 ]] || { echo "[!] --admin-password 需要参数" >&2; exit 2; }
      export ADMIN_PASSWORD="$2"
      shift 2
      ;;
    --no-build)
      NO_BUILD=1
      shift
      ;;
    --no-start)
      NO_START=1
      shift
      ;;
    --wait)
      [[ $# -ge 2 ]] || { echo "[!] --wait 需要秒数参数" >&2; exit 2; }
      WAIT_SECONDS="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "[!] 未知选项: $1 （使用 --help 查看用法）" >&2
      exit 2
      ;;
  esac
done

if [[ ! "$WAIT_SECONDS" =~ ^[1-9][0-9]*$ ]]; then
  echo "[!] --wait 需要正整数秒数。" >&2
  exit 2
fi

if ! python3 -c 'import sys; sys.exit(sys.version_info < (3, 9))' 2>/dev/null; then
  echo "[!] 请先安装 Python 3.9 或更高版本。" >&2
  exit 1
fi

if [[ "$NO_START" -eq 0 ]]; then
  if ! command -v docker >/dev/null 2>&1; then
    echo "[!] 未检测到 docker，请先安装 Docker Engine / Docker Desktop。" >&2
    exit 1
  fi
  if ! docker compose version >/dev/null 2>&1; then
    echo "[!] 未检测到 'docker compose' v2 插件，请升级 Docker 或安装 docker-compose-plugin。" >&2
    exit 1
  fi
  if ! docker info >/dev/null 2>&1; then
    echo "[!] 无法连接 Docker，请检查 Docker 是否已启动、当前上下文和用户权限。可运行 docker info 排查。" >&2
    exit 1
  fi
fi

export CONVAULT_ENV_FILE="$ENV_FILE"
if [[ "$NON_INTERACTIVE" -eq 1 ]]; then
  bash "$ROOT_DIR/scripts/setup.sh" --non-interactive
else
  bash "$ROOT_DIR/scripts/setup.sh"
fi

if [[ "$NO_START" -eq 1 ]]; then
  exit 0
fi

read_cfg() {
  python3 "$ROOT_DIR/scripts/setup_env.py" read "$ENV_FILE" "$1"
}

FINAL_URL="$(read_cfg PUBLIC_BASE_URL)"
FINAL_BIND="$(read_cfg CONVAULT_BIND)"
FINAL_PORT="$(read_cfg CONVAULT_PORT)"
FINAL_ADMIN="$(read_cfg ADMIN_USERNAME)"

COMPOSE_CMD=(docker compose --project-directory "$ROOT_DIR" --env-file "$ENV_FILE")
"${COMPOSE_CMD[@]}" config --quiet
if [[ "$NO_BUILD" -eq 0 ]]; then
  # Only migrate declares the app build. Build it before Compose resolves
  # the other services that share its local image.
  echo ">>> 正在构建镜像，首次构建需要联网。"
  if [[ "$(read_cfg COMPOSE_PROFILES)" == "minio" ]]; then
    echo ">>> 内置 MinIO 需要下载 Go 模块并编译服务端和客户端，首次构建可能较久。"
  fi
  "${COMPOSE_CMD[@]}" build
fi

echo ">>> 正在启动 Convault 服务栈..."
"${COMPOSE_CMD[@]}" up -d --no-build

PROBE_HOST="$FINAL_BIND"
if [[ -z "$PROBE_HOST" || "$PROBE_HOST" == "0.0.0.0" || "$PROBE_HOST" == "::" ]]; then
  PROBE_HOST="127.0.0.1"
fi
PROBE_URL="http://${PROBE_HOST}:${FINAL_PORT:-8080}/readyz"

echo ">>> 正在等待数据库与存储就绪 (${PROBE_URL})..."
READY=0
DEADLINE=$((SECONDS + WAIT_SECONDS))
while [[ $SECONDS -lt $DEADLINE ]]; do
  if python3 - "$PROBE_URL" <<'PY' >/dev/null 2>&1
import sys, urllib.request
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
with opener.open(sys.argv[1], timeout=2) as resp:
    sys.exit(0 if resp.status == 200 else 1)
PY
  then
    READY=1
    break
  fi
  sleep 2
done

echo ""
if [[ "$READY" -eq 1 ]]; then
  echo "============================================================"
  echo "  Convault 一键部署完成，服务已就绪！"
  echo "  Web 访问地址  : ${FINAL_URL}"
  echo "  MCP 接入端点  : ${FINAL_URL}/mcp"
  echo "  内置帮助中心  : ${FINAL_URL}/#/help"
  echo "  管理员用户名  : ${FINAL_ADMIN} （初始密码见上方输出或 ${ENV_FILE}）"
  echo "============================================================"
else
  echo "[!] 容器已启动，但在 ${WAIT_SECONDS}s 内尚未通过就绪检查: ${PROBE_URL}" >&2
  echo "    请运行 'docker compose ps' 与 'docker compose logs -f app migrate' 查看进度。" >&2
  exit 1
fi

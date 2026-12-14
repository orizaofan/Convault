#!/usr/bin/env bash
# Interactive (or --non-interactive) .env bootstrap wizard for self-hosting ConVault.
# Usage:
#   ./scripts/setup.sh
#   ./scripts/setup.sh --non-interactive

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE="${CONVAULT_ENV_FILE:-$ROOT_DIR/.env}"
NON_INTERACTIVE=0
if [[ "${1:-}" == "--non-interactive" || "${1:-}" == "-y" ]]; then
  NON_INTERACTIVE=1
fi

rand_alnum() {
  local len="${1:-32}"
  python3 - "$len" <<'PY'
import secrets, string, sys
alphabet = string.ascii_letters + string.digits
print("".join(secrets.choice(alphabet) for _ in range(int(sys.argv[1]))))
PY
}

read_existing() {
  local key="$1"
  python3 "$ROOT_DIR/scripts/setup_env.py" read "$ENV_FILE" "$key"
}

prompt_val() {
  local label="$1"
  local def="$2"
  local out=""
  if [[ "$NON_INTERACTIVE" -eq 1 ]]; then
    printf '%s' "$def"
    return
  fi
  read -r -p "$label [$def]: " out </dev/tty || true
  if [[ -z "${out// /}" ]]; then
    printf '%s' "$def"
  else
    printf '%s' "$out"
  fi
}

mb_to_bytes() {
  local mb="$1"
  python3 - "$mb" <<'PY'
import sys
from decimal import Decimal
raw = sys.argv[1].strip()
if not raw or raw == "0":
    print(0)
else:
    val = Decimal(raw)
    print(max(0, int(round(val * 1024 * 1024))))
PY
}

bytes_to_mb_default() {
  local b="$1"
  local fallback_mb="$2"
  if [[ -z "$b" ]]; then
    printf '%s' "$fallback_mb"
    return
  fi
  python3 - "$b" <<'PY'
import sys
from decimal import Decimal
b = int(sys.argv[1])
print(0 if b <= 0 else format(Decimal(b) / (1024 * 1024), 'f'))
PY
}

echo "============================================================"
echo "  ConVault 自部署初始化向导 / Self-Hosting Setup Wizard"
echo "============================================================"
if [[ -f "$ENV_FILE" ]]; then
  echo "检测到已有配置文件: $ENV_FILE （数据库与存储密钥将自动保留）"
fi
echo ""

# Preserve existing DB passwords so re-running setup.sh never breaks an initialized Postgres volume
PG_PW="$(read_existing POSTGRES_PASSWORD)"
APP_PW="$(read_existing APP_DB_PASSWORD)"
IDX_PW="$(read_existing INDEXER_DB_PASSWORD)"
[[ -z "$PG_PW" ]] && PG_PW="$(rand_alnum 32)"
[[ -z "$APP_PW" ]] && APP_PW="$(rand_alnum 32)"
[[ -z "$IDX_PW" ]] && IDX_PW="$(rand_alnum 32)"

PREVIOUS_PORT="$(read_existing CONVAULT_PORT)"
CUR_URL="$(read_existing PUBLIC_BASE_URL)"
CUR_BIND="${CONVAULT_BIND:-$(read_existing CONVAULT_BIND)}"
CUR_PORT="${CONVAULT_PORT:-$PREVIOUS_PORT}"
CUR_ADMIN="${ADMIN_USERNAME:-$(read_existing ADMIN_USERNAME)}"
CUR_ADMIN_PW="${ADMIN_PASSWORD:-$(read_existing ADMIN_PASSWORD)}"
CUR_PROFILES="${COMPOSE_PROFILES-$(read_existing COMPOSE_PROFILES)}"
CUR_PROFILES_SET="${COMPOSE_PROFILES+1}"
CUR_BLOB_BACKEND="${BLOB_BACKEND:-$(read_existing BLOB_BACKEND)}"
CUR_MINIO_URL="${MINIO_ENDPOINT_URL:-$(read_existing MINIO_ENDPOINT_URL)}"
CUR_MINIO_REGION="${MINIO_REGION:-$(read_existing MINIO_REGION)}"
CUR_MINIO_BUCKET="${MINIO_BUCKET:-$(read_existing MINIO_BUCKET)}"
CUR_MINIO_PREFIX="${MINIO_PREFIX-$(read_existing MINIO_PREFIX)}"
CUR_MINIO_ROOT_USER="${MINIO_ROOT_USER:-$(read_existing MINIO_ROOT_USER)}"
CUR_MINIO_ROOT_PW="${MINIO_ROOT_PASSWORD:-$(read_existing MINIO_ROOT_PASSWORD)}"
CUR_MINIO_AK="${MINIO_ACCESS_KEY:-$(read_existing MINIO_ACCESS_KEY)}"
CUR_MINIO_SK="${MINIO_SECRET_KEY:-$(read_existing MINIO_SECRET_KEY)}"
CUR_MINIO_INDEXER_AK="${MINIO_INDEXER_ACCESS_KEY:-$(read_existing MINIO_INDEXER_ACCESS_KEY)}"
CUR_MINIO_INDEXER_SK="${MINIO_INDEXER_SECRET_KEY:-$(read_existing MINIO_INDEXER_SECRET_KEY)}"
CUR_MINIO_PATH_STYLE="${MINIO_FORCE_PATH_STYLE:-$(read_existing MINIO_FORCE_PATH_STYLE)}"
CUR_MINIO_AUTO_BUCKET="${MINIO_AUTO_CREATE_BUCKET:-$(read_existing MINIO_AUTO_CREATE_BUCKET)}"
CUR_MINIO_CBIND="${MINIO_CONSOLE_BIND:-$(read_existing MINIO_CONSOLE_BIND)}"
CUR_MINIO_CPORT="${MINIO_CONSOLE_PORT:-$(read_existing MINIO_CONSOLE_PORT)}"
CUR_USER_Q="${DEFAULT_USER_QUOTA_BYTES:-$(read_existing DEFAULT_USER_QUOTA_BYTES)}"
CUR_SPACE_Q="${DEFAULT_SPACE_QUOTA_BYTES:-$(read_existing DEFAULT_SPACE_QUOTA_BYTES)}"
CUR_GID="${GOOGLE_CLIENT_ID:-$(read_existing GOOGLE_CLIENT_ID)}"
CUR_GSEC="${GOOGLE_CLIENT_SECRET:-$(read_existing GOOGLE_CLIENT_SECRET)}"
CUR_GDOM="${GOOGLE_ALLOWED_DOMAINS:-$(read_existing GOOGLE_ALLOWED_DOMAINS)}"
CUR_GMAILS="${GOOGLE_ALLOWED_EMAILS:-$(read_existing GOOGLE_ALLOWED_EMAILS)}"

echo "1) 访问地址与监听端口 / Public URL & Bind Port"
CONVAULT_BIND="$(prompt_val "   宿主机绑定地址 CONVAULT_BIND (反代填 127.0.0.1，局域网直连填 0.0.0.0)" "${CUR_BIND:-127.0.0.1}")"
CONVAULT_PORT="$(prompt_val "   宿主机监听端口 CONVAULT_PORT" "${CUR_PORT:-8080}")"
if [[ ! "$CONVAULT_PORT" =~ ^[1-9][0-9]{0,4}$ ]] || (( CONVAULT_PORT > 65535 )); then
  echo "[!] CONVAULT_PORT 必须是 1 到 65535 的整数。" >&2
  exit 2
fi
# Follow a changed port only for the previous auto-generated localhost URL.
if [[ -z "$CUR_URL" || "$CUR_URL" == "http://localhost:${PREVIOUS_PORT:-8080}" ]]; then
  CUR_URL="http://localhost:$CONVAULT_PORT"
fi
PUBLIC_BASE_URL="$(prompt_val "   对外访问地址 PUBLIC_BASE_URL (如 https://convault.example.com)" "${PUBLIC_BASE_URL:-$CUR_URL}")"
PUBLIC_BASE_URL="${PUBLIC_BASE_URL%/}"

echo ""
echo "2) 初始管理员账号 / Bootstrap Admin Account"
ADMIN_USERNAME="$(prompt_val "   管理员用户名 ADMIN_USERNAME" "${CUR_ADMIN:-admin}")"
GENERATED_ADMIN_PW=0
DEFAULT_ADMIN_PW="$CUR_ADMIN_PW"
if [[ -z "$DEFAULT_ADMIN_PW" || "$DEFAULT_ADMIN_PW" == change-me* ]]; then
  DEFAULT_ADMIN_PW="$(rand_alnum 16)"
  GENERATED_ADMIN_PW=1
fi
ADMIN_PASSWORD="$(prompt_val "   管理员初始密码 ADMIN_PASSWORD (至少 10 位，回车使用自动生成强密码)" "$DEFAULT_ADMIN_PW")"
while [[ ${#ADMIN_PASSWORD} -lt 10 ]]; do
  echo "   [!] 密码长度需至少 10 位。"
  if [[ "$NON_INTERACTIVE" -eq 1 ]]; then
    ADMIN_PASSWORD="$(rand_alnum 16)"
    GENERATED_ADMIN_PW=1
    break
  fi
  ADMIN_PASSWORD="$(prompt_val "   请重新输入 ADMIN_PASSWORD (至少 10 位)" "$(rand_alnum 16)")"
done

echo ""
echo "3) 持久化文件存储后端 / Durable File Storage（推荐优选 MinIO）"
echo "     [1] 内置 MinIO 对象存储（推荐优选：Docker Compose 一键拉起并自动建桶）"
echo "     [2] 外部已有 MinIO / S3 兼容对象存储"
echo "     [3] 本地磁盘目录 (/data/blobs)"

lc() {
  printf '%s' "$1" | tr '[:upper:]' '[:lower:]'
}

# Determine default storage choice (1 = bundled MinIO preferred on fresh setup).
STORAGE_DEF="1"
if [[ -n "${STORAGE_CHOICE:-}" ]]; then
  case "$(lc "$STORAGE_CHOICE")" in
    1|minio|bundled) STORAGE_DEF="1" ;;
    2|external|s3)   STORAGE_DEF="2" ;;
    3|local|disk)    STORAGE_DEF="3" ;;
    *) echo "[!] --storage 请选择 minio、local 或 s3。" >&2; exit 2 ;;
  esac
elif [[ "$(lc "$CUR_BLOB_BACKEND")" == "local" || ( -f "$ENV_FILE" && -z "$CUR_BLOB_BACKEND" ) ]]; then
  STORAGE_DEF="3"
elif [[ "$(lc "$CUR_BLOB_BACKEND")" == "minio" || "$(lc "$CUR_BLOB_BACKEND")" == "s3" ]]; then
  if [[ -n "$CUR_PROFILES_SET" && -z "$CUR_PROFILES" ]]; then
    STORAGE_DEF="2"
  elif [[ -z "$CUR_PROFILES" && -n "$CUR_MINIO_URL" && "$CUR_MINIO_URL" != "http://minio:9000" ]]; then
    STORAGE_DEF="2"
  else
    STORAGE_DEF="1"
  fi
fi

PICKED_STORAGE="$(prompt_val "   选择存储方案 (1=内置 MinIO [优选], 2=外部 MinIO/S3, 3=本地磁盘)" "$STORAGE_DEF")"
case "$(lc "$PICKED_STORAGE")" in
  2|external|s3) STORAGE_MODE="external" ;;
  3|local|disk)  STORAGE_MODE="local" ;;
  1|minio|bundled) STORAGE_MODE="bundled_minio" ;;
  *) echo "[!] 请选择 1、2 或 3。" >&2; exit 2 ;;
esac

GENERATED_MINIO_PW=0
MINIO_ROOT_USER="${CUR_MINIO_ROOT_USER:-convault}"
MINIO_ROOT_PASSWORD="${CUR_MINIO_ROOT_PW:-}"
if [[ -z "$MINIO_ROOT_PASSWORD" || "$MINIO_ROOT_PASSWORD" == change-me* ]]; then
  MINIO_ROOT_PASSWORD="$(rand_alnum 32)"
  if [[ "$STORAGE_MODE" == "bundled_minio" ]]; then
    GENERATED_MINIO_PW=1
  fi
fi
MINIO_INDEXER_ACCESS_KEY="$CUR_MINIO_INDEXER_AK"
MINIO_INDEXER_SECRET_KEY="$CUR_MINIO_INDEXER_SK"
MINIO_REGION="${CUR_MINIO_REGION:-us-east-1}"
MINIO_BUCKET="${CUR_MINIO_BUCKET:-convault-blobs}"
MINIO_PREFIX="${CUR_MINIO_PREFIX:-}"
MINIO_FORCE_PATH_STYLE="${CUR_MINIO_PATH_STYLE:-true}"
MINIO_AUTO_CREATE_BUCKET="${CUR_MINIO_AUTO_BUCKET:-true}"
MINIO_CONSOLE_BIND="${CUR_MINIO_CBIND:-127.0.0.1}"
MINIO_CONSOLE_PORT="${CUR_MINIO_CPORT:-9001}"

if [[ "$STORAGE_MODE" == "bundled_minio" ]]; then
  COMPOSE_PROFILES="minio"
  BLOB_BACKEND="minio"
  MINIO_ENDPOINT_URL="http://minio:9000"
  MINIO_BUCKET="$(prompt_val "   MinIO 存储桶名称 MINIO_BUCKET" "$MINIO_BUCKET")"
  MINIO_CONSOLE_BIND="$(prompt_val "   MinIO 控制台宿主机绑定地址 MINIO_CONSOLE_BIND" "$MINIO_CONSOLE_BIND")"
  MINIO_CONSOLE_PORT="$(prompt_val "   MinIO 控制台宿主机端口 MINIO_CONSOLE_PORT" "$MINIO_CONSOLE_PORT")"
  MINIO_INDEXER_ACCESS_KEY="${MINIO_INDEXER_ACCESS_KEY:-convault-indexer}"
  if [[ -z "$MINIO_INDEXER_SECRET_KEY" || "$MINIO_INDEXER_SECRET_KEY" == change-me* ]]; then
    MINIO_INDEXER_SECRET_KEY="$(rand_alnum 32)"
  fi
  MINIO_ACCESS_KEY="$MINIO_ROOT_USER"
  MINIO_SECRET_KEY="$MINIO_ROOT_PASSWORD"
  STORAGE_SUMMARY="内置 MinIO 对象存储 (bucket: ${MINIO_BUCKET}, 控制台: http://${MINIO_CONSOLE_BIND}:${MINIO_CONSOLE_PORT})"
elif [[ "$STORAGE_MODE" == "external" ]]; then
  COMPOSE_PROFILES=""
  BLOB_BACKEND="minio"
  DEF_EXT_URL="$CUR_MINIO_URL"
  if [[ -z "$DEF_EXT_URL" || "$DEF_EXT_URL" == "http://minio:9000" ]]; then
    DEF_EXT_URL="https://minio.example.com:9000"
  fi
  MINIO_ENDPOINT_URL="$(prompt_val "   外部 MinIO/S3 地址 MINIO_ENDPOINT_URL" "$DEF_EXT_URL")"
  MINIO_BUCKET="$(prompt_val "   存储桶名称 MINIO_BUCKET" "$MINIO_BUCKET")"
  MINIO_REGION="$(prompt_val "   区域 MINIO_REGION" "$MINIO_REGION")"
  MINIO_PREFIX="$(prompt_val "   对象键前缀 MINIO_PREFIX (可选，留空为桶根目录)" "$MINIO_PREFIX")"
  MINIO_ACCESS_KEY="$(prompt_val "   MINIO_ACCESS_KEY" "${CUR_MINIO_AK:-}")"
  DEF_EXT_SK="$CUR_MINIO_SK"
  [[ "$DEF_EXT_SK" == change-me* ]] && DEF_EXT_SK=""
  MINIO_SECRET_KEY="$(prompt_val "   MINIO_SECRET_KEY" "$DEF_EXT_SK")"
  MINIO_FORCE_PATH_STYLE="$(prompt_val "   启用 Path-Style 访问 MINIO_FORCE_PATH_STYLE (MinIO 填 true)" "$MINIO_FORCE_PATH_STYLE")"
  MINIO_AUTO_CREATE_BUCKET="$(prompt_val "   桶不存在时自动创建 MINIO_AUTO_CREATE_BUCKET (true/false)" "$MINIO_AUTO_CREATE_BUCKET")"
  STORAGE_SUMMARY="外部 MinIO / S3 (${MINIO_ENDPOINT_URL}, bucket: ${MINIO_BUCKET})"
else
  COMPOSE_PROFILES=""
  BLOB_BACKEND="local"
  MINIO_ENDPOINT_URL="${CUR_MINIO_URL:-http://minio:9000}"
  MINIO_ACCESS_KEY="${CUR_MINIO_AK:-$MINIO_ROOT_USER}"
  MINIO_SECRET_KEY="${CUR_MINIO_SK:-}"
  if [[ -z "$MINIO_SECRET_KEY" || "$MINIO_SECRET_KEY" == change-me* ]]; then
    MINIO_SECRET_KEY="$MINIO_ROOT_PASSWORD"
  fi
  STORAGE_SUMMARY="本地磁盘目录 (/data/blobs)"
fi

echo ""
echo "4) 默认存储配额（管理员本人不限额；部署后可在后台随时修改）"
DEF_USER_MB="$(bytes_to_mb_default "$CUR_USER_Q" "2048")"
DEF_SPACE_MB="$(bytes_to_mb_default "$CUR_SPACE_Q" "5120")"
USER_QUOTA_MB="$(prompt_val "   受邀新用户默认空间限额 (单位 MB，0 = 不限，2048 = 2 GB)" "$DEF_USER_MB")"
SPACE_QUOTA_MB="$(prompt_val "   新建共享项目空间默认限额 (单位 MB，0 = 不限，5120 = 5 GB)" "$DEF_SPACE_MB")"
DEFAULT_USER_QUOTA_BYTES="$(mb_to_bytes "$USER_QUOTA_MB")"
DEFAULT_SPACE_QUOTA_BYTES="$(mb_to_bytes "$SPACE_QUOTA_MB")"

echo ""
echo "5) Google 登录配置（可选，留空将自动隐藏 Google 登录按钮）"
GOOGLE_CLIENT_ID="$CUR_GID"
GOOGLE_CLIENT_SECRET="$CUR_GSEC"
GOOGLE_ALLOWED_DOMAINS="$CUR_GDOM"
GOOGLE_ALLOWED_EMAILS="$CUR_GMAILS"

ENABLE_GOOGLE_DEF="n"
[[ -n "$CUR_GID" ]] && ENABLE_GOOGLE_DEF="y"
ENABLE_GOOGLE="$(prompt_val "   是否配置 Google OAuth 登录？(y/n)" "$ENABLE_GOOGLE_DEF")"
if [[ "$ENABLE_GOOGLE" =~ ^[Yy]$ ]]; then
  ORIGIN_ONLY="$(python3 - "$PUBLIC_BASE_URL" <<'PY'
import sys
from urllib.parse import urlsplit
u = urlsplit(sys.argv[1])
print(f"{u.scheme}://{u.netloc}")
PY
)"
  echo "   --------------------------------------------------------"
  echo "   请在 Google Cloud Console -> Credentials -> Web application 中填入："
  echo "     Authorized JavaScript origins : $ORIGIN_ONLY"
  echo "     Authorized redirect URIs      : ${ORIGIN_ONLY}/api/auth/google/callback"
  echo "   --------------------------------------------------------"
  GOOGLE_CLIENT_ID="$(prompt_val "   GOOGLE_CLIENT_ID" "${CUR_GID:-}")"
  GOOGLE_CLIENT_SECRET="$(prompt_val "   GOOGLE_CLIENT_SECRET" "${CUR_GSEC:-}")"
  GOOGLE_ALLOWED_DOMAINS="$(prompt_val "   允许免邀请直接注册的企业域名 GOOGLE_ALLOWED_DOMAINS (逗号分隔，留空保持严格邀请制)" "${CUR_GDOM:-}")"
  GOOGLE_ALLOWED_EMAILS="$(prompt_val "   允许免邀请直接注册的指定邮箱 GOOGLE_ALLOWED_EMAILS (逗号分隔，可选)" "${CUR_GMAILS:-}")"
else
  GOOGLE_CLIENT_ID=""
  GOOGLE_CLIENT_SECRET=""
fi

# Pass values as data, not shell source. Existing unrelated settings remain byte-for-byte intact.
export PG_PW APP_PW IDX_PW ADMIN_USERNAME ADMIN_PASSWORD PUBLIC_BASE_URL
export CONVAULT_BIND CONVAULT_PORT
export COMPOSE_PROFILES BLOB_BACKEND MINIO_ENDPOINT_URL MINIO_REGION MINIO_BUCKET MINIO_PREFIX
export MINIO_ROOT_USER MINIO_ROOT_PASSWORD MINIO_ACCESS_KEY MINIO_SECRET_KEY
export MINIO_INDEXER_ACCESS_KEY MINIO_INDEXER_SECRET_KEY
export MINIO_FORCE_PATH_STYLE MINIO_AUTO_CREATE_BUCKET MINIO_CONSOLE_BIND MINIO_CONSOLE_PORT
export DEFAULT_USER_QUOTA_BYTES DEFAULT_SPACE_QUOTA_BYTES
export GOOGLE_CLIENT_ID GOOGLE_CLIENT_SECRET GOOGLE_ALLOWED_DOMAINS GOOGLE_ALLOWED_EMAILS
python3 "$ROOT_DIR/scripts/setup_env.py" write "$ENV_FILE"


echo ""
echo "============================================================"
echo "  配置已写入: $ENV_FILE (权限 600)"
echo "  外部访问地址  : $PUBLIC_BASE_URL"
echo "  宿主机监听    : ${CONVAULT_BIND}:${CONVAULT_PORT}"
echo "  管理员账号    : $ADMIN_USERNAME"
if [[ "$GENERATED_ADMIN_PW" -eq 1 ]]; then
  echo "  管理员初始密码: $ADMIN_PASSWORD   (请妥善保存)"
fi
echo "  文件存储后端  : $STORAGE_SUMMARY"
if [[ "$GENERATED_MINIO_PW" -eq 1 ]]; then
  echo "  MinIO 账号密码: ${MINIO_ROOT_USER} / ${MINIO_ROOT_PASSWORD}   (已写入 .env)"
fi
echo "  新用户默认配额: ${USER_QUOTA_MB} MB  |  共享空间默认配额: ${SPACE_QUOTA_MB} MB"
echo ""
echo "  下一步启动服务："
echo "    docker compose build && docker compose up -d --no-build"
echo "============================================================"

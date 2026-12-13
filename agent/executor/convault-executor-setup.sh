#!/bin/sh
# Optional runner for a Convault executor on a Linux machine with systemd (docs/executor-runner.md).
# Nothing happens unless you run one of these commands yourself, as root:
#
#   plan      [--instances N] [--memory-mb M] [--reserve-mb R] [--min-mb M]   what this machine can safely give (read-only)
#   install   --name NAME --user USER --url URL --token-file FILE [--agent codex|custom] [--agent-cmd CMD]
#             [--capabilities text,python] [--interval MIN] [--instances N] [--memory-mb M] [--reserve-mb R]
#   start     --name NAME        enable and start its timer (polls begin)
#   stop      --name NAME        stop the timer and any running poll (the agent is asked to end first)
#   status    --name NAME        timer, last poll, enforced limits
#   uninstall --name NAME [--purge]   remove units and settings; --purge also removes its work directory
#
# install writes files and reloads systemd but starts nothing. The token is copied to a file only root
# and the agent's account can read (0640); it is never in a prompt, command line or log.
set -eu

LIB=/usr/local/lib/convault-executor
ETC=/etc/convault-executor
UNITS=/etc/systemd/system
SLOTS=/var/lib/convault-executor-slots
HERE=$(cd "$(dirname "$0")" && pwd)
KIT="convault-executor-run convault-executor@.service convault-executor@.timer convault-executors.slice executor-prompt.txt"

die() { echo "convault-executor-setup: $*" >&2; exit 1; }
need_root() { [ "$(id -u)" = 0 ] || die "run as root (sudo)"; }
valid_name() { printf '%s' "$1" | grep -Eq '^[a-z0-9][a-z0-9_-]{0,31}$' || die "--name: lowercase letters, digits, - and _"; }
valid_pos_int() { printf '%s' "$2" | grep -Eq '^[1-9][0-9]*$' || die "$1: positive integer required"; }
NL='
'
CR=$(printf '\r')
no_ctrl() {
  case "$2" in
    *"$NL"*|*"$CR"*) die "$1: newlines are not allowed" ;;
  esac
}
valid_limit() { printf '%s' "$2" | grep -Eq '^[0-9]+[KMGT%]?$' || die "unexpected plan value for $1: $2"; }
parse_plan_env() {
  SLICE_MEMORYMAX= SLICE_CPUQUOTA= SLICE_TASKSMAX=
  INSTANCE_MEMORYMAX= INSTANCE_CPUQUOTA= INSTANCE_TASKSMAX=
  while IFS='=' read -r k v; do
    [ -z "$k" ] && continue
    case "$k" in
      SLICE_MEMORYMAX) valid_limit "$k" "$v"; SLICE_MEMORYMAX=$v ;;
      SLICE_CPUQUOTA) valid_limit "$k" "$v"; SLICE_CPUQUOTA=$v ;;
      SLICE_TASKSMAX) valid_limit "$k" "$v"; SLICE_TASKSMAX=$v ;;
      INSTANCE_MEMORYMAX) valid_limit "$k" "$v"; INSTANCE_MEMORYMAX=$v ;;
      INSTANCE_CPUQUOTA) valid_limit "$k" "$v"; INSTANCE_CPUQUOTA=$v ;;
      INSTANCE_TASKSMAX) valid_limit "$k" "$v"; INSTANCE_TASKSMAX=$v ;;
      PLAN_SUPPORTED) ;;
      *) die "unexpected key from plan output: $k" ;;
    esac
  done
  [ -n "$SLICE_MEMORYMAX" ] && [ -n "$SLICE_CPUQUOTA" ] && [ -n "$SLICE_TASKSMAX" ] &&
    [ -n "$INSTANCE_MEMORYMAX" ] && [ -n "$INSTANCE_CPUQUOTA" ] && [ -n "$INSTANCE_TASKSMAX" ] ||
    die "incomplete plan output"
}

cmd=${1:-}; [ -n "$cmd" ] && shift || true
NAME= USER_= URL= TOKEN_FILE= AGENT=codex AGENT_CMD= CAPS= INTERVAL=5 INSTANCES=1 MEMORY_MB= RESERVE_MB= MIN_MB= PURGE=
while [ $# -gt 0 ]; do
  case "$1" in
    --name) NAME=$2; shift 2 ;;
    --user) USER_=$2; shift 2 ;;
    --url) URL=$2; shift 2 ;;
    --token-file) TOKEN_FILE=$2; shift 2 ;;
    --agent) AGENT=$2; shift 2 ;;
    --agent-cmd) AGENT_CMD=$2; shift 2 ;;
    --capabilities) CAPS=$2; shift 2 ;;
    --interval) INTERVAL=$2; shift 2 ;;
    --instances) INSTANCES=$2; shift 2 ;;
    --memory-mb) MEMORY_MB=$2; shift 2 ;;
    --reserve-mb) RESERVE_MB=$2; shift 2 ;;
    --min-mb) MIN_MB=$2; shift 2 ;;
    --purge) PURGE=1; shift ;;
    *) die "unknown option $1" ;;
  esac
done

helper() {  # the helper next to this script, or the installed copy
  if [ -f "$HERE/convault_workspace.py" ]; then echo "$HERE/convault_workspace.py"; else echo "$LIB/convault_workspace.py"; fi
}
fetch_kit() {  # use the files next to this script; otherwise download them over HTTPS from the Convault server
  mkdir -p "$1"
  origin=
  for f in $KIT convault_workspace.py; do
    if [ -f "$HERE/$f" ]; then
      cp "$HERE/$f" "$1/$f"
    else
      if [ -z "$origin" ]; then
        printf '%s' "$URL" | grep -Eq '^https://[^/[:space:]]+' ||
          die "--url must start with https:// when downloading executor files remotely (or run from a local checkout)"
        origin=$(printf '%s' "$URL" | sed -E 's#^(https://[^/]+).*#\1#')
      fi
      if [ "$f" = convault_workspace.py ]; then curl -fsS --proto '=https' -o "$1/$f" "$origin/agent/convault_workspace.py"
      else curl -fsS --proto '=https' -o "$1/$f" "$origin/agent/executor/$f"; fi
    fi
  done
}

case "$cmd" in
  plan)
    out=$(python3 -I "$(helper)" plan --instances "$INSTANCES" --work-dir /var/lib ${MEMORY_MB:+--memory-mb "$MEMORY_MB"} ${RESERVE_MB:+--reserve-mb "$RESERVE_MB"} ${MIN_MB:+--min-mb "$MIN_MB"}) && rc=0 || rc=$?
    echo "$out"
    [ $rc = 0 ] && echo "This machine can run $INSTANCES executor(s) with the limits above." ||
      echo "Not supported as planned: see \"problems\". Nothing was changed."
    exit $rc
    ;;
  install)
    need_root; valid_name "$NAME"
    [ -n "$USER_" ] && id "$USER_" >/dev/null 2>&1 || die "--user: an existing account that runs the agent"
    [ -n "$URL" ] || die "--url: the Convault MCP URL, e.g. https://convault.example/mcp"
    no_ctrl "--url" "$URL"
    no_ctrl "--agent-cmd" "$AGENT_CMD"
    no_ctrl "--capabilities" "$CAPS"
    valid_pos_int "--interval" "$INTERVAL"
    valid_pos_int "--instances" "$INSTANCES"
    [ -z "$MEMORY_MB" ] || valid_pos_int "--memory-mb" "$MEMORY_MB"
    [ -z "$RESERVE_MB" ] || valid_pos_int "--reserve-mb" "$RESERVE_MB"
    [ -z "$MIN_MB" ] || valid_pos_int "--min-mb" "$MIN_MB"
    [ -n "$TOKEN_FILE" ] && [ -r "$TOKEN_FILE" ] || die "--token-file: a file containing only the executor token"
    case "$AGENT" in codex) ;; custom) [ -n "$AGENT_CMD" ] || die "--agent custom needs --agent-cmd" ;; *) die "--agent codex|custom" ;; esac
    command -v systemctl >/dev/null || die "systemd is required"
    command -v python3 >/dev/null || die "python3 is required"
    if [ "$AGENT" = codex ]; then
      su -s /bin/sh "$USER_" -c 'command -v codex' >/dev/null || die "codex is not on $USER_'s PATH; log in once with codex as $USER_ first"
    fi
    tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
    fetch_kit "$tmp"
    vals=$(python3 -I "$tmp/convault_workspace.py" plan --format env --instances "$INSTANCES" --work-dir /var/lib \
      ${MEMORY_MB:+--memory-mb "$MEMORY_MB"} ${RESERVE_MB:+--reserve-mb "$RESERVE_MB"} ${MIN_MB:+--min-mb "$MIN_MB"}) || {
      python3 -I "$tmp/convault_workspace.py" plan --instances "$INSTANCES" --work-dir /var/lib \
        ${MEMORY_MB:+--memory-mb "$MEMORY_MB"} ${RESERVE_MB:+--reserve-mb "$RESERVE_MB"} ${MIN_MB:+--min-mb "$MIN_MB"} >&2 || true
      die "this machine cannot run the executor safely as planned (see problems above); nothing was installed"; }
    parse_plan_env <<EOF
$vals
EOF
    install -d -m 0755 "$LIB" "$UNITS/convault-executors.slice.d" "$UNITS/convault-executor@$NAME.service.d" "$UNITS/convault-executor@$NAME.timer.d"
    install -d -m 0755 "$ETC"
    install -d -m 1777 "$SLOTS"
    install -m 0755 "$tmp/convault-executor-run" "$LIB/convault-executor-run"
    install -m 0644 "$tmp/convault_workspace.py" "$tmp/executor-prompt.txt" "$LIB/"
    install -m 0644 "$tmp/convault-executor@.service" "$tmp/convault-executor@.timer" "$tmp/convault-executors.slice" "$UNITS/"
    install -m 0400 -o "$USER_" -g root "$TOKEN_FILE" "$ETC/$NAME.token"
    (
      umask 077
      {
        echo "# Convault executor $NAME (no secrets here; the token is $ETC/$NAME.token)"
        echo "CONVAULT_URL=$URL"
        echo "AGENT=$AGENT"
        [ -n "$AGENT_CMD" ] && printf 'AGENT_CMD=%s\n' "$AGENT_CMD"
        [ -n "$CAPS" ] && echo "CONVAULT_CAPABILITIES=$CAPS"
        echo "CONVAULT_MAX_CONCURRENT=1"
        echo "CONVAULT_HOST_SLOTS=$INSTANCES"
        echo "CONVAULT_SLOT_DIR=$SLOTS"
      } >"$ETC/$NAME.env"
    )
    printf '[Slice]\nMemoryMax=%s\nCPUQuota=%s\nTasksMax=%s\n' "$SLICE_MEMORYMAX" "$SLICE_CPUQUOTA" "$SLICE_TASKSMAX" \
      >"$UNITS/convault-executors.slice.d/limits.conf"
    printf '[Service]\nUser=%s\nMemoryMax=%s\nCPUQuota=%s\nTasksMax=%s\n' "$USER_" \
      "$INSTANCE_MEMORYMAX" "$INSTANCE_CPUQUOTA" "$INSTANCE_TASKSMAX" \
      >"$UNITS/convault-executor@$NAME.service.d/limits.conf"
    printf '[Timer]\nOnUnitInactiveSec=%smin\n' "$INTERVAL" >"$UNITS/convault-executor@$NAME.timer.d/interval.conf"
    chmod 0644 "$UNITS/convault-executors.slice.d/limits.conf" \
      "$UNITS/convault-executor@$NAME.service.d/limits.conf" \
      "$UNITS/convault-executor@$NAME.timer.d/interval.conf"
    systemctl daemon-reload
    echo "Installed executor $NAME (runs as $USER_; whole process tree limited to $INSTANCE_MEMORYMAX memory, CPU $INSTANCE_CPUQUOTA)."
    echo "Nothing is running yet. Start polling with:  sh $0 start --name $NAME"
    ;;
  start)
    need_root; valid_name "$NAME"
    systemctl enable --now "convault-executor@$NAME.timer"
    echo "Polling started: each poll begins a few minutes after the previous one ended. Stop with: sh $0 stop --name $NAME"
    ;;
  stop)
    need_root; valid_name "$NAME"
    systemctl disable --now "convault-executor@$NAME.timer" || true
    systemctl stop "convault-executor@$NAME.service" || true
    echo "Stopped. A task it was working on stays in Convault; its lease runs out and it can be claimed again."
    ;;
  status)
    valid_name "$NAME"
    systemctl list-timers "convault-executor@$NAME.timer" --no-pager || true
    systemctl show "convault-executor@$NAME.service" -p ActiveState -p Result -p ExecMainStartTimestamp \
      -p MemoryMax -p MemoryPeak -p CPUQuotaPerSecUSec -p TasksMax --no-pager 2>/dev/null || true
    journalctl -u "convault-executor@$NAME.service" -n 8 --no-pager -o cat 2>/dev/null || true
    ;;
  uninstall)
    need_root; valid_name "$NAME"
    systemctl disable --now "convault-executor@$NAME.timer" 2>/dev/null || true
    systemctl stop "convault-executor@$NAME.service" 2>/dev/null || true
    rm -rf "$UNITS/convault-executor@$NAME.service.d" "$UNITS/convault-executor@$NAME.timer.d" "$ETC/$NAME.env" "$ETC/$NAME.token"
    [ -n "$PURGE" ] && rm -rf "/var/lib/convault-executor/$NAME"
    if ! ls "$ETC"/*.env >/dev/null 2>&1; then  # the last executor here: remove the shared files too
      rm -rf "$UNITS/convault-executor@.service" "$UNITS/convault-executor@.timer" "$UNITS/convault-executors.slice" \
        "$UNITS/convault-executors.slice.d" "$LIB" "$SLOTS"
      rmdir "$ETC" 2>/dev/null || true
    fi
    systemctl daemon-reload
    echo "Removed executor $NAME.${PURGE:+ Its work directory was deleted.} The token is not revoked: revoke it in Convault → 设置 → 智能体访问令牌 if it is no longer needed."
    ;;
  *)
    sed -n '2,15p' "$0"; exit 64 ;;
esac

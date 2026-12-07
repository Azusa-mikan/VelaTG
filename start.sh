#!/usr/bin/env bash
set -uo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
cd "$SCRIPT_DIR"

LOOP=0
EXTRA_ARGS=()

print_usage() {
  cat <<'EOF'
用法: ./start.sh [--loop] [透传给 main.py 的参数...]

选项:
  --loop        启用自动重启模式；收到 Ctrl+C (SIGINT) 时重启进程而不是退出
                如需完全停止，请按 Ctrl+\ (SIGQUIT) 或发送 SIGTERM
  -h, --help    显示此帮助信息
EOF
}

while (($# > 0)); do
  case "$1" in
    --loop)
      LOOP=1
      shift
      ;;
    -h|--help)
      print_usage
      exit 0
      ;;
    --)
      shift
      EXTRA_ARGS+=("$@")
      break
      ;;
    *)
      EXTRA_ARGS+=("$1")
      shift
      ;;
  esac
done

if (( LOOP == 0 )); then
  exec uv run main.py "${EXTRA_ARGS[@]}"
fi

STOP_REQUESTED=0
INTERRUPTED=0

handle_sigint() {
  INTERRUPTED=1
  echo "[start.sh] 收到 SIGINT (Ctrl+C)，准备自动重启..."
}

handle_stop() {
  STOP_REQUESTED=1
  echo "[start.sh] 收到退出信号，正在停止..."
  exit 0
}

trap handle_sigint INT
trap handle_stop TERM QUIT

echo "[start.sh] Loop 模式已启动：Ctrl+C 将自动重启；停止请按 Ctrl+\\ 或发送 SIGTERM"

while (( STOP_REQUESTED == 0 )); do
  INTERRUPTED=0
  exit_code=0
  uv run main.py "${EXTRA_ARGS[@]}" || exit_code=$?

  if (( STOP_REQUESTED != 0 )); then
    break
  fi

  if (( INTERRUPTED != 0 )); then
    echo "[start.sh] 进程已中断（退出码 ${exit_code}），1 秒后自动重启..."
  else
    echo "[start.sh] 进程已退出（退出码 ${exit_code}），1 秒后自动重启..."
  fi

  sleep 1 || true
done

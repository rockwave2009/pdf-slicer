#!/bin/bash
# PDF 页面截取器 · 启动脚本
# 用法：./start.sh     或     bash start.sh
# 说明：服务在前台运行，启动后会自动打开浏览器；按 Ctrl + C 或执行 ./stop.sh 停止。

set -u
cd "$(dirname "$0")" || exit 1

PID_FILE=".run/server.pid"

find_node() {
  local candidate
  for candidate in "$(command -v node 2>/dev/null)" \
                   /opt/homebrew/bin/node \
                   /usr/local/bin/node \
                   "$HOME/.volta/bin/node" \
                   "$HOME/.local/share/fnm/aliases/default/bin/node"; do
    if [ -n "$candidate" ] && [ -x "$candidate" ]; then
      echo "$candidate"
      return 0
    fi
  done
  if [ -d "$HOME/.nvm/versions/node" ]; then
    candidate="$HOME/.nvm/versions/node/$(ls "$HOME/.nvm/versions/node" | sort -V | tail -1)/bin/node"
    if [ -x "$candidate" ]; then
      echo "$candidate"
      return 0
    fi
  fi
  return 1
}

# 判断 pid 是否确实是本项目的服务，避免 pid 被系统复用后误判
is_ours() {
  local pid="$1"
  [ -n "$pid" ] || return 1
  kill -0 "$pid" 2>/dev/null || return 1
  case "$(ps -p "$pid" -o command= 2>/dev/null)" in
    *"$PWD/server.js"*) return 0 ;;
    *) return 1 ;;
  esac
}

NODE_BIN="$(find_node)"
if [ -z "$NODE_BIN" ]; then
  echo "❌ 没有找到 Node.js。"
  echo "   请先安装（https://nodejs.org 或 brew install node）后重试。"
  exit 1
fi

# 幂等：已经在运行就只重新打开界面
if [ -f "$PID_FILE" ]; then
  PID="$(sed -n 1p "$PID_FILE")"
  PORT="$(sed -n 2p "$PID_FILE")"
  if is_ours "$PID"; then
    echo "✓ PDF 页面截取器已经在运行：http://127.0.0.1:${PORT:-4380}"
    [ -n "$PORT" ] && open "http://127.0.0.1:$PORT" 2>/dev/null
    exit 0
  fi
  rm -f "$PID_FILE"
fi

mkdir -p .run
exec "$NODE_BIN" "$PWD/server.js"

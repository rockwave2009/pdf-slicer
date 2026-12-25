#!/bin/bash
# PDF 页面截取器 · 停止脚本
# 用法：./stop.sh     或     bash stop.sh

set -u
cd "$(dirname "$0")" || exit 1

PID_FILE=".run/server.pid"
STOPPED=0

is_ours() {
  local pid="$1"
  [ -n "$pid" ] || return 1
  kill -0 "$pid" 2>/dev/null || return 1
  case "$(ps -p "$pid" -o command= 2>/dev/null)" in
    *"$PWD/server.js"*) return 0 ;;
    *) return 1 ;;
  esac
}

stop_pid() {
  local pid="$1"
  is_ours "$pid" || return 1
  kill -TERM "$pid" 2>/dev/null || true
  for _ in $(seq 1 20); do
    kill -0 "$pid" 2>/dev/null || return 0
    sleep 0.15
  done
  kill -KILL "$pid" 2>/dev/null || true
  return 0
}

if [ -f "$PID_FILE" ]; then
  PID="$(sed -n 1p "$PID_FILE")"
  PORT="$(sed -n 2p "$PID_FILE")"
  if stop_pid "$PID"; then
    STOPPED=1
    echo "已停止服务（端口 ${PORT:-未知}）"
  fi
  rm -f "$PID_FILE"
fi

# 兜底：pid 文件丢失时，只按本项目的绝对路径匹配，避免误杀其他 node 程序
LEFTOVER="$(pgrep -f "$PWD/server.js" 2>/dev/null || true)"
if [ -n "$LEFTOVER" ]; then
  echo "$LEFTOVER" | while read -r p; do
    if [ -n "$p" ] && is_ours "$p"; then
      kill -TERM "$p" 2>/dev/null || true
    fi
  done
  for _ in $(seq 1 20); do
    [ -z "$(pgrep -f "$PWD/server.js" 2>/dev/null || true)" ] && break
    sleep 0.15
  done
  LEFTOVER="$(pgrep -f "$PWD/server.js" 2>/dev/null || true)"
  if [ -n "$LEFTOVER" ]; then
    echo "$LEFTOVER" | while read -r p; do
      if [ -n "$p" ] && is_ours "$p"; then
        kill -KILL "$p" 2>/dev/null || true
      fi
    done
  fi
  STOPPED=1
  echo "已结束残留的服务进程"
fi

if [ "$STOPPED" = "1" ]; then
  echo "PDF 页面截取器已关闭。"
else
  echo "PDF 页面截取器当前没有在运行。"
fi

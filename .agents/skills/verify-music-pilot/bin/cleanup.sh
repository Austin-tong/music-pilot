#!/usr/bin/env bash
# 收尾：只停本轮启动的进程，校验证据完好，报告仍被占用的端口。
# 用法：bash .agents/skills/verify-music-pilot/bin/cleanup.sh <run-dir>
# 不变量：只杀 <run-dir>/pids 里记录的进程；绝不删除任何证据；绝不 pkill/killall。
set -uo pipefail

usage() { echo "用法: cleanup.sh <run-dir>" >&2; exit 2; }
[ "$#" -eq 1 ] || usage
RUN_DIR="$1"
[ -d "$RUN_DIR" ] || { echo "run 目录不存在：$RUN_DIR" >&2; exit 1; }
RUN_DIR="$(cd "$RUN_DIR" && pwd)"
PIDS_FILE="$RUN_DIR/pids"
SKILL_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

STATUS=0

echo "== 1) 停本轮进程 =="
if [ ! -f "$PIDS_FILE" ]; then
  echo "没有 $PIDS_FILE：本轮没有启动服务，什么都不停。"
else
  while IFS= read -r raw; do
    line="${raw%%#*}"
    line="$(printf '%s' "$line" | tr -d '[:space:]')"
    [ -n "$line" ] || continue
    case "$line" in
      *[!0-9]*) echo "跳过非数字 pid 行: $raw"; continue ;;
    esac
    pid="$line"
    if ! kill -0 "$pid" 2>/dev/null; then
      echo "pid $pid 已不在运行"
      continue
    fi
    echo "停止 pid $pid"
    kill "$pid" 2>/dev/null || true
    n=0
    while [ "$n" -lt 10 ]; do
      kill -0 "$pid" 2>/dev/null || break
      sleep 0.5
      n=$((n + 1))
    done
    if kill -0 "$pid" 2>/dev/null; then
      echo "✗ pid $pid 5 秒内未退出，强制 kill -9"
      kill -9 "$pid" 2>/dev/null || true
      sleep 0.5
      if kill -0 "$pid" 2>/dev/null; then
        echo "✗ pid $pid 仍然存活，需要人工处理"
        STATUS=1
      fi
    fi
  done < "$PIDS_FILE"
fi

echo ""
echo "== 2) 校验证据 =="
if [ -f "$RUN_DIR/evidence-manifest.txt" ]; then
  if ! bash "$SKILL_DIR/bin/evidence.sh" "$RUN_DIR" --check; then
    STATUS=1
  fi
else
  echo "! 未找到 evidence-manifest.txt：收尾前应先跑 bash .agents/skills/verify-music-pilot/bin/evidence.sh \"$RUN_DIR\""
  STATUS=1
fi

echo ""
echo "== 3) 端口占用 =="
for port in 3000 3300 8730; do
  code="$(curl -sS --noproxy '*' -m 2 -o /dev/null -w '%{http_code}' "http://127.0.0.1:$port/" 2>/dev/null)" || code=000
  [ -n "$code" ] || code=000
  if [ "$code" = '000' ]; then
    echo "127.0.0.1:$port 已释放"
  else
    echo "127.0.0.1:$port 仍在响应（HTTP $code）——若不是本轮启动的服务，不要动它"
  fi
done

echo ""
if [ "$STATUS" -eq 0 ]; then
  echo "收尾完成：无本轮残留进程，证据完好。"
else
  echo "收尾存在问题，见上面标 ✗ / ! 的行。"
fi
exit "$STATUS"

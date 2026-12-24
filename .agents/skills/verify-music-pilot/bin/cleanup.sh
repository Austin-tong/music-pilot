#!/usr/bin/env bash
# verify-music-pilot 收尾：只停本轮启动的进程，校验证据完好，报告仍被占用的端口。
# 用法：bash .agents/skills/verify-music-pilot/bin/cleanup.sh <run-dir>
#
# 不变量：
#   1. 只杀 <run-dir>/pids 里记录的进程，绝不 pkill / killall / 按端口盲杀；
#   2. 绝不向进程组发信号：pid 必须是 > 1 的正整数（0 会打整个进程组，1 是 init）；
#   3. 绝不删除任何证据；证据清单校验不过就以非零退出。
#
# fail-closed：pids 里出现非正整数、进程命令行与本轮记录不符（pids.cmdline），
#              一律拒绝 kill 并以非零退出，交给人工处理。
set -uo pipefail

usage() { echo "用法: cleanup.sh <run-dir>" >&2; exit 2; }
[ "$#" -eq 1 ] || usage
RUN_DIR="$1"
[ -d "$RUN_DIR" ] || { echo "run 目录不存在：$RUN_DIR" >&2; exit 1; }
RUN_DIR="$(cd "$RUN_DIR" && pwd)"
PIDS_FILE="$RUN_DIR/pids"
CMDLINE_FILE="$RUN_DIR/pids.cmdline"
SKILL_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

STATUS=0

cmdline_of() { # <pid>：优先 /proc，回落 ps
  local pid="$1"
  if [ -r "/proc/$pid/cmdline" ]; then
    tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null
  else
    ps -o args= -p "$pid" 2>/dev/null
  fi
}

expected_of() { # <pid>：pids.cmdline 里记录的「期望出现在命令行里的片段」；没有就空
  local pid="$1" line
  [ -f "$CMDLINE_FILE" ] || return 0
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in
      "$pid"$'\t'*) printf '%s' "${line#*$'\t'}"; return 0 ;;
    esac
  done < "$CMDLINE_FILE"
  return 0
}

echo "== 1) 停本轮进程（只认 $PIDS_FILE）=="
if [ ! -f "$PIDS_FILE" ]; then
  echo "没有 $PIDS_FILE：本轮没有启动服务，什么都不停。"
else
  lineno=0
  # 末行可能没有换行：`|| [ -n "$raw" ]` 保证它也被处理。
  while IFS= read -r raw || [ -n "$raw" ]; do
    lineno=$((lineno + 1))
    line="${raw%%#*}"
    line="$(printf '%s' "$line" | tr -d '[:space:]')"
    [ -n "$line" ] || continue

    case "$line" in
      *[!0-9]*)
        echo "✗ pids 第 $lineno 行不是数字 pid：「$raw」——拒绝 kill，需要人工处理"
        STATUS=1
        continue
        ;;
    esac

    # 去掉前导 0 后必须是 1 以外的正整数：0 → 进程组，1 → init，都不能碰。
    norm="$(printf '%s' "$line" | sed -e 's/^0*//')"
    case "$norm" in
      ''|1)
        echo "✗ pids 第 $lineno 行 pid=「$line」不安全（必须是 > 1 的正整数，0 会打进程组）——拒绝 kill"
        STATUS=1
        continue
        ;;
    esac
    if [ "${#norm}" -gt 10 ]; then
      echo "✗ pids 第 $lineno 行 pid 过长（${#norm} 位）：「$line」——拒绝 kill，需要人工处理"
      STATUS=1
      continue
    fi
    pid="$norm"

    if ! kill -0 "$pid" 2>/dev/null; then
      echo "pid $pid 已不在运行，跳过"
      continue
    fi

    now_cmd="$(cmdline_of "$pid")"
    want="$(expected_of "$pid")"
    if [ -n "$want" ]; then
      case "$now_cmd" in
        *"$want"*) : ;;
        *)
          echo "✗ pid $pid 当前命令行与本轮记录不符（期望含「$want」，实际「$now_cmd」）——拒绝 kill，需要人工处理"
          STATUS=1
          continue
          ;;
      esac
    else
      case "$now_cmd" in
        *node*) : ;;
        *)
          echo "✗ pid $pid 当前命令行不含 node（实际「$now_cmd」）——拒绝 kill，需要人工处理"
          STATUS=1
          continue
          ;;
      esac
    fi

    echo "停止 pid $pid：$now_cmd"
    kill "$pid" 2>/dev/null || true
    for _ in 1 2 3 4 5 6 7 8 9 10; do
      kill -0 "$pid" 2>/dev/null || break
      sleep 0.5
    done
    if kill -0 "$pid" 2>/dev/null; then
      echo "  pid $pid 未响应 TERM，改用 KILL"
      kill -9 "$pid" 2>/dev/null || true
      sleep 0.5
      if kill -0 "$pid" 2>/dev/null; then
        echo "✗ pid $pid 仍在运行，需要人工处理"
        STATUS=1
      fi
    fi
  done < "$PIDS_FILE"
fi

echo ""
echo "== 2) 校验证据完好（只读，不删除任何东西）=="
if [ -f "$RUN_DIR/evidence-manifest.txt" ]; then
  if ! bash "$SKILL_DIR/bin/evidence.sh" "$RUN_DIR" --check; then
    echo "✗ 证据校验失败：证据被改动或缺失。不要「顺手补一份」，先查原因。"
    STATUS=1
  fi
else
  echo "✗ 没有 $RUN_DIR/evidence-manifest.txt：收尾前应先跑 evidence.sh 固化清单（本次无法证明证据完好）。"
  STATUS=1
fi

echo ""
echo "== 3) 端口占用（仍被占用的不是本轮启动的，不要动）=="
for port in 3000 3300 8730; do
  if curl -sS --noproxy '*' -m 2 -o /dev/null "http://127.0.0.1:$port/" 2>/dev/null; then
    echo "! 127.0.0.1:$port 仍在监听（不是本轮启动的服务，禁止 kill）"
  else
    echo "✓ 127.0.0.1:$port 已释放"
  fi
done

echo ""
if [ "$STATUS" -eq 0 ]; then
  echo "cleanup 完成：本轮进程已停、证据完好。证据目录原样保留：$RUN_DIR"
else
  echo "cleanup 未通过（STATUS=$STATUS）：有拒绝项或证据问题，见上面输出。"
fi
exit "$STATUS"

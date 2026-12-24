#!/usr/bin/env bash
# 从 run 目录的备份还原 Music Pilot 本地状态目录（账本、喜欢库、游标、LLM 配置、会话等）。
# 用法：bash .agents/skills/verify-music-pilot/bin/state-restore.sh <run-dir> --yes
# 流程：校验备份自身 → 把当前状态另存为 <run-dir>/state-before-restore/ → 清空并还原 → 校验。
# 任何一步失败都直接报错退出，绝不输出「看起来成功」的半还原。
set -uo pipefail

usage() { echo "用法: state-restore.sh <run-dir> --yes" >&2; exit 2; }

[ "$#" -ge 1 ] || usage
RUN_DIR="$1"; shift
CONFIRM=0
for arg in "$@"; do
  case "$arg" in
    --yes) CONFIRM=1 ;;
    -h|--help) echo "用法: state-restore.sh <run-dir> --yes"; exit 0 ;;
    *) echo "未知参数: $arg" >&2; usage ;;
  esac
done
[ "$CONFIRM" -eq 1 ] || { echo "拒绝：还原会覆盖当前状态目录，必须显式加 --yes。" >&2; exit 2; }

SKILL_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REPO="$(cd "$SKILL_DIR/../../.." && pwd)"
STATE="${MUSICPILOT_STATE:-$REPO/state}"
case "$STATE" in
  ''|'/'|"$REPO") echo "拒绝：状态目录路径不安全（$STATE）" >&2; exit 1 ;;
esac

[ -d "$RUN_DIR" ] || { echo "run 目录不存在：$RUN_DIR" >&2; exit 1; }
RUN_DIR="$(cd "$RUN_DIR" && pwd)"
SRC="$RUN_DIR/state-backup"
MANIFEST="$RUN_DIR/state-manifest.txt"
BEFORE="$RUN_DIR/state-before-restore"

[ -d "$SRC" ] || { echo "找不到备份目录：$SRC（先跑 state-backup.sh）" >&2; exit 1; }
[ -f "$MANIFEST" ] || { echo "找不到 manifest：$MANIFEST" >&2; exit 1; }
[ -e "$BEFORE" ] && { echo "拒绝：$BEFORE 已存在（避免覆盖还原前副本）。" >&2; exit 1; }

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

verify_manifest() { # <dir> <manifest>：manifest 里的每个文件都要存在且 sha256/大小一致
  local dir="$1" man="$2" bad=0 line sha size rel now_sha now_size
  while IFS= read -r line; do
    case "$line" in ''|'#'*) continue ;; esac
    sha="${line%% *}"; line="${line#* }"
    line="${line#* }"          # 跳过 mode
    size="${line%% *}"; rel="${line#* }"
    if [ ! -f "$dir/$rel" ]; then
      echo "  ✗ 缺失: $rel" >&2; bad=1; continue
    fi
    now_sha="$(sha256sum "$dir/$rel" | cut -d' ' -f1)"
    now_size="$(stat -c '%s' "$dir/$rel")"
    if [ "$now_sha" != "$sha" ] || [ "$now_size" != "$size" ]; then
      echo "  ✗ 不一致: $rel" >&2; bad=1
    fi
  done < "$man"
  return "$bad"
}

extra_files() { # <dir> <manifest>：列出目录里存在但 manifest 没记录的文件（残留）
  local dir="$1" man="$2"
  ( cd "$dir" && find . -type f | sed 's|^\./||' | LC_ALL=C sort ) > "$TMP/dir-files.txt"
  grep -v '^#' "$man" | cut -d' ' -f4- | LC_ALL=C sort > "$TMP/man-files.txt"
  comm -13 "$TMP/man-files.txt" "$TMP/dir-files.txt"
}

echo "1) 校验备份自身：$SRC"
if ! verify_manifest "$SRC" "$MANIFEST"; then
  echo "✗ 拒绝还原：备份与 manifest 不一致。" >&2
  exit 1
fi
EXTRA="$(extra_files "$SRC" "$MANIFEST")"
if [ -n "$EXTRA" ]; then
  echo "✗ 拒绝还原：备份里有 manifest 未记录的文件（备份可能被改动）：" >&2
  printf '%s\n' "$EXTRA" | sed 's/^/  /' >&2
  exit 1
fi
echo "   备份校验通过"

echo "2) 保存当前状态为还原前副本：$BEFORE"
mkdir -p "$BEFORE"
chmod 700 "$BEFORE"
if [ -d "$STATE" ]; then
  if ! cp -a "$STATE/." "$BEFORE/"; then
    echo "✗ 保存还原前副本失败（cp 报错），已中止，状态目录未被改动。" >&2
    exit 1
  fi
fi

if grep -q '^# state-absent 1$' "$MANIFEST"; then
  echo "3) 基线为「无状态目录」：删除 $STATE"
  rm -rf "$STATE"
  if [ -e "$STATE" ]; then
    echo "✗ 状态目录仍然存在：$STATE" >&2
    exit 1
  fi
  echo "✓ 状态目录已删除，与基线一致"
  echo "还原前副本：$BEFORE（含凭证，留在 run 目录，不要提交）"
  exit 0
fi

echo "3) 清空并还原到 $STATE"
mkdir -p "$STATE"
chmod 700 "$STATE"
if ! find "$STATE" -mindepth 1 -delete; then
  echo "✗ 清空状态目录失败（可能有只读文件或权限问题）。已中止；还原前副本在 $BEFORE。" >&2
  exit 1
fi
if ! cp -a "$SRC/." "$STATE/"; then
  echo "✗ 从备份复制失败。已中止；还原前副本在 $BEFORE，请人工核对 $STATE。" >&2
  exit 1
fi
chmod 700 "$STATE"

echo "4) 校验还原结果"
if ! verify_manifest "$STATE" "$MANIFEST"; then
  echo "✗ 还原后与 manifest 不一致，请人工核对：$STATE" >&2
  exit 1
fi
EXTRA="$(extra_files "$STATE" "$MANIFEST")"
if [ -n "$EXTRA" ]; then
  echo "✗ 还原后仍有 manifest 之外的残留文件：" >&2
  printf '%s\n' "$EXTRA" | sed 's/^/  /' >&2
  exit 1
fi
echo "✓ 状态目录已还原，manifest 校验通过，无残留文件"
echo "还原前副本：$BEFORE（含凭证，留在 run 目录，不要提交）"
echo "提示：若本轮重新扫码登录过，还原会把会话退回旧 Cookie——这种情况请保留新会话并写进报告。"

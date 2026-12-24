#!/usr/bin/env bash
# verify-music-pilot 基线备份：把 $MUSICPILOT_STATE 整份复制到 run 目录，并写两份元数据。
# 用法：bash .agents/skills/verify-music-pilot/bin/state-backup.sh <run-dir> [--force] [--allow-empty]
#
# 产物（都在 run 目录里，含会话凭证，绝不进 git）：
#   state-backup/        状态目录的完整副本（cp -a）
#   state-manifest.txt   每行「sha256 mode size 相对路径」，**只有数据行，没有注释行**
#   state-meta.json      {"version":1,"stateDir":"<绝对路径>","stateMode":"700"|null,
#                         "absent":bool,"files":N,"generatedAt":"…"}
#
# fail-closed：
#   - find / cp / stat / sha256sum / node 任一失败立即非零退出，并删掉半份产物
#     （半份备份比没有备份更危险）；
#   - 状态目录存在但没有任何文件时，除非显式 --allow-empty，否则拒绝产出 0 条清单；
#   - 备份内容逐个核对 sha256，备份目录的文件集合必须与清单完全一致。
set -euo pipefail

usage() { echo "用法: state-backup.sh <run-dir> [--force] [--allow-empty]" >&2; exit 2; }
[ "$#" -ge 1 ] || usage
RUN_DIR="$1"
shift
FORCE=0
ALLOW_EMPTY=0
for arg in "$@"; do
  case "$arg" in
    --force) FORCE=1 ;;
    --allow-empty) ALLOW_EMPTY=1 ;;
    -h|--help) echo "用法: state-backup.sh <run-dir> [--force] [--allow-empty]"; exit 0 ;;
    *) echo "未知参数: $arg" >&2; usage ;;
  esac
done

SKILL_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REPO="$(cd "$SKILL_DIR/../../.." && pwd)"
STATE="${MUSICPILOT_STATE:-$REPO/state}"
case "$STATE" in
  ''|'/'|"$HOME")
    echo "拒绝：MUSICPILOT_STATE 指向危险路径「$STATE」" >&2
    exit 1
    ;;
esac

# 与 state-restore.sh 用同一套解析：目录存在就 cd+pwd，不存在就解析父目录再拼 basename。
if [ -d "$STATE" ]; then
  STATE_ABS="$(cd "$STATE" && pwd)"
else
  parent="$(dirname "$STATE")"
  base="$(basename "$STATE")"
  [ -d "$parent" ] || { echo "拒绝：状态目录的父目录不存在：$parent" >&2; exit 1; }
  STATE_ABS="$(cd "$parent" && pwd)/$base"
fi

mkdir -p "$RUN_DIR"
RUN_DIR="$(cd "$RUN_DIR" && pwd)"
DEST="$RUN_DIR/state-backup"
MANIFEST="$RUN_DIR/state-manifest.txt"
META="$RUN_DIR/state-meta.json"
TMP="$(mktemp -d)"
SUCCESS=0

on_exit() {
  local code=$?
  rm -rf "$TMP"
  if [ "$SUCCESS" -ne 1 ]; then
    rm -rf "$DEST" "$MANIFEST" "$META"
  fi
  exit "$code"
}
trap on_exit EXIT

if [ -e "$DEST" ] || [ -e "$MANIFEST" ] || [ -e "$META" ]; then
  if [ "$FORCE" -ne 1 ]; then
    echo "拒绝：$RUN_DIR 里已有备份产物（重复备份会覆盖基线）。确认要重做请加 --force。" >&2
    exit 1
  fi
  rm -rf "$DEST" "$MANIFEST" "$META"
fi

NOW="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

write_meta() { # <absent:true|false> <mode|null> <files>
  node -e '
const [stateDir, absent, stateMode, files, generatedAt] = process.argv.slice(1)
process.stdout.write(JSON.stringify({
  version: 1,
  stateDir,
  absent: absent === "true",
  stateMode: stateMode === "null" ? null : stateMode,
  files: Number(files),
  generatedAt,
}, null, 2) + "\n")
' "$STATE_ABS" "$1" "$2" "$3" "$NOW" > "$META"
  chmod 600 "$META"
}

if [ ! -d "$STATE_ABS" ]; then
  echo "状态目录不存在：$STATE_ABS"
  echo "按「基线无状态目录」记录：只写元数据，不产生备份目录与 manifest。"
  write_meta true null 0
  SUCCESS=1
  echo "✓ 已写 $META（absent=true）。复原时 state-restore.sh 会删除状态目录。"
  exit 0
fi

MODE="$(stat -c '%a' "$STATE_ABS")"

echo "1) 复制状态目录：$STATE_ABS → $DEST"
mkdir -p "$DEST"
chmod 700 "$DEST"
if ! cp -a "$STATE_ABS/." "$DEST/"; then
  echo "✗ 复制失败（cp 非零退出），不产出半份备份。" >&2
  exit 1
fi

echo "2) 枚举并逐个核对 sha256"
LIST="$TMP/files.txt"
if ! ( cd "$STATE_ABS" && find . -type f -print ) > "$LIST"; then
  echo "✗ 枚举状态目录失败（find 非零退出，可能有不可读文件/目录）：拒绝产出不完整清单。" >&2
  exit 1
fi
LC_ALL=C sort -o "$LIST" "$LIST"
COUNT="$(awk 'END{print NR+0}' "$LIST")"
if [ "$COUNT" -eq 0 ]; then
  if [ "$ALLOW_EMPTY" -ne 1 ]; then
    echo "✗ 状态目录里没有任何文件：拒绝产出 0 条清单。若这确实是基线，请显式加 --allow-empty。" >&2
    exit 1
  fi
  echo "! 状态目录为空（已按 --allow-empty 接受）"
fi

BAD=0
while IFS= read -r rel || [ -n "$rel" ]; do
  rel="${rel#./}"
  if [ ! -f "$DEST/$rel" ]; then
    echo "  ✗ 备份缺失: $rel" >&2
    BAD=1
    continue
  fi
  a="$(sha256sum "$STATE_ABS/$rel" | cut -d' ' -f1)"
  b="$(sha256sum "$DEST/$rel" | cut -d' ' -f1)"
  if [ "$a" != "$b" ]; then
    echo "  ✗ 内容不一致: $rel" >&2
    BAD=1
  fi
done < "$LIST"
if [ "$BAD" -ne 0 ]; then
  echo "✗ 备份与源不一致，不产出 manifest。" >&2
  exit 1
fi

echo "3) 写 manifest（只有数据行）"
: > "$MANIFEST"
while IFS= read -r rel || [ -n "$rel" ]; do
  rel="${rel#./}"
  mode="$(stat -c '%a' "$DEST/$rel")"
  size="$(stat -c '%s' "$DEST/$rel")"
  sha="$(sha256sum "$DEST/$rel" | cut -d' ' -f1)"
  printf '%s %s %s %s\n' "$sha" "$mode" "$size" "$rel" >> "$MANIFEST"
done < "$LIST"
LINES="$(awk 'END{print NR+0}' "$MANIFEST")"
if [ "$LINES" != "$COUNT" ]; then
  echo "✗ manifest 行数（$LINES）与文件数（$COUNT）不一致。" >&2
  exit 1
fi

echo "4) 校验备份目录没有清单之外的文件"
if ! ( cd "$DEST" && find . -type f -print ) > "$TMP/dest-files.txt"; then
  echo "✗ 枚举备份目录失败（find 非零退出）：拒绝交付不完整备份。" >&2
  exit 1
fi
LC_ALL=C sort -o "$TMP/dest-files.txt" "$TMP/dest-files.txt"
if ! diff -u "$LIST" "$TMP/dest-files.txt" > "$TMP/diff.txt"; then
  echo "✗ 备份目录里有清单之外的文件：" >&2
  cat "$TMP/diff.txt" >&2
  exit 1
fi

chmod 600 "$MANIFEST"
write_meta false "$MODE" "$COUNT"
SUCCESS=1

echo "✓ 备份完成：$COUNT 个文件"
echo "  备份目录：$DEST"
echo "  manifest：$MANIFEST（sha256 mode size 相对路径，无注释行）"
echo "  元数据：  $META（stateDir=$STATE_ABS mode=$MODE）"
echo "  备份含会话凭证：run 目录必须留在仓库外，绝不提交。"

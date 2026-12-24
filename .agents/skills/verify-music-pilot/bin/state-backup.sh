#!/usr/bin/env bash
# 备份 Music Pilot 的本地状态目录到 run 目录，并写一份不含凭证原文的 manifest。
# 用法：bash .agents/skills/verify-music-pilot/bin/state-backup.sh <run-dir> [--force]
# 备份内容含会话 Cookie：run 目录必须留在仓库外（0700），绝不提交。
# 备份不完整（cp 失败、文件缺失或内容不一致）时直接失败，绝不产出「看起来成功」的半份备份。
set -uo pipefail

usage() { echo "用法: state-backup.sh <run-dir> [--force]" >&2; exit 2; }

[ "$#" -ge 1 ] || usage
RUN_DIR="$1"; shift
FORCE=0
for arg in "$@"; do
  case "$arg" in
    --force) FORCE=1 ;;
    -h|--help) echo "用法: state-backup.sh <run-dir> [--force]"; exit 0 ;;
    *) echo "未知参数: $arg" >&2; usage ;;
  esac
done

SKILL_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REPO="$(cd "$SKILL_DIR/../../.." && pwd)"
STATE="${MUSICPILOT_STATE:-$REPO/state}"

case "$STATE" in
  ''|'/'|"$REPO") echo "拒绝：状态目录路径不安全（$STATE）" >&2; exit 1 ;;
esac

mkdir -p "$RUN_DIR"
RUN_DIR="$(cd "$RUN_DIR" && pwd)"
chmod 700 "$RUN_DIR"
DEST="$RUN_DIR/state-backup"
MANIFEST="$RUN_DIR/state-manifest.txt"

if [ -e "$DEST" ] && [ "$FORCE" -ne 1 ]; then
  echo "拒绝：$DEST 已存在（避免覆盖上一份备份）。确需重做请加 --force。" >&2
  exit 1
fi
rm -rf "$DEST"
mkdir -p "$DEST"
chmod 700 "$DEST"

if [ ! -d "$STATE" ]; then
  {
    echo "# state-dir $STATE"
    echo "# state-absent 1"
  } > "$MANIFEST"
  chmod 600 "$MANIFEST"
  echo "状态目录不存在：$STATE（基线为「无状态目录」，还原时将删除它）"
  echo "manifest: $MANIFEST"
  exit 0
fi

echo "1) 复制状态目录：$STATE → $DEST"
if ! cp -a "$STATE/." "$DEST/"; then
  echo "✗ 备份失败：cp 报错，备份不完整。已删除半份备份，请先修好权限/占用再重试。" >&2
  rm -rf "$DEST"
  exit 1
fi

echo "2) 逐文件核对（sha256）"
BAD=0
COUNT=0
while IFS= read -r rel; do
  rel="${rel#./}"
  COUNT=$((COUNT + 1))
  if [ ! -f "$DEST/$rel" ]; then
    echo "  ✗ 缺失: $rel" >&2
    BAD=1
    continue
  fi
  a="$(sha256sum "$STATE/$rel" | cut -d' ' -f1)"
  b="$(sha256sum "$DEST/$rel" | cut -d' ' -f1)"
  if [ "$a" != "$b" ]; then
    echo "  ✗ 内容不一致: $rel" >&2
    BAD=1
  fi
done < <(cd "$STATE" && find . -type f | LC_ALL=C sort)
if [ "$BAD" -ne 0 ]; then
  echo "✗ 备份核对失败：备份与源目录不一致。已删除半份备份。" >&2
  rm -rf "$DEST"
  exit 1
fi
echo "   核对通过：$COUNT 个文件"

{
  echo "# state-dir $STATE"
  echo "# state-mode $(stat -c '%a' "$STATE")"
  echo "# files $COUNT"
  ( cd "$DEST" && find . -type f | LC_ALL=C sort | while IFS= read -r rel; do
      rel="${rel#./}"
      mode="$(stat -c '%a' "$rel")"
      size="$(stat -c '%s' "$rel")"
      sha="$(sha256sum "$rel" | cut -d' ' -f1)"
      printf '%s %s %s %s\n' "$sha" "$mode" "$size" "$rel"
    done )
} > "$MANIFEST"
chmod 600 "$MANIFEST"

echo "3) 完成"
echo "  备份目录: $DEST"
echo "  manifest: $MANIFEST（$COUNT 个文件，只含 sha256/权限/大小/相对路径）"
echo "警告：备份含会话 Cookie 等凭证，run 目录必须留在仓库外，绝不提交。"

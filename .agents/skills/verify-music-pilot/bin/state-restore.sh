#!/usr/bin/env bash
# verify-music-pilot 状态复原：从 run 目录里的备份还原 $MUSICPILOT_STATE。
# 用法：bash .agents/skills/verify-music-pilot/bin/state-restore.sh <run-dir> --yes
#
# fail-closed 护栏：
#   - 元数据 state-meta.json 必须合法，且 stateDir 必须等于当前状态目录（防备份 A 覆盖 B）；
#   - 元数据与备份内容互斥：absent=true 时不得存在 state-backup/ 与 state-manifest.txt；
#   - manifest 只接受「sha256 mode size 相对路径」数据行：注释行、格式非法行、含 .. 的路径
#     一律拒绝（旧版靠清单里的 `# state-absent 1` 注释行触发删除状态目录，已废弃，
#     改由元数据决定，避免清单注入）；
#   - 备份内容（sha256 + 大小）、文件集合、行数都必须与 manifest / 元数据一致；
#   - 还原后强制收紧权限：目录 700、文件 600（绝不按备份里的 mode 原样恢复 0644）。
set -euo pipefail

usage() { echo "用法: state-restore.sh <run-dir> --yes" >&2; exit 2; }
[ "$#" -ge 1 ] || usage
RUN_DIR="$1"
shift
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
  ''|'/'|"$HOME")
    echo "拒绝：MUSICPILOT_STATE 指向危险路径「$STATE」" >&2
    exit 1
    ;;
esac

# 与 state-backup.sh 用同一套解析。
if [ -d "$STATE" ]; then
  STATE_ABS="$(cd "$STATE" && pwd)"
else
  parent="$(dirname "$STATE")"
  base="$(basename "$STATE")"
  [ -d "$parent" ] || { echo "拒绝：状态目录的父目录不存在：$parent" >&2; exit 1; }
  STATE_ABS="$(cd "$parent" && pwd)/$base"
fi

[ -d "$RUN_DIR" ] || { echo "run 目录不存在：$RUN_DIR" >&2; exit 1; }
RUN_DIR="$(cd "$RUN_DIR" && pwd)"
SRC="$RUN_DIR/state-backup"
MANIFEST="$RUN_DIR/state-manifest.txt"
META="$RUN_DIR/state-meta.json"
BEFORE="$RUN_DIR/state-before-restore"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

[ -f "$META" ] || { echo "找不到备份元数据：$META（先跑 state-backup.sh）" >&2; exit 1; }
if [ -e "$BEFORE" ]; then
  echo "拒绝：$BEFORE 已存在（避免覆盖还原前副本）。" >&2
  exit 1
fi

verify_against() { # <目录> <manifest>：逐行核对 sha256 与大小（不比对 mode）
  local dir="$1" man="$2" line sha rest mode size rel now_sha now_size bad=0
  while IFS= read -r line || [ -n "$line" ]; do
    sha="${line%% *}"; rest="${line#* }"
    mode="${rest%% *}"; rest="${rest#* }"
    size="${rest%% *}"; rel="${rest#* }"
    if [ ! -f "$dir/$rel" ]; then
      echo "  ✗ 缺失: $rel" >&2
      bad=1
      continue
    fi
    now_sha="$(sha256sum "$dir/$rel" | cut -d' ' -f1)"
    now_size="$(stat -c '%s' "$dir/$rel")"
    if [ "$now_sha" != "$sha" ] || [ "$now_size" != "$size" ]; then
      echo "  ✗ 不一致: $rel" >&2
      bad=1
    fi
  done < "$man"
  return "$bad"
}

echo "1) 读元数据并校验目标目录"
if ! node -e '
const fs = require("node:fs")
let m
try {
  m = JSON.parse(fs.readFileSync(process.argv[1], "utf8"))
} catch (e) {
  console.error("元数据不是合法 JSON：" + e.message)
  process.exit(1)
}
const bad = []
if (m === null || typeof m !== "object") {
  bad.push("root")
} else {
  if (m.version !== 1) bad.push("version")
  if (typeof m.stateDir !== "string" || m.stateDir.length === 0) bad.push("stateDir")
  if (typeof m.absent !== "boolean") bad.push("absent")
  if (!Number.isInteger(m.files) || m.files < 0) bad.push("files")
}
if (bad.length > 0) {
  console.error("元数据字段非法：" + bad.join(","))
  process.exit(1)
}
process.stdout.write([m.stateDir, m.absent ? "true" : "false", String(m.files)].join("\n") + "\n")
' "$META" > "$TMP/meta.txt"; then
  echo "✗ 拒绝还原：$META 不是合法的备份元数据。" >&2
  exit 1
fi
META_STATE_DIR="$(sed -n '1p' "$TMP/meta.txt")"
META_ABSENT="$(sed -n '2p' "$TMP/meta.txt")"
META_FILES="$(sed -n '3p' "$TMP/meta.txt")"
echo "   备份来源：$META_STATE_DIR（absent=$META_ABSENT，files=$META_FILES）"
if [ "$META_STATE_DIR" != "$STATE_ABS" ]; then
  echo "✗ 拒绝还原：备份来自 $META_STATE_DIR，当前目标状态目录是 $STATE_ABS。" >&2
  exit 1
fi

echo "2) 元数据与备份内容互斥校验"
if [ "$META_ABSENT" = "true" ]; then
  [ ! -e "$SRC" ] || { echo "✗ 拒绝还原：元数据声明「无状态目录」，却存在备份目录 $SRC。" >&2; exit 1; }
  [ ! -e "$MANIFEST" ] || { echo "✗ 拒绝还原：元数据声明「无状态目录」，却存在 manifest $MANIFEST。" >&2; exit 1; }
  [ "$META_FILES" = "0" ] || { echo "✗ 拒绝还原：元数据声明「无状态目录」却记录了 $META_FILES 个文件。" >&2; exit 1; }
else
  [ -d "$SRC" ] || { echo "✗ 找不到备份目录：$SRC" >&2; exit 1; }
  [ -f "$MANIFEST" ] || { echo "✗ 找不到 manifest：$MANIFEST" >&2; exit 1; }
fi

if [ "$META_ABSENT" = "false" ]; then
  echo "3) 校验 manifest 格式（只接受数据行）"
  if ! awk '
    {
      if ($0 !~ /^[0-9a-f]{64} [0-7]{3,4} [0-9]+ [^\/].*$/) {
        printf("  ✗ manifest 第 %d 行格式非法：%s\n", NR, $0) > "/dev/stderr"
        bad = 1
      }
      if ($0 ~ /(^|[ \/])\.\.([ \/]|$)/) {
        printf("  ✗ manifest 第 %d 行路径含 ..：%s\n", NR, $0) > "/dev/stderr"
        bad = 1
      }
    }
    END { exit bad ? 1 : 0 }
  ' "$MANIFEST"; then
    echo "✗ 拒绝还原：manifest 非法（不接受注释行、缺字段、路径穿越）。" >&2
    exit 1
  fi
  MANIFEST_LINES="$(awk 'END{print NR+0}' "$MANIFEST")"
  if [ "$MANIFEST_LINES" != "$META_FILES" ]; then
    echo "✗ 拒绝还原：manifest 有 $MANIFEST_LINES 行，元数据记录 $META_FILES 个文件。" >&2
    exit 1
  fi

  cut -d' ' -f4- "$MANIFEST" | LC_ALL=C sort > "$TMP/man-paths.txt"
  if ! ( cd "$SRC" && find . -type f -print | sed 's|^\./||' | LC_ALL=C sort ) > "$TMP/src-paths.txt"; then
    echo "✗ 枚举备份目录失败（find 非零退出）：拒绝还原。" >&2
    exit 1
  fi
  if ! diff -u "$TMP/man-paths.txt" "$TMP/src-paths.txt" > "$TMP/diff-src.txt"; then
    echo "✗ 拒绝还原：备份目录与 manifest 的文件集合不一致：" >&2
    cat "$TMP/diff-src.txt" >&2
    exit 1
  fi
  if ! verify_against "$SRC" "$MANIFEST"; then
    echo "✗ 拒绝还原：备份内容与 manifest 不一致。" >&2
    exit 1
  fi
  echo "   备份校验通过（$META_FILES 个文件）"
fi

echo "4) 保存当前状态为还原前副本：$BEFORE"
mkdir -p "$BEFORE"
chmod 700 "$BEFORE"
if [ -d "$STATE_ABS" ]; then
  if ! cp -a "$STATE_ABS/." "$BEFORE/"; then
    echo "✗ 保存还原前副本失败（cp 非零退出），已中止，状态目录未被改动。" >&2
    exit 1
  fi
fi

if [ "$META_ABSENT" = "true" ]; then
  echo "5) 基线为「无状态目录」：删除 $STATE_ABS"
  rm -rf "$STATE_ABS"
  if [ -e "$STATE_ABS" ]; then
    echo "✗ 状态目录仍然存在：$STATE_ABS" >&2
    exit 1
  fi
  echo "✓ 状态目录已删除，与基线一致。"
  echo "  还原前副本：$BEFORE（含凭证，留在 run 目录，绝不提交）"
  exit 0
fi

echo "5) 清空并还原到 $STATE_ABS"
mkdir -p "$STATE_ABS"
chmod 700 "$STATE_ABS"
if ! find "$STATE_ABS" -mindepth 1 -delete; then
  echo "✗ 清空状态目录失败；还原前副本在 $BEFORE，请人工核对 $STATE_ABS。" >&2
  exit 1
fi
if ! cp -a "$SRC/." "$STATE_ABS/"; then
  echo "✗ 从备份复制失败；还原前副本在 $BEFORE，请人工核对 $STATE_ABS。" >&2
  exit 1
fi

echo "6) 强制收紧权限（目录 700 / 文件 600）"
find "$STATE_ABS" -type d -exec chmod 700 {} +
find "$STATE_ABS" -type f -exec chmod 600 {} +
LOOSE="$(find "$STATE_ABS" \( -type d -o -type f \) -perm /077 -print | head -20 || true)"
if [ -n "$LOOSE" ]; then
  echo "✗ 权限收紧后仍有 group/other 位：" >&2
  printf '%s\n' "$LOOSE" >&2
  exit 1
fi
for pattern in 'sessions/*.json' 'llm.json' 'soda-device.json' 'library.json' 'watch-cursors.json' 'ledgers/*.json' 'selections/*.json' 'qr/*.png'; do
  for p in "$STATE_ABS"/$pattern; do
    [ -e "$p" ] || continue
    m="$(stat -c '%a' "$p")"
    if [ "$m" != "600" ]; then
      echo "✗ 敏感文件权限不是 600：$p（$m）" >&2
      exit 1
    fi
  done
done

echo "7) 校验还原结果"
if ! verify_against "$STATE_ABS" "$MANIFEST"; then
  echo "✗ 还原后与 manifest 不一致，请人工核对 $STATE_ABS（还原前副本在 $BEFORE）。" >&2
  exit 1
fi
if ! ( cd "$STATE_ABS" && find . -type f -print | sed 's|^\./||' | LC_ALL=C sort ) > "$TMP/state-paths.txt"; then
  echo "✗ 枚举还原后的状态目录失败（find 非零退出），请人工核对 $STATE_ABS。" >&2
  exit 1
fi
if ! diff -u "$TMP/man-paths.txt" "$TMP/state-paths.txt" > "$TMP/diff-state.txt"; then
  echo "✗ 还原后仍有 manifest 之外的残留文件：" >&2
  cat "$TMP/diff-state.txt" >&2
  exit 1
fi

echo "✓ 状态目录已还原：$STATE_ABS（$META_FILES 个文件，目录 700 / 文件 600）"
echo "  还原前副本：$BEFORE（含凭证，留在 run 目录，绝不提交）"
echo "  注意：若本轮重新扫码登录过，会话已还原成备份里的旧 Cookie；如需保留新会话请人工处理并在报告里写明。"

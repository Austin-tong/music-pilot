#!/usr/bin/env bash
# verify-music-pilot 证据清单：生成 / 校验 $RUN_DIR 下证据文件的 sha256 清单。
# 用法：
#   bash .agents/skills/verify-music-pilot/bin/evidence.sh <run-dir>           # 生成清单
#   bash .agents/skills/verify-music-pilot/bin/evidence.sh <run-dir> --check   # 校验证据仍存在、非空、未被改动
#
# 清单格式：
#   # run-dir <绝对路径>
#   # generated <UTC 时间>
#   # files <N>
#   <sha256> <大小> <相对路径>   ← 只有数据行参与校验
#
# fail-closed：
#   - find / stat / sha256sum 任一失败立即非零退出，绝不生成不完整清单；
#   - run 目录里没有任何证据文件时拒绝生成 0 条清单；
#   - 生成后校验清单行数与文件数一致，不一致就删掉半份清单并失败；
#   - --check 时清单必须带 `# files N` 头，且数据行数必须等于 N；缺文件、空文件、被改动、
#     格式非法的行一律以非零退出。
set -euo pipefail

usage() { echo "用法: evidence.sh <run-dir> [--check]" >&2; exit 2; }
[ "$#" -ge 1 ] || usage
RUN_DIR="$1"
shift
CHECK=0
for arg in "$@"; do
  case "$arg" in
    --check) CHECK=1 ;;
    -h|--help) echo "用法: evidence.sh <run-dir> [--check]"; exit 0 ;;
    *) echo "未知参数: $arg" >&2; usage ;;
  esac
done

[ -d "$RUN_DIR" ] || { echo "run 目录不存在：$RUN_DIR" >&2; exit 1; }
RUN_DIR="$(cd "$RUN_DIR" && pwd)"
MANIFEST="$RUN_DIR/evidence-manifest.txt"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

# 只列证据文件：状态备份/还原前副本（整目录，含凭证）与清单、pid 文件本身不算证据。
list_files() {
  ( cd "$RUN_DIR" && find . -type f \
      -not -path './state-backup/*' \
      -not -path './state-before-restore/*' \
      -not -name 'evidence-manifest.txt' \
      -not -name 'state-manifest.txt' \
      -not -name 'state-meta.json' \
      -not -name 'pids' \
      -not -name 'pids.cmdline' \
      -print )
}

if [ "$CHECK" -eq 0 ]; then
  if ! list_files | LC_ALL=C sort > "$TMP/list.txt"; then
    echo "✗ 枚举证据文件失败（find 非零退出）：拒绝生成不完整清单。" >&2
    exit 1
  fi
  COUNT="$(awk 'END{print NR+0}' "$TMP/list.txt")"
  if [ "$COUNT" -eq 0 ]; then
    echo "✗ $RUN_DIR 里没有任何证据文件：拒绝生成 0 条清单（先把驱动输出落盘）。" >&2
    exit 1
  fi

  {
    echo "# run-dir $RUN_DIR"
    echo "# generated $(date -u +%Y-%m-%dT%H:%M:%SZ)"
    echo "# files $COUNT"
    while IFS= read -r rel || [ -n "$rel" ]; do
      rel="${rel#./}"
      size="$(stat -c '%s' "$RUN_DIR/$rel")"
      sha="$(sha256sum "$RUN_DIR/$rel" | cut -d' ' -f1)"
      printf '%s %s %s\n' "$sha" "$size" "$rel"
    done < "$TMP/list.txt"
  } > "$MANIFEST"
  chmod 600 "$MANIFEST"

  WRITTEN="$(awk '!/^#/ && NF > 0 { n++ } END { print n + 0 }' "$MANIFEST")"
  if [ "$WRITTEN" != "$COUNT" ]; then
    echo "✗ 清单行数（$WRITTEN）与文件数（$COUNT）不一致，已删除半份清单。" >&2
    rm -f "$MANIFEST"
    exit 1
  fi
  echo "证据清单已写入：$MANIFEST（$COUNT 个文件）"
  exit 0
fi

[ -f "$MANIFEST" ] || { echo "找不到证据清单：$MANIFEST（收尾前先跑一次 evidence.sh <run-dir>）" >&2; exit 1; }
HEADER_FILES="$(sed -n 's/^# files \([0-9][0-9]*\)$/\1/p' "$MANIFEST" | head -1)"
if [ -z "$HEADER_FILES" ]; then
  echo "✗ 清单缺少 '# files N' 头（可能是旧格式或被改动）：$MANIFEST" >&2
  exit 1
fi

bad=0
checked=0
while IFS= read -r line || [ -n "$line" ]; do
  case "$line" in
    ''|'#'*) continue ;;
  esac
  checked=$((checked + 1))
  sha="${line%% *}"
  rest="${line#* }"
  size="${rest%% *}"
  rel="${rest#* }"
  case "$sha" in
    *[!0-9a-f]*|'') echo "✗ 清单第 $checked 行格式非法（sha256）：$line" >&2; bad=1; continue ;;
  esac
  if [ "${#sha}" -ne 64 ]; then
    echo "✗ 清单第 $checked 行 sha256 长度不是 64：$line" >&2
    bad=1
    continue
  fi
  case "$size" in
    *[!0-9]*|'') echo "✗ 清单第 $checked 行格式非法（大小）：$line" >&2; bad=1; continue ;;
  esac
  if [ -z "$rel" ]; then
    echo "✗ 清单第 $checked 行缺少路径：$line" >&2
    bad=1
    continue
  fi
  if [ ! -f "$RUN_DIR/$rel" ]; then
    echo "✗ 缺失: $rel" >&2
    bad=1
    continue
  fi
  now_size="$(stat -c '%s' "$RUN_DIR/$rel")"
  if [ "$now_size" = '0' ]; then
    echo "✗ 空文件: $rel" >&2
    bad=1
    continue
  fi
  now_sha="$(sha256sum "$RUN_DIR/$rel" | cut -d' ' -f1)"
  if [ "$now_sha" != "$sha" ] || [ "$now_size" != "$size" ]; then
    echo "✗ 被改动: $rel" >&2
    bad=1
  fi
done < "$MANIFEST"

if [ "$checked" != "$HEADER_FILES" ]; then
  echo "✗ 清单声明 $HEADER_FILES 个文件，实际 $checked 行数据：清单可能被改动。" >&2
  bad=1
fi

if [ "$bad" -ne 0 ]; then
  echo "证据校验失败：见上面输出。证据目录只增不删，不要「顺手补一份」，先查原因。" >&2
  exit 1
fi
echo "✓ 证据校验通过：$checked 个文件均存在、非空、未被改动"

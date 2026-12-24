#!/usr/bin/env bash
# 证据清单：记录 run 目录里的证据文件（sha256/大小/相对路径），并可校验它们是否仍然完好。
# 用法：
#   bash .agents/skills/verify-music-pilot/bin/evidence.sh <run-dir>            # 生成/刷新清单
#   bash .agents/skills/verify-music-pilot/bin/evidence.sh <run-dir> --check    # 校验清单里的文件仍存在、非空、未被改动
# 不含状态备份目录（state-backup/、state-before-restore/），因为它们含凭证。
set -uo pipefail

usage() { echo "用法: evidence.sh <run-dir> [--check]" >&2; exit 2; }

[ "$#" -ge 1 ] || usage
RUN_DIR="$1"; shift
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

list_files() {
  ( cd "$RUN_DIR" && find . -type f \
      -not -path './state-backup/*' \
      -not -path './state-before-restore/*' \
      -not -name 'evidence-manifest.txt' \
      -not -name 'state-manifest.txt' \
      -not -name 'pids' \
      | LC_ALL=C sort )
}

if [ "$CHECK" -eq 0 ]; then
  {
    echo "# run-dir $RUN_DIR"
    echo "# generated $(date -u +%Y-%m-%dT%H:%M:%SZ)"
    ( cd "$RUN_DIR" && list_files | while IFS= read -r rel; do
        rel="${rel#./}"
        size="$(stat -c '%s' "$rel")"
        sha="$(sha256sum "$rel" | cut -d' ' -f1)"
        printf '%s %s %s\n' "$sha" "$size" "$rel"
      done )
  } > "$MANIFEST"
  chmod 600 "$MANIFEST"
  echo "证据清单已写入：$MANIFEST（$(grep -c -v '^#' "$MANIFEST") 个文件）"
  exit 0
fi

[ -f "$MANIFEST" ] || { echo "找不到证据清单：$MANIFEST（收尾前先跑一次 evidence.sh <run-dir>）" >&2; exit 1; }

bad=0
checked=0
while IFS= read -r line; do
  case "$line" in ''|'#'*) continue ;; esac
  sha="${line%% *}"; line="${line#* }"
  size="${line%% *}"; rel="${line#* }"
  checked=$((checked + 1))
  if [ ! -f "$RUN_DIR/$rel" ]; then
    echo "✗ 缺失: $rel"; bad=1; continue
  fi
  now_size="$(stat -c '%s' "$RUN_DIR/$rel")"
  now_sha="$(sha256sum "$RUN_DIR/$rel" | cut -d' ' -f1)"
  if [ "$now_size" = '0' ]; then
    echo "✗ 空文件: $rel"; bad=1; continue
  fi
  if [ "$now_sha" != "$sha" ] || [ "$now_size" != "$size" ]; then
    echo "✗ 被改动: $rel"; bad=1
  fi
done < "$MANIFEST"

if [ "$bad" -ne 0 ]; then
  echo "证据校验失败：$checked 个文件中有问题。证据目录只增不删，请查清原因，不要顺手重写。"
  exit 1
fi
echo "✓ 证据校验通过：$checked 个文件均存在、非空、未被改动"
exit 0

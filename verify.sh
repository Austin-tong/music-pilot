#!/usr/bin/env bash
# Music Pilot 0.2.3-cn.4 离线回环自测。
# 只连本机仿真器（127.0.0.1），不碰任何真实账号，不写任何真实收藏。
# 覆盖：六向差异预览 6/6、汽水同名自建单拦截、首曲丢响应重启恢复、结果未知不重发、明确拒绝才重发、
#       401/分页中断零写、换号隔离、源取消/目标移除抑制、存疑零写、本地网页只读与同步触发、
#       别名 pending/suppressed 门禁、丢响应后用户移出不重发、并发同步互斥、
#       QQ/汽水残缺包络零写入、汽水探测失败不回退、写入途中换号、
#       写请求已发出后的异常（200 {} / 写后查号 401）判结果未知、活进程锁不得被超时强删、
#       attempts === 0 首次写入与 attempts >= 1 重发契约、
#       watch --once 自动多向增量同步、统一本地喜欢库 state/library.json、
#       网易云 /login/refresh 会话保活、单平台 401 失效不阻塞其余平台、
#       目标平台 503 临时不可用只跳该方向且恢复后补齐（游标不推进、--dry-run 不污染）、
#       单接口 401（/cloudsearch 或 /like）精准定位并标 expired 绝不连坐、
#       保活先验号后落盘（账号不匹配不覆盖原 Cookie、不推进 lastRefreshedAt）、
#       网页手动触发 sync 同样原子更新 state/library.json、
#       汽水扫码设备身份持久化（严格格式校验 + 原子写严格 0600，跨二维码与跨重启复用）、自测状态目录隔离与隔离闸门、
#       is_frontier 透传、error_code=7 冷却 5 秒后恢复轮询、
#       汽水确认跳转终点 404/500：链上或终点响应头里的会话 Cookie 仍判登录成功，
#       无会话 / 相似 Cookie 名 / 跨源 host-only / 非白名单跳转一律拒绝。
#       汽水确认跳转 Set-Cookie 属性解析：Max-Age<=0 / 已过期 Expires 视为撤销并删键（Max-Age 优先于 Expires，
#       非数字 Max-Age / 解析失败 Expires 按 RFC 忽略）、Domain 允许等号两侧空白且必须域匹配下发跳、
#       多个 Domain 取最后一个、跨源 host-only 的撤销不删 api 罐子。
set -euo pipefail

cd "$(dirname "$0")"

REPORT="${MUSICPILOT_SELFTEST_REPORT:-$PWD/selftest-report.json}"
export MUSICPILOT_SELFTEST_REPORT="$REPORT"

fail() {
  printf '\n✗ 自测失败：%s\n' "$1" >&2
  exit 1
}

step() {
  printf '\n── %s ──\n' "$1"
}

# ── 0. 运行环境 ────────────────────────────────────────────────────────────────
step "0/5 运行环境"
command -v node >/dev/null 2>&1 || fail "找不到 node，请先安装 Node.js 22.18 及以上"
NODE_VERSION="$(node -v)"
printf 'node %s\n' "$NODE_VERSION"
node -e '
const [major, minor] = process.versions.node.split(".").map(Number)
const ok = major > 22 || (major === 22 && minor >= 18)
if (!ok) { console.error("需要 Node.js >= 22.18（原生 TypeScript 类型擦除）"); process.exit(1) }
' || fail "Node.js 版本过低：$NODE_VERSION（需要 >= 22.18）"

# ── 1. 语法闸门：必须能被 Node 直接擦除类型运行 ────────────────────────────────
step "1/5 语法闸门（Node 类型擦除可直接运行）"
for file in eslint.config.mjs src/*.ts src/*/*.ts scripts/*.mjs patches/*.mjs tests/*.ts tests/*.mjs; do
  node --check "$file" >/dev/null 2>&1 || fail "$file 无法被 Node 直接解析（禁止使用 enum / 参数属性等不被擦除支持的语法）"
  printf 'ok   %s\n' "$file"
done

# ── 2. Lint、类型检查与构建 ──────────────────────────────────────────────────
step "2/5 Lint、类型检查与构建"
[ -x node_modules/.bin/tsc ] && [ -x node_modules/.bin/eslint ] || fail "未安装开发依赖，请先运行 npm ci"
npm run lint || fail "静态 Lint 未通过"
npm run typecheck || fail "类型检查未通过"
# Release CI packages the source tree after verify; leave no new dist/ in a clean checkout.
if [ ! -e dist ] && [ ! -L dist ]; then
  trap 'rm -rf -- dist' EXIT
fi
npm run build || fail "构建未通过"

# ── 3. 离线回环自测 ───────────────────────────────────────────────────────────
step "3/5 离线回环自测（只连 127.0.0.1 仿真器）"
node --test tests/bridges.test.mjs || fail "本地桥生命周期自测未全部通过"
node tests/selftest.ts || fail "离线回环自测未全部通过（详见上方输出与 $REPORT）"

# ── 4. 编译产物冒烟与六向入口自检 ──────────────────────────────────────────────
step "4/5 编译产物冒烟与六向入口自检"
HELP="$(node dist/cli.js --help)" || fail "编译产物无法运行 --help"
[[ "$HELP" == *"用法："* ]] || fail "编译产物未输出帮助"
DIRECTIONS="$(node dist/cli.js directions)" || fail "编译产物无法运行 directions"
printf '%s\n' "$DIRECTIONS"
COUNT="$(printf '%s\n' "$DIRECTIONS" | grep -c '→' || true)"
[ "$COUNT" = "6" ] || fail "方向数量应为 6，实际 $COUNT"

# ── 5. 仓库自检（Git 仓库友好，不依赖任何手工冻结清单） ────────────────────────
step "5/5 仓库自检"
for file in src/cli.ts src/server.ts src/core/{core,engine,ledger,store,matcher,llm-config}.ts \
            src/platforms/{adapters,login,keepalive,platforms,httpc,soda-select,qqr,qrcode}.ts \
            src/watch/{watch,library,watch-cursor}.ts tests/{selftest,emulators}.ts tests/selftest-barrier.mjs \
            eslint.config.mjs eslint-suppressions.json scripts/{arch-lint,bridges,start}.mjs \
            patches/{netease-proxy,qq-search-cookie}.mjs tests/bridges.test.mjs \
            formal/Sync.tla formal/Sync.cfg formal/Sync-ci.cfg \
            formal/Race.tla formal/Race.cfg formal/Race-ci-web.cfg formal/Race-ci-published.cfg; do
  [ -f "$file" ] || fail "缺少必需文件：$file"
done
printf 'ok   必需源码与 TLA+ 模型/配置齐全\n'

if command -v git >/dev/null 2>&1 && git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  TRACKED="$(git ls-files -- dist state selftest-report.json .env '*.jar' || true)"
  [ -z "$TRACKED" ] || fail "以下本机状态/凭据产物不应被 Git 跟踪：$TRACKED"
  printf 'ok   未跟踪任何本机状态/凭据产物\n'
else
  printf '跳过：不在 Git 仓库内，跳过跟踪文件自检\n'
fi

printf '\n✓ 全部通过：语法闸门、Lint、类型检查与构建、离线回环自测、编译产物冒烟与六向入口、仓库自检\n'
printf '自测报告：%s\n' "$REPORT"

#!/usr/bin/env bash
# verify-music-pilot 自检：判定本轮「能不能驱动、驱动到哪一级」。
# 严格只读：不写任何状态文件、不带任何凭证、只探本机端口与本地会话文件。
# 用法：bash .agents/skills/verify-music-pilot/bin/doctor.sh [--require-write]
#
# fail-closed：
#   - node / timeout / curl 缺任何一个，立即以非零退出；
#   - 仓库 `src/cli.ts doctor --json` 非零退出、没有任何输出、输出无法解析、
#     缺少 platforms 数组——任何一项都判「不可驱动」并以非零退出，
#     绝不把「没读到」当成「通过」；
#   - --require-write 下只有「可驱动只读+写入」才返回 0。
set -euo pipefail

REQUIRE_WRITE=0
for arg in "$@"; do
  case "$arg" in
    --require-write) REQUIRE_WRITE=1 ;;
    -h|--help) echo "用法: doctor.sh [--require-write]"; exit 0 ;;
    *) echo "未知参数: $arg" >&2; exit 2 ;;
  esac
done

for tool in node timeout curl; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "不可驱动：缺少 $tool（doctor.sh 需要 node / timeout / curl）" >&2
    exit 1
  fi
done

SKILL_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REPO="$(cd "$SKILL_DIR/../../.." && pwd)"
NETEASE_BASE="${MUSICPILOT_NETEASE_BASE:-http://127.0.0.1:3000}"
QQ_BASE="${MUSICPILOT_QQ_BASE:-http://127.0.0.1:3300}"
CONSOLE_BASE="${MUSICPILOT_CONSOLE_BASE:-http://127.0.0.1:8730}"

[ -f "$REPO/src/cli.ts" ] || { echo "不可驱动：$REPO 下找不到 src/cli.ts（脚本定位到的仓库根不对）" >&2; exit 1; }

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

# 1) Node 版本：原生 TS 类型擦除要求 >= 22.18
NODE_OK=0
NODE_VERSION="$(node -v 2>/dev/null || echo 'none')"
if [ "$NODE_VERSION" != 'none' ]; then
  MAJOR="${NODE_VERSION#v}"; MAJOR="${MAJOR%%.*}"
  REST="${NODE_VERSION#v*.}"; MINOR="${REST%%.*}"
  if [ "$MAJOR" -gt 22 ] 2>/dev/null || { [ "$MAJOR" -eq 22 ] 2>/dev/null && [ "$MINOR" -ge 18 ] 2>/dev/null; }; then
    NODE_OK=1
  fi
fi

# 2) 端口探活（curl 绕开本机代理）
probe() {
  local code
  code="$(curl -sS --noproxy '*' -m 5 -o /dev/null -w '%{http_code}' "$1" 2>/dev/null)" || code=000
  [ -n "$code" ] || code=000
  printf '%s' "$code"
}
NETEASE_HTTP="$(probe "$NETEASE_BASE/")"
QQ_HTTP="$(probe "$QQ_BASE/")"
CONSOLE_HTTP="$(probe "$CONSOLE_BASE/api/directions")"
CONSOLE_OK=0
if [ "$CONSOLE_HTTP" = '200' ]; then
  if curl -sS --noproxy '*' -m 5 "$CONSOLE_BASE/api/directions" 2>/dev/null \
      | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);process.exit(j.ok===true&&Array.isArray(j.directions)&&j.directions.length===6?0:1)}catch{process.exit(1)}})'; then
    CONSOLE_OK=1
  fi
fi

# 3) 仓库自带 doctor（只读）：桥可达性、信任、登录、过期、状态目录权限
DOCTOR_EXIT=0
( cd "$REPO" && MUSICPILOT_NETEASE_BASE="$NETEASE_BASE" MUSICPILOT_QQ_BASE="$QQ_BASE" \
    MUSICPILOT_TRUST_BRIDGE="${MUSICPILOT_TRUST_BRIDGE:-enforce}" \
    timeout 90 node src/cli.ts doctor --json ) > "$TMP/doctor.txt" 2> "$TMP/doctor.err" || DOCTOR_EXIT=$?

cat > "$TMP/analyze.mjs" <<'NODE'
import { readFileSync } from 'node:fs'

const env = process.env
let raw = ''
try {
  raw = readFileSync(env.DOCTOR_JSON, 'utf8')
} catch (e) {
  console.log(`✗ 无法读取 doctor 输出（${env.DOCTOR_JSON}）：${e.message}`)
  console.log('结论: 不可驱动')
  process.exit(1)
}
const start = raw.indexOf('{')
const end = raw.lastIndexOf('}')
let d = null
if (start >= 0 && end > start) {
  try { d = JSON.parse(raw.slice(start, end + 1)) } catch { d = null }
}

const lines = []
const problems = []
const warnings = []

lines.push('== 环境 ==')
lines.push(`Node: ${env.NODE_VERSION}（要求 >= v22.18）${env.NODE_OK === '1' ? '' : '  ✗'}`)
lines.push(`网易云桥 ${env.NETEASE_BASE} → HTTP ${env.NETEASE_HTTP}`)
lines.push(`QQ 桥 ${env.QQ_BASE} → HTTP ${env.QQ_HTTP}`)
lines.push(`控制台 ${env.CONSOLE_BASE}/api/directions → HTTP ${env.CONSOLE_HTTP}${env.CONSOLE_OK === '1' ? '（6 个方向）' : '  ✗'}`)

if (env.NODE_OK !== '1') problems.push(`Node 版本过低：${env.NODE_VERSION}，需要 >= v22.18`)
if (env.CONSOLE_OK !== '1') warnings.push('控制台不可用或方向数不是 6：本轮只能用 CLI 驱动，页面/接口路径跳过')

const usable = []
const writable = []

// fail-closed：仓库 doctor 自己失败时，即使输出里能解析出 JSON 也不采信。
if (env.DOCTOR_EXIT !== '0') {
  problems.push(`仓库 doctor 非零退出（退出码 ${env.DOCTOR_EXIT}）：先看 stderr，不把它当成通过`)
}
if (raw.trim().length === 0) {
  problems.push('仓库 doctor 没有任何输出')
} else if (d === null) {
  problems.push(`无法解析 doctor --json 输出（退出码 ${env.DOCTOR_EXIT}），先看 stderr`)
} else {
  const sessions = new Map((Array.isArray(d.sessions) ? d.sessions : []).map((s) => [s.platform, s]))
  const signer = typeof d.sodaSigner === 'string' ? d.sodaSigner : '未知'
  const stateMode = d.state?.mode
  lines.push('')
  lines.push('== 平台 ==')
  if (stateMode && stateMode !== '700') {
    problems.push(`状态目录权限过宽：${d.state?.dir} mode=${stateMode}（应为 700）`)
  }
  if (!Array.isArray(d.platforms)) {
    problems.push('doctor --json 缺少 platforms 数组，无法判定平台状态')
  }
  for (const p of Array.isArray(d.platforms) ? d.platforms : []) {
    const s = sessions.get(p.platform) ?? {}
    const logged = p.logged === true
    const expired = s.expired === true
    const reachable = p.needsBridge === true ? p.bridgeReachable === true : true
    const trusted = p.needsBridge === true ? typeof p.trust === 'string' && p.trust.startsWith('通过') : true
    const canWrite = p.platform === 'soda' ? signer !== '未配置' : reachable && trusted
    const ok = logged && !expired && reachable && trusted
    if (ok) usable.push(p.platform)
    if (ok && canWrite) writable.push(p.platform)
    lines.push(
      `${p.platform}（${p.label}）: 登录=${logged ? '是' : '否'} 会话=${expired ? '已过期' : logged ? '有效' : '—'}` +
        ` 桥=${p.needsBridge === true ? (reachable ? '可达' : '不可达') : '直连'} 信任=${p.needsBridge === true ? (trusted ? '通过' : '拒绝') : '不适用'}` +
        ` 可写=${canWrite ? '是' : '否'}`,
    )
    if (p.needsBridge === true && !reachable) {
      const base = p.platform === 'netease' ? env.NETEASE_BASE : env.QQ_BASE
      const http = p.platform === 'netease' ? env.NETEASE_HTTP : env.QQ_HTTP
      problems.push(`${p.label} 本地桥不可达（${base}，HTTP ${http}）；enforce 下 trust 显示「拒绝」只是不可达的结果`)
    }
    // fail-closed：本机探活自己都连不上，却采信 doctor 的「可达」，等于把「没读到」当成「通过」。
    if (p.needsBridge === true && reachable) {
      const own = p.platform === 'netease' ? env.NETEASE_HTTP : p.platform === 'qq' ? env.QQ_HTTP : null
      if (own === '000') {
        problems.push(`${p.label} 本机探活失败（HTTP 000）但 doctor 声称桥可达：判据矛盾，按不可达处理`)
      }
    }
    if (p.needsBridge === true && reachable && !trusted) {
      problems.push(`${p.label} 桥可达但未通过信任校验（${p.trust}）`)
    }
    if (!logged) warnings.push(`${p.label} 未登录：相关方向本轮不可测`)
    if (expired) warnings.push(`${p.label} 会话已过期：${s.expiredReason ?? '需重新扫码'}`)
  }
  lines.push(`汽水签名服务: ${signer}`)
  if (signer === '未配置') warnings.push('汽水写请求缺少签名服务：汽水方向只读可测，写入会被拒绝')

  const blockers = Array.isArray(d.blockers) ? d.blockers : []
  if (blockers.length > 0) {
    lines.push('')
    lines.push('== doctor blockers ==')
    for (const b of blockers) lines.push(`- ${typeof b === 'string' ? b : JSON.stringify(b)}`)
  }
}

lines.push('')
lines.push('== 结论 ==')
let verdict
let code = 0
if (problems.length > 0) {
  verdict = '不可驱动'
  for (const p of problems) lines.push(`✗ ${p}`)
  code = 1
} else if (usable.length < 2) {
  verdict = '不可驱动'
  lines.push(`✗ 可用平台不足两个（可用：${usable.join(',') || '无'}），构不成一个同步方向`)
  code = 1
} else if (writable.length >= 2) {
  verdict = '可驱动只读+写入'
  lines.push(`可用平台：${usable.join(', ')}；其中可写：${writable.join(', ')}`)
} else {
  verdict = '可驱动只读'
  lines.push(`可用平台：${usable.join(', ')}；可写平台不足两个（可写：${writable.join(',') || '无'}）`)
}
for (const w of warnings) lines.push(`! ${w}`)
if (env.REQUIRE_WRITE === '1' && verdict !== '可驱动只读+写入') {
  lines.push('✗ 指定了 --require-write，但当前不满足写入条件')
  code = 1
}
lines.push(`结论: ${verdict}`)
console.log(lines.join('\n'))
process.exit(code)
NODE

STATUS=0
DOCTOR_JSON="$TMP/doctor.txt" \
NODE_VERSION="$NODE_VERSION" NODE_OK="$NODE_OK" \
NETEASE_BASE="$NETEASE_BASE" NETEASE_HTTP="$NETEASE_HTTP" \
QQ_BASE="$QQ_BASE" QQ_HTTP="$QQ_HTTP" \
CONSOLE_BASE="$CONSOLE_BASE" CONSOLE_HTTP="$CONSOLE_HTTP" CONSOLE_OK="$CONSOLE_OK" \
DOCTOR_EXIT="$DOCTOR_EXIT" REQUIRE_WRITE="$REQUIRE_WRITE" \
  node "$TMP/analyze.mjs" || STATUS=$?

if [ -s "$TMP/doctor.err" ]; then
  echo ""
  echo "== doctor stderr =="
  tail -n 20 "$TMP/doctor.err"
fi

echo ""
echo "本命令只读：未写任何状态文件，未带任何凭证。"
exit "$STATUS"

#!/usr/bin/env node
// restore-targets.mjs —— 从本轮 sync / watch 的 JSON 产物里提取「本轮实际写入的目标平台曲目 ID」，
// 按目标平台分流成两份待删清单，并用开跑前的基线 ID 列表做最后一道护栏。
//
// 用法：
//   node .agents/skills/verify-music-pilot/bin/restore-targets.mjs --run-dir "$RUN_DIR" \
//        [--input <文件> ...] [--qq-baseline <文件>] [--netease-baseline <文件>] \
//        [--skip-unrecognized] [--expect-empty] [--dry-run]
//
// 铁律（违反任何一条都算 P0，会误删用户真实收藏）：
//   1. 只认各 report 里实际写入的 report.written（**源**曲目 ID），再经「同一个 report 的 plan.items」
//      按 source.id 映射到 item.target?.id ?? item.ref?.id。
//      present / done / uncertain / blocked / unmatched / unresolved / suppressed / checking
//      以及「pending 但本轮没写入」的条目一律不进待删名单（它们是用户原有基线或本轮零写入）。
//   2. 严格按 plan.to 分流：qq -> 89-restore-qq.txt，netease -> 89-restore-netease.txt。
//      绝不把 QQ 的 mid 送去网易云删，也绝不把网易云数字 ID 送去 QQ 取消喜欢。
//   3. 基线护栏：待删 ID 若出现在 01-baseline-<平台>-ids.txt 里，一律排除并打印。
//   4. fail-closed：任何无法映射、状态矛盾、跨平台串台、基线文件缺失都非零退出，
//      并且会删掉旧的待删清单，绝不留下半份 / 上一轮的清单给后面的删除循环用。
//      唯一被显式忽略的是**已知只读状态快照**（如 `08-watch-state.json`：basename 匹配
//      `*-watch-state.json`、对象含 ok / library / sessions 且不含 rounds / directions / written），
//      它只是本轮状态的只读副本、不含任何写入记录，忽略它不算放宽 fail-closed。
//
// 退出码：
//   0 成功（两份清单可能都为空）
//   2 参数 / JSON 解析 / 结构错误（含无法识别的产物文件）
//   3 基线文件缺失或不可读（无法做基线护栏）
//   4 有 written 无法映射到目标 ID（watch 方向缺 report/plan、源 ID 无对应条目、状态矛盾）
//   5 同一个 ID 同时出现在两个平台的待删清单（串台嫌疑）
//   6 目标 ID 形态非法（网易云必须纯数字；QQ 必须是 mid；含空白 / 引号 / & ? = # 一律拒绝）
//   多个问题并存时取最大退出码。

import { existsSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'

const EXIT_OK = 0
const EXIT_USAGE = 2
const EXIT_BASELINE = 3
const EXIT_UNMAPPED = 4
const EXIT_CROSS = 5
const EXIT_ID = 6

const SCAN_PATTERN = /^0.*(sync|watch).*\.json$/i
const READONLY_SNAPSHOT_PATTERN = /-watch-state\.json$/i
const READONLY_SNAPSHOT_REQUIRED = ['ok', 'library', 'sessions']
const READONLY_SNAPSHOT_FORBIDDEN = ['rounds', 'directions', 'written']
const QQ_BASELINE_NAME = '01-baseline-qq-ids.txt'
const NETEASE_BASELINE_NAME = '01-baseline-netease-ids.txt'
const OUT_QQ = '89-restore-qq.txt'
const OUT_NETEASE = '89-restore-netease.txt'
const OUT_HUMAN = '89-restore-targets.txt'

const problems = []
const warnings = []
const notes = []
const ignoredSnapshots = []

function problem(code, message) {
  problems.push({ code, message })
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function usage() {
  process.stdout.write(
    [
      '用法: restore-targets.mjs --run-dir <run 目录> [--input <文件> ...]',
      '       [--qq-baseline <文件>] [--netease-baseline <文件>]',
      '       [--skip-unrecognized] [--expect-empty] [--dry-run]',
      '',
      '--run-dir           扫 <run 目录> 下名字匹配 0*(sync|watch)*.json 的产物；',
      '                    基线默认取 <run 目录>/01-baseline-{qq,netease}-ids.txt；',
      '                    清单写到 <run 目录>/89-restore-{qq,netease}.txt 与 89-restore-targets.txt。',
      '--input <文件>      额外（或唯一）的产物文件，可重复；必须是 sync / watch 的 --json 输出。',
      '--qq-baseline       覆盖 QQ 基线 ID 列表路径。',
      '--netease-baseline  覆盖网易云基线 ID 列表路径。',
      '--skip-unrecognized 遇到无法识别的产物文件只告警不报错（默认 fail-closed 报错）。',
      '                    已知的只读状态快照（*-watch-state.json，含 ok/library/sessions 且不含',
      '                    rounds/directions/written）一律识别为「忽略」，不受此开关影响。',
      '--expect-empty      明确声明本轮零写入：允许没有任何产物，输出两份空清单。',
      '--dry-run           只打印待删清单，不写也不删任何文件。',
      '',
      '退出码: 0 成功 / 2 参数或结构错误 / 3 基线缺失 / 4 无法映射 / 5 串台 / 6 ID 形态非法',
      '',
    ].join('\n'),
  )
}

// ── 参数 ──────────────────────────────────────────────────────────────────────
let runDir = ''
let qqBaseline = ''
let neteaseBaseline = ''
let skipUnrecognized = false
let expectEmpty = false
let dryRun = false
const inputs = []

for (let index = 0; index < process.argv.length - 2; index += 1) {
  const arg = process.argv[index + 2]
  if (arg === '--run-dir') {
    runDir = process.argv[(index += 1) + 2] ?? ''
    continue
  }
  if (arg === '--input') {
    inputs.push(process.argv[(index += 1) + 2] ?? '')
    continue
  }
  if (arg === '--qq-baseline') {
    qqBaseline = process.argv[(index += 1) + 2] ?? ''
    continue
  }
  if (arg === '--netease-baseline') {
    neteaseBaseline = process.argv[(index += 1) + 2] ?? ''
    continue
  }
  if (arg === '--skip-unrecognized') {
    skipUnrecognized = true
    continue
  }
  if (arg === '--expect-empty') {
    expectEmpty = true
    continue
  }
  if (arg === '--dry-run') {
    dryRun = true
    continue
  }
  if (arg === '-h' || arg === '--help') {
    usage()
    process.exit(EXIT_OK)
  }
  if (arg.startsWith('-')) {
    console.error(`✗ 未知参数：${arg}`)
    process.exit(EXIT_USAGE)
  }
  inputs.push(arg)
}

if (!runDir && inputs.length === 0) {
  console.error('✗ 至少要给 --run-dir 或一个 --input 产物文件。')
  usage()
  process.exit(EXIT_USAGE)
}

if (runDir) {
  if (!existsSync(runDir) || !statSync(runDir).isDirectory()) {
    console.error(`✗ run 目录不存在或不是目录：${runDir}`)
    process.exit(EXIT_USAGE)
  }
  runDir = resolve(runDir)
}

// ── 收集产物文件 ──────────────────────────────────────────────────────────────
const files = []
if (runDir) {
  for (const name of readdirSync(runDir).sort()) {
    if (SCAN_PATTERN.test(name)) files.push(join(runDir, name))
  }
}
for (const input of inputs) {
  if (!input) {
    console.error('✗ --input 后面缺文件路径。')
    process.exit(EXIT_USAGE)
  }
  files.push(resolve(input))
}
const uniqueFiles = [...new Set(files)]

if (uniqueFiles.length === 0 && !expectEmpty) {
  console.error(
    `✗ 没有找到任何 sync / watch 产物（扫描规则 ${SCAN_PATTERN}，目录 ${runDir || '(未给 --run-dir)'}）。`,
  )
  console.error('  本轮若确实零写入，显式加 --expect-empty；否则用 --input 传入真实产物文件。')
  process.exit(EXIT_USAGE)
}

// ── 从产物里摘出「report + plan + written」候选 ───────────────────────────────
const candidates = []

function pushCandidate(file, trail, plan, written) {
  candidates.push({ file, trail, plan, written })
}

function harvest(doc, file, trail, fallbackPlan) {
  if (Array.isArray(doc)) {
    let recognized = false
    doc.forEach((element, index) => {
      if (harvest(element, file, `${trail}[${index}]`, fallbackPlan)) recognized = true
    })
    return recognized
  }
  if (!isObject(doc)) return false

  // CLI `sync --json` 顶层就是 report；Web `/api/sync` 是 { ok, report, library }；
  // watch 的方向里可能直接挂 report（也可能挂 plan + written 数组）。
  if (Array.isArray(doc.written)) {
    const plan = isObject(doc.plan) ? doc.plan : isObject(fallbackPlan) ? fallbackPlan : null
    pushCandidate(file, trail, plan, doc.written)
    return true
  }

  let recognized = false
  if (isObject(doc.report)) {
    if (harvest(doc.report, file, `${trail}.report`, isObject(doc.plan) ? doc.plan : fallbackPlan)) recognized = true
  }
  for (const key of ['rounds', 'directions']) {
    const list = doc[key]
    if (!Array.isArray(list)) continue
    recognized = true
    list.forEach((entry, index) => {
      const entryTrail = key === 'rounds' ? `${trail}.rounds[${index}]` : `${trail}.directions[${index}]`
      if (isReportShaped(entry)) {
        pushCandidate(file, entryTrail, entry.plan, entry.written)
        return
      }
      const directions = Array.isArray(entry?.directions) ? entry.directions : [entry]
      directions.forEach((direction, directionIndex) => {
        const directionTrail = Array.isArray(entry?.directions)
          ? `${entryTrail}.directions[${directionIndex}]`
          : entryTrail
        harvestDirection(direction, file, directionTrail)
      })
    })
  }
  return recognized
}

function isReportShaped(value) {
  return isObject(value) && isObject(value.plan) && Array.isArray(value.written)
}

// 已知的只读状态快照（如 08-watch-state.json）：只是本轮状态的只读副本，不含任何写入记录。
// 判定必须同时满足：basename 匹配 *-watch-state.json、对象含 ok / library / sessions、
// 且**不含** rounds / directions / written（只要带其中一个就按未知产物 fail-closed 处理）。
function isReadOnlyStateSnapshot(doc, file) {
  if (!isObject(doc)) return false
  if (!READONLY_SNAPSHOT_PATTERN.test(basename(file))) return false
  if (!READONLY_SNAPSHOT_REQUIRED.every((key) => key in doc)) return false
  if (READONLY_SNAPSHOT_FORBIDDEN.some((key) => key in doc)) return false
  return true
}

function harvestDirection(direction, file, trail) {
  if (!isObject(direction)) return
  const label = `${file} ${trail}（${direction.from ?? '?'}→${direction.to ?? '?'}）`
  if (isObject(direction.report)) {
    harvest(direction.report, file, `${trail}.report`, isObject(direction.plan) ? direction.plan : null)
    return
  }
  if (isObject(direction.plan)) {
    if (Array.isArray(direction.written)) {
      pushCandidate(file, trail, direction.plan, direction.written)
      return
    }
    if (typeof direction.written === 'number' && direction.written > 0) {
      problem(
        EXIT_UNMAPPED,
        `${label}：方向报告写入 ${direction.written} 首，但该方向 JSON 里没有 report/plan，` +
          '无法把源 ID 映射到目标 ID（watch 的 DirectionOutcome 只带条数）。' +
          '请改用带 report 的产物，或人工核对该方向的写入后手工复原。',
      )
    }
    return
  }
  if (typeof direction.written === 'number' && direction.written > 0) {
    problem(
      EXIT_UNMAPPED,
      `${label}：方向报告写入 ${direction.written} 首，但该方向 JSON 里没有 report/plan，` +
        '无法把源 ID 映射到目标 ID（watch 的 DirectionOutcome 只带条数）。' +
        '请改用带 report 的产物，或人工核对该方向的写入后手工复原。',
    )
    return
  }
  if (Array.isArray(direction.written) && direction.written.length > 0) {
    problem(EXIT_UNMAPPED, `${label}：方向带 written 数组但没有 plan，无法映射目标 ID。`)
  }
}

for (const file of uniqueFiles) {
  if (!existsSync(file)) {
    problem(EXIT_USAGE, `产物文件不存在：${file}`)
    continue
  }
  let doc
  try {
    doc = JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    problem(EXIT_USAGE, `产物文件不是合法 JSON：${file}（${error.message}）`)
    continue
  }
  const recognized = harvest(doc, file, '$', null)
  if (!recognized) {
    if (isReadOnlyStateSnapshot(doc, file)) {
      ignoredSnapshots.push(basename(file))
      continue
    }
    const looksLikePreview = isObject(doc) && isObject(doc.plan) && !Array.isArray(doc.written)
    const hint = looksLikePreview ? '（看起来是 preview 输出：预览不写平台，不参与复原清单）' : ''
    if (skipUnrecognized) {
      warnings.push(`跳过无法识别的产物文件：${file}${hint}`)
    } else {
      problem(
        EXIT_USAGE,
        `无法识别的产物文件：${file}${hint}。只接受 sync / watch 的 --json 输出；` +
          '若它确实无关，用 --skip-unrecognized 放宽。',
      )
    }
  }
}

// ── written（源 ID）→ 目标平台 ID ─────────────────────────────────────────────
const PLATFORMS = new Set(['qq', 'netease', 'soda'])
const ID_SHAPE = /^[A-Za-z0-9._:-]{1,64}$/
const NETEASE_ID_SHAPE = /^\d{1,20}$/
const QQ_MID_SHAPE = /^[A-Za-z0-9]{1,64}$/

const buckets = { qq: new Map(), netease: new Map() }
const sodaWritten = []
const mappingLines = []

for (const candidate of candidates) {
  const { file, trail, plan } = candidate
  const written = candidate.written
  if (!Array.isArray(written)) {
    problem(EXIT_USAGE, `${file} ${trail}：written 不是数组。`)
    continue
  }
  const sourceIds = []
  for (const raw of written) {
    if (typeof raw === 'string' || typeof raw === 'number') {
      const id = String(raw).trim()
      if (id) sourceIds.push(id)
      else problem(EXIT_USAGE, `${file} ${trail}：report.written 里有空 ID。`)
    } else {
      problem(EXIT_USAGE, `${file} ${trail}：report.written 里有非字符串元素（${JSON.stringify(raw)}）。`)
    }
  }
  if (sourceIds.length === 0) {
    notes.push(`${basename(file)} ${trail}：written 为空（本轮零写入）`)
    continue
  }
  if (!isObject(plan) || !Array.isArray(plan.items)) {
    problem(
      EXIT_UNMAPPED,
      `${file} ${trail}：report.written 有 ${sourceIds.length} 首（${sourceIds.join(', ')}）` +
        '但没有 plan.items，无法映射目标 ID。',
    )
    continue
  }
  const to = typeof plan.to === 'string' ? plan.to : ''
  if (!PLATFORMS.has(to)) {
    problem(
      EXIT_USAGE,
      `${file} ${trail}：plan.to = ${JSON.stringify(plan.to)} 不是 qq / netease / soda，拒绝猜测分流。`,
    )
    continue
  }
  const scope = typeof plan.scope === 'string' ? plan.scope : '(无 scope)'

  for (const sourceId of sourceIds) {
    const matches = plan.items.filter(
      (item) => isObject(item) && isObject(item.source) && String(item.source.id) === sourceId,
    )
    if (matches.length === 0) {
      problem(
        EXIT_UNMAPPED,
        `${file} ${trail}：report.written 里的源 ID ${sourceId} 在 plan.items 里找不到对应条目，拒绝猜测目标 ID。`,
      )
      continue
    }
    for (const item of matches) {
      const state = typeof item.state === 'string' ? item.state : '(无 state)'
      if (state !== 'ready' && state !== 'pending') {
        problem(
          EXIT_UNMAPPED,
          `${file} ${trail}：源 ID ${sourceId} 在计划里是 ${state} 状态；只有 ready（首次写入）与 ` +
            'pending（同凭据重发）才可能本轮写入。拒绝把它放进待删名单。',
        )
        continue
      }
      const rawTarget = item.target?.id ?? item.ref?.id
      const targetId =
        typeof rawTarget === 'string' || typeof rawTarget === 'number' ? String(rawTarget).trim() : ''
      if (!targetId) {
        problem(
          EXIT_UNMAPPED,
          `${file} ${trail}：源 ID ${sourceId} 的条目既没有 target.id 也没有 ref.id，无法确定目标平台 ID。`,
        )
        continue
      }
      if (!ID_SHAPE.test(targetId)) {
        problem(
          EXIT_ID,
          `${file} ${trail}：源 ID ${sourceId} 的目标 ID ${JSON.stringify(rawTarget)} 形态非法` +
            '（含空白 / 引号 / & ? = # 等），拒绝写进待删清单。',
        )
        continue
      }
      if (to === 'netease' && !NETEASE_ID_SHAPE.test(targetId)) {
        problem(
          EXIT_ID,
          `${file} ${trail}：网易云目标 ID ${targetId} 不是纯数字（源 ${sourceId}）：疑似把别的平台 ID 串台。`,
        )
        continue
      }
      if (to === 'qq' && !QQ_MID_SHAPE.test(targetId)) {
        problem(
          EXIT_ID,
          `${file} ${trail}：QQ 目标 ID ${targetId} 不是 mid 形态 /^[A-Za-z0-9]{1,64}$/（源 ${sourceId}）：疑似串台。`,
        )
        continue
      }
      if (to === 'soda') {
        sodaWritten.push({ id: targetId, sourceId, file: basename(file), trail })
        continue
      }
      const bucket = buckets[to]
      if (!bucket.has(targetId)) {
        bucket.set(targetId, { id: targetId, platform: to, sourceId, file: basename(file), trail, state, scope })
      }
      mappingLines.push(
        `${to}\t${targetId}\t源 ${sourceId}\t${state}\tscope=${scope}\t${basename(file)} ${trail}`,
      )
    }
  }
}

// ── 基线护栏 ─────────────────────────────────────────────────────────────────
const baselinePaths = {
  qq: qqBaseline ? resolve(qqBaseline) : runDir ? join(runDir, QQ_BASELINE_NAME) : '',
  netease: neteaseBaseline ? resolve(neteaseBaseline) : runDir ? join(runDir, NETEASE_BASELINE_NAME) : '',
}
const excluded = []

for (const platform of ['qq', 'netease']) {
  const bucket = buckets[platform]
  const basePath = baselinePaths[platform]
  if (bucket.size === 0) {
    if (basePath && !existsSync(basePath)) {
      warnings.push(`${platform} 无待删 ID，基线文件不存在也不影响：${basePath}`)
    }
    continue
  }
  if (!basePath) {
    problem(
      EXIT_BASELINE,
      `${platform} 有 ${bucket.size} 个待删 ID，但没有基线文件可做护栏（给 --run-dir 或 --${platform}-baseline）。`,
    )
    continue
  }
  if (!existsSync(basePath)) {
    problem(EXIT_BASELINE, `找不到基线 ID 列表，无法做基线护栏：${basePath}`)
    continue
  }
  let text
  try {
    text = readFileSync(basePath, 'utf8')
  } catch (error) {
    problem(EXIT_BASELINE, `基线 ID 列表不可读：${basePath}（${error.message}）`)
    continue
  }
  const baseline = new Set()
  for (const line of text.split(/\r?\n/)) {
    const id = line.trim()
    if (!id || id.startsWith('#')) continue
    baseline.add(id)
  }
  for (const [id, info] of [...bucket]) {
    if (baseline.has(id)) {
      bucket.delete(id)
      excluded.push({ ...info, baseline: basename(basePath) })
    }
  }
}

// ── 串台检查 ─────────────────────────────────────────────────────────────────
for (const id of buckets.qq.keys()) {
  if (buckets.netease.has(id)) {
    problem(EXIT_CROSS, `ID ${id} 同时出现在 qq 与 netease 的待删清单里：疑似串台，拒绝输出任何清单。`)
  }
}

// ── 输出 ─────────────────────────────────────────────────────────────────────
const outPaths = {
  qq: runDir ? join(runDir, OUT_QQ) : '',
  netease: runDir ? join(runDir, OUT_NETEASE) : '',
  human: runDir ? join(runDir, OUT_HUMAN) : '',
}

if (problems.length > 0) {
  for (const item of problems) console.error(`✗ [exit ${item.code}] ${item.message}`)
  if (!dryRun) {
    for (const path of [outPaths.qq, outPaths.netease, outPaths.human]) {
      if (path && existsSync(path)) {
        rmSync(path)
        console.error(`已删除旧清单，防止后续删除循环误用：${path}`)
      }
    }
  }
  const code = problems.reduce((max, item) => Math.max(max, item.code), 0)
  console.error('中止：待删清单未生成，平台侧删除一步都不能做。')
  process.exit(code)
}

const qqIds = [...buckets.qq.keys()]
const neteaseIds = [...buckets.netease.keys()]

function writeAtomic(path, body) {
  const tmp = `${path}.tmp-${process.pid}`
  writeFileSync(tmp, body, { mode: 0o600 })
  renameSync(tmp, path)
}

const humanLines = [
  '# restore-targets：本轮实际写入的目标平台 ID（只取 report.written 经同一 report 的 plan.items 按 source.id 映射）',
  '# 分流：plan.to=qq -> 89-restore-qq.txt；plan.to=netease -> 89-restore-netease.txt',
  `# 基线护栏：排除 ${QQ_BASELINE_NAME} / ${NETEASE_BASELINE_NAME} 里已有的 ID`,
  `# generatedAt=${new Date().toISOString()}`,
  `# 待删 QQ（${qqIds.length} 首）`,
  ...qqIds.map((id) => {
    const info = buckets.qq.get(id)
    return `${id}\t源 ${info.sourceId}\t${info.state}\tscope=${info.scope}\t${info.file} ${info.trail}`
  }),
  `# 待删网易云（${neteaseIds.length} 首）`,
  ...neteaseIds.map((id) => {
    const info = buckets.netease.get(id)
    return `${id}\t源 ${info.sourceId}\t${info.state}\tscope=${info.scope}\t${info.file} ${info.trail}`
  }),
  `# 基线护栏排除（${excluded.length} 首，绝不删除）`,
  ...excluded.map((info) => `${info.platform}\t${info.id}\t源 ${info.sourceId}\t命中 ${info.baseline}`),
  `# 汽水方向写入（${sodaWritten.length} 首，需官方客户端手动取消喜欢）`,
  ...sodaWritten.map((info) => `${info.id}\t源 ${info.sourceId}\t${info.file} ${info.trail}`),
  '# 零写入 / 无目标的产物',
  ...notes,
  `# 已忽略的只读状态快照（${ignoredSnapshots.length} 个，不含写入记录）`,
  ...ignoredSnapshots.map((name) => `${name}\t只读状态快照，无 rounds/directions/written`),
  '',
]

if (!dryRun && runDir) {
  writeAtomic(outPaths.qq, qqIds.length ? `${qqIds.join('\n')}\n` : '')
  writeAtomic(outPaths.netease, neteaseIds.length ? `${neteaseIds.join('\n')}\n` : '')
  writeAtomic(outPaths.human, humanLines.join('\n'))
}

for (const warning of warnings) console.error(`! ${warning}`)
for (const name of ignoredSnapshots) {
  console.log(`[忽略]    ${name}    只读状态快照（ok/library/sessions，无 rounds/directions/written）`)
}

console.log('== 待删清单（删除前必须人工核对；只含本轮实际写入的目标 ID）==')
for (const id of qqIds) {
  const info = buckets.qq.get(id)
  console.log(`[qq]      ${id}    源 ${info.sourceId}    ${info.file} ${info.trail}`)
}
for (const id of neteaseIds) {
  const info = buckets.netease.get(id)
  console.log(`[netease] ${id}    源 ${info.sourceId}    ${info.file} ${info.trail}`)
}
for (const info of excluded) {
  console.log(`[基线护栏] 排除 ${info.platform} ${info.id}（源 ${info.sourceId}，命中 ${info.baseline}）`)
}
for (const info of sodaWritten) {
  console.log(`[soda]    ${info.id}    源 ${info.sourceId}    需官方客户端手动取消喜欢`)
}
console.log(
  `合计：qq ${qqIds.length} 首、netease ${neteaseIds.length} 首；` +
    `基线护栏排除 ${excluded.length} 首；汽水 ${sodaWritten.length} 首（需手动）。`,
)
if (qqIds.length === 0 && neteaseIds.length === 0) {
  console.log('本轮没有任何实际写入的目标 ID：无需平台侧删除，但仍要按 restore.md 回读确认条数回基线。')
}
if (dryRun) {
  console.log('--dry-run：未写入也未删除任何清单文件。')
} else if (runDir) {
  console.log(`清单已写入：${outPaths.qq}、${outPaths.netease}（人读映射：${outPaths.human}）`)
} else {
  console.log('未给 --run-dir：只打印清单，未写文件。')
}
process.exit(EXIT_OK)

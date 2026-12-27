// 命令行入口：登录扫码、选单确认、六向只读预览、单向增量同步、本地网页与离线自测。
// 约定：任何「拒绝继续」的失败都打印原因并以非零码退出，绝不静默跳过。
import { spawn } from 'node:child_process'
import { writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DIRECTIONS, Failure, isPlatform, platformLabel, type Platform } from './core/core.ts'
import { encode, toSvg, type Qr } from './platforms/qrcode.ts'
import { QR_POLL_INTERVAL_MS, loadSession, pollQr, saveSession, startQr, type QrHandle } from './platforms/login.ts'
import { adapterFor } from './platforms/adapters.ts'
import { NETEASE_BASE, QQ_BASE, SODA_API, SODA_SEARCH_API, assertBridgeTrusted, isLoopbackBase, sodaClient, supportsBridgeOwnerCheck, trustMode } from './platforms/platforms.ts'
import {
  clearSodaSelection,
  confirmSodaPlaylist,
  listSodaPlaylists,
  probeSodaSystemFavorites,
  saveSodaSelection,
  selectionLabel,
} from './platforms/soda-select.ts'
import { buildPlan, planSummary, previewAll, reportSummary, sync } from './core/engine.ts'
import { ROOT, STATE, fileMode, statePath } from './core/store.ts'
import { AuthFailure } from './platforms/httpc.ts'
import { libraryFile, libraryLines, librarySummary, openLibrary, updateLibraryFromReport } from './watch/library.ts'
import { sessionLiveness } from './platforms/keepalive.ts'
import { DEFAULT_WATCH_INTERVAL_MS, watch } from './watch/watch.ts'

const USAGE = `Music Pilot 0.2.3-cn.4（本地授权配置同步）

用法：
  npm run cli -- directions                      列出六个方向
  npm run cli -- status [平台] [--json]          查看本地会话与账号
  npm run cli -- login <平台>                    扫码登录（终端二维码 + 轮询）
  npm run cli -- select soda [--list]            查看汽水「我喜欢」来源判定
  npm run cli -- select soda --confirm-system    确认使用系统「我喜欢」
  npm run cli -- select soda --playlist <ID> --confirm [--i-verified]
                                              人工核对后确认某个本人歌单
  npm run cli -- select soda --clear             清除已确认的选单
  npm run cli -- preview <源> <目标> [--json] [--only <源曲目ID[,ID...]>]
                                              只读差异预览（不写任何平台）
  npm run cli -- preview-all [--json] [--only <源曲目ID[,ID...]>]
                                              六个方向一次性只读预览
  npm run cli -- sync <源> <目标> --yes [--json] [--only <源曲目ID[,ID...]>]
                                              单向增量同步（只新增，不删除）
  npm run cli -- serve [--port 8730]             本地网页：二维码、连接状态、六向预览与同步
  npm run cli -- watch [--interval <秒>] [--platforms soda,netease,qq] [--once] [--dry-run] [--backfill] [--json]
                                              后台常驻多平台自动监听同步（默认每 300 秒一轮）
  npm run cli -- library [--json]                查看本地统一喜欢库（state/library.json）
  npm run cli -- doctor [--json]                 扫码前置条件自检（本地桥、签名服务、会话）
  npm run cli -- selftest                        离线回环自测（不碰真实账号）
  npm run cli -- help

平台：soda（汽水音乐） netease（网易云音乐） qq（QQ 音乐）
选项：
  --only <源曲目ID[,ID...]>   只处理指定的源曲目；可逗号分隔，也可重复传参。
                              指定了源「我喜欢」里没有的 ID 直接报错（零写入）。
  --search-limit <N>          本次最多搜索多少首（默认 500）。
  --interval <秒>             watch 每轮巡检间隔（默认 300）。
  --platforms <列表>          watch 参与监听的平台（默认三平台全部）。
  --once                      watch 只跑一轮后退出（自测与 cron/systemd 托管用）。
  --dry-run                   watch 严格只读预览：不写平台，不改本地喜欢库、游标或会话。
  --backfill                  watch 显式回填历史；默认各方向首轮只建基线，之后只同步新增喜欢。
环境变量：MUSICPILOT_STATE、MUSICPILOT_SODA_BASE、MUSICPILOT_SODA_SEARCH_BASE、
          MUSICPILOT_NETEASE_BASE、MUSICPILOT_QQ_BASE、MUSICPILOT_TRUST_BRIDGE、
          QISHUI_SIGNER_URL（汽水写请求签名服务，缺失则拒绝写入）
          MUSICPILOT_LLM_BASE_URL / MUSICPILOT_LLM_API_KEY / MUSICPILOT_LLM_MODEL
            （同名多候选时的 LLM 选曲；未配置则多候选一律记为 uncertain，零写入）
          MUSICPILOT_LLM_TIMEOUT_MS（默认 20000）、MUSICPILOT_LLM_MAX_RETRIES（默认 1）
          MUSICPILOT_SEARCH_DELAY_MS（两次目标搜索间隔，默认 700，离线自测可设 0）
          MUSICPILOT_SEARCH_RETRY_LIMIT（搜索被限流 405/429 时最多退避重试几次，默认 3）
          MUSICPILOT_CHECKING_WINDOW_MS（写入后缓存观察窗口，默认 120000）
          MUSICPILOT_KEEPALIVE_INTERVAL_MS（三平台登录态保活间隔，默认 21600000 即 6 小时）
`

function fail(message: string): never {
  process.stderr.write(`${message}\n`)
  process.exit(1)
}

function usage(): never {
  process.stdout.write(USAGE)
  process.exit(2)
}

function argsOf(argv: string[]): { positional: string[]; flags: Record<string, string | boolean>; multi: Record<string, string[]> } {
  const positional: string[] = []
  const flags: Record<string, string | boolean> = {}
  /** 同一个 flag 重复传参时保留全部取值（--only 可重复传参）。 */
  const multi: Record<string, string[]> = {}
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!
    if (!token.startsWith('--')) {
      positional.push(token)
      continue
    }
    const name = token.slice(2)
    const next = argv[index + 1]
    if (next !== undefined && !next.startsWith('--')) {
      flags[name] = next
      const bucket = multi[name]
      if (bucket) bucket.push(next)
      else multi[name] = [next]
      index += 1
    } else {
      flags[name] = true
    }
  }
  return { positional, flags, multi }
}

/**
 * --only <源曲目ID[,ID...]>：可逗号分隔，也可重复传参。
 * 只处理指定的源曲目，避免 --search-limit 的次轮名额顺延误写下一首。
 */
function onlyOf(flags: Record<string, string | boolean>, multi: Record<string, string[]>): string[] | undefined {
  if (flags.only === true) fail('--only 需要源曲目 ID，例如 --only 123456 或 --only 123456,789012')
  const raw = multi.only ?? []
  // 完全没传 --only 才是全量同步；显式传了却解析不出任何有效 ID，必须报错退出，
  // 绝不能悄悄放宽成全量（否则一次手滑就会把整张歌单写进目标平台）。
  if (raw.length === 0) return undefined
  const ids = raw
    .flatMap((value) => value.split(','))
    .map((value) => value.trim())
    .filter((value) => value.length > 0)
  if (ids.length === 0) {
    fail('--only 解析后没有任何有效的源曲目 ID（例如 --only "" 或 --only " , "）：为避免误做全量同步，已直接退出（零写入）')
  }
  return [...new Set(ids)]
}

function requirePlatform(value: string | undefined, what: string): Platform {
  if (!value || !isPlatform(value)) fail(`${what} 必须是 soda / netease / qq 之一`)
  return value
}

function ascii(qr: Qr, margin = 2): string {
  const size = qr.size
  const at = (x: number, y: number): boolean => {
    if (x < 0 || y < 0 || x >= size || y >= size) return false
    return qr.modules[y]![x] === true
  }
  const rows: string[] = []
  for (let y = -margin; y < size + margin; y += 2) {
    let line = ''
    for (let x = -margin; x < size + margin; x += 1) {
      const top = at(x, y)
      const bottom = at(x, y + 1)
      line += top && bottom ? '█' : top ? '▀' : bottom ? '▄' : ' '
    }
    rows.push(line)
  }
  return rows.join('\n')
}

function qrSvg(url: string): string {
  return toSvg(encode(url), { margin: 4 })
}

async function cmdStatus(positional: string[], flags: Record<string, string | boolean>): Promise<void> {
  const platforms = positional[0] ? [requirePlatform(positional[0], '平台')] : [...(['soda', 'netease', 'qq'] as const)]
  const rows: Array<Record<string, unknown>> = []
  for (const platform of platforms) {
    const session = loadSession(platform)
    if (!session) {
      rows.push({ platform, label: platformLabel(platform), logged: false, accountId: null, nickname: null, note: '未登录' })
      continue
    }
    const row: Record<string, unknown> = {
      platform,
      label: platformLabel(platform),
      logged: true,
      accountId: session.accountId ?? null,
      nickname: session.nickname ?? null,
      savedAt: session.savedAt,
      note: '本地会话存在（未联网核对）',
    }
    if (flags.probe === true) {
      try {
        const adapter = adapterFor(platform, { cookie: session.cookie, bridgeCookie: session.bridgeCookie })
        const account = await adapter.account()
        row.accountId = account.id
        row.nickname = account.name || row.nickname
        row.note = '联网核对通过'
      } catch (error) {
        row.note = `联网核对失败：${error instanceof Error ? error.message : String(error)}`
      }
    }
    rows.push(row)
  }
  if (flags.json === true) {
    process.stdout.write(`${JSON.stringify(rows, null, 2)}\n`)
    return
  }
  for (const row of rows) {
    process.stdout.write(`${row.label}：${row.logged ? `已保存会话（账号 ${String(row.accountId ?? '未记录')}）` : '未登录'}；${String(row.note)}\n`)
  }
}

async function cmdLogin(positional: string[], flags: Record<string, string | boolean>): Promise<void> {
  const platform = requirePlatform(positional[0], '平台')
  const handle = await startQr(platform)
  const page = `http://127.0.0.1:${String(flags.port ?? 8730)}/?login=${platform}`
  process.stdout.write(`${platformLabel(platform)} 扫码登录\n`)
  if (handle.url) {
    process.stdout.write(`${ascii(encode(handle.url))}\n`)
    process.stdout.write(`二维码地址：${handle.url}\n`)
  }
  if (handle.image) {
    const file = statePath('qr', `${platform}.png`)
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    // arch-lint: qr-preview — 一次性二维码 PNG，不是持久 JSON 状态。
    writeFileSync(file, Buffer.from(handle.image.slice('data:image/png;base64,'.length), 'base64'), { mode: 0o600 })
    process.stdout.write(`二维码图片已保存：${file}\n`)
  }
  process.stdout.write(`也可以打开本地网页扫码：${page}\n`)
  process.stdout.write(`${handle.message}\n`)

  const deadline = handle.expiresAt
  // 汽水默认 6 秒一轮（过快的轮询会被 api.qishui.com 限流 error_code=7）；冷却期内按剩余秒数等待。
  const interval: number = QR_POLL_INTERVAL_MS[platform]
  let delay: number = interval
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, delay))
    const poll = await pollQr(handle)
    delay = poll.retryAfterMs && poll.retryAfterMs > interval ? poll.retryAfterMs : interval
    process.stdout.write(`  ${poll.message}\n`)
    if (poll.status === 'waiting' || poll.status === 'scanned') continue
    if (poll.status === 'expired') fail('二维码已过期，请重新执行 login')
    if (poll.status === 'failed') fail(`扫码失败：${poll.message}`)
    const cookie = poll.cookie
    if (!cookie) fail('扫码已确认但未拿到会话 Cookie，请重新扫码')
    const saved = await saveSession(platform, cookie, {
      ...(handle.qq?.bridgeCookie ? { bridgeCookie: handle.qq.bridgeCookie } : {}),
      ...(poll.nickname ? { nickname: poll.nickname } : {}),
    })
    const adapter = adapterFor(platform, { cookie: saved.cookie, bridgeCookie: saved.bridgeCookie })
    const account = await adapter.account()
    await saveSession(platform, saved.cookie, {
      ...(saved.bridgeCookie ? { bridgeCookie: saved.bridgeCookie } : {}),
      nickname: poll.nickname ?? account.name,
      accountId: account.id,
    })
    process.stdout.write(`登录成功：${platformLabel(platform)} 账号 ${account.id}${account.name ? `（${account.name}）` : ''}\n`)
    return
  }
  fail('二维码已超时，请重新执行 login')
}

async function cmdSelect(positional: string[], flags: Record<string, string | boolean>): Promise<void> {
  const platform = requirePlatform(positional[0], '平台')
  if (platform !== 'soda') fail('只有汽水需要显式确认「我喜欢」来源；网易云与 QQ 固定使用系统「我喜欢」')
  const session = loadSession('soda')
  if (!session) fail('汽水尚未登录，请先执行：npm run cli -- login soda')
  const client = sodaClient(session.cookie)
  const adapter = adapterFor('soda', { cookie: session.cookie })
  const account = await adapter.account()

  if (flags.clear === true) {
    await clearSodaSelection()
    process.stdout.write('已清除汽水选单确认记录。\n')
    return
  }
  if (flags.list === true) {
    const candidates = await listSodaPlaylists(client, account)
    if (flags.json === true) {
      process.stdout.write(`${JSON.stringify(candidates, null, 2)}\n`)
      return
    }
    const probe = await probeSodaSystemFavorites(client, account)
    process.stdout.write(`系统「我喜欢」判据：${probe.ok ? '可用' : `不可用（${probe.reason}）`}\n`)
    for (const candidate of candidates) {
      process.stdout.write(
        `- ${candidate.id} 「${candidate.name}」 曲目 ${candidate.trackCount ?? '未知'}${candidate.suspect ? ` ⚠ 疑似自建（${candidate.reasons.join('；')}），永不自动选中` : ''}\n`,
      )
    }
    return
  }
  if (flags['confirm-system'] === true) {
    const probe = await probeSodaSystemFavorites(client, account)
    if (!probe.ok) {
      fail(`系统「我喜欢」判据不可用（${probe.reason}），拒绝确认；未做任何写入。请改用 --playlist <ID> --confirm 人工确认。`)
    }
    const selection = await saveSodaSelection(account, { kind: 'system', label: '系统「我喜欢」收藏' })
    process.stdout.write(`已确认使用${selectionLabel({ kind: 'system', label: '系统「我喜欢」收藏' })}（记录时间 ${new Date(selection.confirmedAt).toISOString()}）。\n`)
    return
  }
  const playlistId = typeof flags.playlist === 'string' ? flags.playlist : ''
  if (playlistId && flags.confirm === true) {
    const selection = await confirmSodaPlaylist(client, account, playlistId, { verified: flags['i-verified'] === true })
    process.stdout.write(`已人工确认歌单：${selectionLabel(selection)}。\n`)
    return
  }
  usage()
}

async function cmdPreview(positional: string[], flags: Record<string, string | boolean>, multi: Record<string, string[]>): Promise<void> {
  const from = requirePlatform(positional[0], '源平台')
  const to = requirePlatform(positional[1], '目标平台')
  const only = onlyOf(flags, multi)
  const plan = await buildPlan(from, to, {
    resolve: flags['no-resolve'] !== true,
    ...(typeof flags['search-limit'] === 'string' ? { searchLimit: Number(flags['search-limit']) } : {}),
    ...(only ? { only } : {}),
  })
  if (flags.json === true) {
    process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`)
    return
  }
  process.stdout.write(`${planSummary(plan)}\n`)
  for (const item of plan.items) {
    const target = item.target ? ` → 目标「${item.target.title}」(${item.target.id})` : ''
    process.stdout.write(`  [${item.state}] ${item.source.title} / ${item.source.artist}${target}：${item.reason}\n`)
  }
  process.stdout.write('预览为只读：未向任何平台发出写入请求。\n')
}

async function cmdPreviewAll(flags: Record<string, string | boolean>, multi: Record<string, string[]>): Promise<void> {
  const only = onlyOf(flags, multi)
  const plans = await previewAll({ resolve: flags['no-resolve'] !== true, ...(only ? { only } : {}) })
  if (flags.json === true) {
    process.stdout.write(`${JSON.stringify(plans, null, 2)}\n`)
    return
  }
  for (const plan of plans) {
    process.stdout.write(`${planSummary(plan)}\n\n`)
  }
  process.stdout.write(`六个方向全部只读预览完成（${plans.length}/6）。\n`)
}

async function cmdSync(positional: string[], flags: Record<string, string | boolean>, multi: Record<string, string[]>): Promise<void> {
  const from = requirePlatform(positional[0], '源平台')
  const to = requirePlatform(positional[1], '目标平台')
  const only = onlyOf(flags, multi)
  if (flags.yes !== true) {
    const plan = await buildPlan(from, to, { ...(only ? { only } : {}) })
    process.stdout.write(`${planSummary(plan)}\n`)
    process.stdout.write('未加 --yes：本次只做了只读预览，未发出任何写入。\n')
    process.exit(2)
  }
  const report = await sync(from, to, {
    ...(typeof flags['search-limit'] === 'string' ? { searchLimit: Number(flags['search-limit']) } : {}),
    ...(only ? { only } : {}),
  })
  // 每次同步结束都原子更新本地统一喜欢库：任一平台新增喜欢 → 同步到其他平台 + 同步到本地记录。
  const library = await updateLibraryFromReport(report)
  if (flags.json === true) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  } else {
    process.stdout.write(`${reportSummary(report)}\n`)
    process.stdout.write(`本地统一喜欢库已更新：${librarySummary(library).tracks} 首（${libraryFile()}）\n`)
  }
  if (report.aborted) process.exit(3)
}

async function cmdLibrary(flags: Record<string, string | boolean>): Promise<void> {
  const library = openLibrary()
  const summary = librarySummary(library)
  if (flags.json === true) {
    process.stdout.write(`${JSON.stringify({ ok: true, summary, tracks: library.tracks }, null, 2)}\n`)
    return
  }
  process.stdout.write(`本地统一喜欢库：${summary.file}\n`)
  process.stdout.write(`曲目 ${summary.tracks} 首；多平台已铺开 ${summary.multiPlatform} 首；仅单平台 ${summary.singlePlatform} 首\n`)
  for (const platform of ['soda', 'netease', 'qq'] as const) {
    process.stdout.write(`  ${platformLabel(platform)}：${summary.byPlatform[platform]} 首\n`)
  }
  const statuses = Object.entries(summary.byStatus)
    .filter(([, count]) => count > 0)
    .map(([status, count]) => `${status}=${count}`)
    .join(' ')
  process.stdout.write(`状态分布：${statuses || '空'}\n`)
  for (const line of libraryLines(library)) process.stdout.write(`${line}\n`)
}

async function cmdWatch(flags: Record<string, string | boolean>): Promise<void> {
  let intervalMs = DEFAULT_WATCH_INTERVAL_MS
  if (flags.interval !== undefined) {
    const seconds = typeof flags.interval === 'string' ? Number(flags.interval) : Number.NaN
    if (!Number.isFinite(seconds) || seconds <= 0) fail('--interval 需要正数秒，例如 --interval 300')
    intervalMs = Math.round(seconds * 1000)
  }
  let platforms: Platform[] | undefined
  if (flags.platforms !== undefined) {
    if (typeof flags.platforms !== 'string') fail('--platforms 需要平台列表，例如 --platforms soda,netease,qq')
    const list = flags.platforms
      .split(',')
      .map((value) => value.trim())
      .filter((value) => value.length > 0)
    if (list.length === 0) fail('--platforms 解析后没有任何平台')
    platforms = [...new Set(list.map((value) => requirePlatform(value, '--platforms 的平台')))]
  }
  let searchLimit: number | undefined
  if (flags['search-limit'] !== undefined) {
    const value = typeof flags['search-limit'] === 'string' ? Number(flags['search-limit']) : Number.NaN
    if (!Number.isFinite(value) || value < 0) fail('--search-limit 需要非负数字')
    searchLimit = value
  }
  const json = flags.json === true
  const controller = new AbortController()
  const onSignal = (name: string) => () => {
    process.stderr.write(`收到 ${name}：本轮结束后优雅退出。\n`)
    controller.abort()
  }
  const onSigint = onSignal('SIGINT')
  const onSigterm = onSignal('SIGTERM')
  process.on('SIGINT', onSigint)
  process.on('SIGTERM', onSigterm)
  const log = (line: string) => process[json ? 'stderr' : 'stdout'].write(`${line}\n`)
  try {
    const rounds = await watch({
      ...(platforms ? { platforms } : {}),
      once: flags.once === true,
      dryRun: flags['dry-run'] === true,
      backfill: flags.backfill === true,
      intervalMs,
      signal: controller.signal,
      log,
      ...(searchLimit !== undefined ? { searchLimit } : {}),
    })
    if (json) {
      process.stdout.write(`${JSON.stringify({ ok: true, rounds }, null, 2)}\n`)
      return
    }
    for (const round of rounds) {
      process.stdout.write(`本轮完成：本地喜欢库 ${round.library.tracks} 首；写入 ${round.directions.reduce((sum, item) => sum + item.written, 0)} 首\n`)
      for (const item of round.platforms) {
        process.stdout.write(`  平台 ${item.label}：${item.paused ? '已暂停' : item.logged ? '监听中' : '未登录'}；${item.message}\n`)
      }
      for (const item of round.directions) {
        process.stdout.write(`  方向 ${platformLabel(item.from)} → ${platformLabel(item.to)}：${item.status}；${item.message}\n`)
      }
    }
  } finally {
    process.off('SIGINT', onSigint)
    process.off('SIGTERM', onSigterm)
  }
}

async function cmdServe(flags: Record<string, string | boolean>): Promise<void> {
  const { startServer } = await import('./server.ts')
  const port = typeof flags.port === 'string' ? Number(flags.port) : 8730
  const address = await startServer(port)
  process.stdout.write(`本地网页已启动：${address}\n`)
  process.stdout.write('按 Ctrl+C 结束。\n')
}

async function cmdSelftest(): Promise<void> {
  const child = spawn(process.execPath, [join(ROOT, 'tests/selftest.ts')], { stdio: 'inherit' })
  const code = await new Promise<number>((resolve) => child.on('exit', (value) => resolve(value ?? 1)))
  process.exit(code)
}

/** 只探测连通性，绝不携带任何凭证。 */
async function reachable(base: string): Promise<boolean> {
  try {
    await fetch(base, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(2500) })
    return true
  } catch {
    return false
  }
}

async function cmdDoctor(flags: Record<string, string | boolean>): Promise<void> {
  const bases: Array<{ platform: Platform; base: string; needsBridge: boolean; bridge: string }> = [
    { platform: 'soda', base: SODA_API, needsBridge: false, bridge: '直连官方接口（扫码可用 MUSICPILOT_SODA_PASSPORT_BRIDGE 走本地桥）' },
    { platform: 'netease', base: NETEASE_BASE, needsBridge: true, bridge: '需要本地 api-enhanced 桥（/login/qr/*、/user/account、/likelist、/user/playlist、/playlist/track/all、/song/detail、/cloudsearch、/like）' },
    { platform: 'qq', base: QQ_BASE, needsBridge: true, bridge: '需要本地 QQ 桥（/api/qq/login/*、/api/qq/playlist/tracks、/api/qq/search、/api/qq/playback/session、/api/qq/song/like*）' },
  ]
  const rows: Array<Record<string, unknown>> = []
  for (const item of bases) {
    const session = loadSession(item.platform)
    const local = isLoopbackBase(item.base)
    let trust = '不适用（直连）'
    if (item.needsBridge) {
      const mode = trustMode()
      try {
        assertBridgeTrusted(item.platform, item.base)
        trust =
          mode === 'off'
            ? '已关闭（模式 off）'
            : !local
              ? `不适用（非回环地址，未做进程归属校验，模式 ${mode}）`
              : !supportsBridgeOwnerCheck()
                ? `本机回环放行（当前平台无 /proc 校验，模式 ${mode}）`
                : mode === 'enforce'
                  ? '通过（模式 enforce）'
                  : '未拒绝（模式 warn，告警见 stderr）'
      } catch (error) {
        trust = `拒绝：${error instanceof Error ? error.message : String(error)}`
      }
    }
    rows.push({
      platform: item.platform,
      label: platformLabel(item.platform),
      base: item.base,
      local,
      needsBridge: item.needsBridge,
      bridge: item.bridge,
      bridgeReachable: item.needsBridge ? await reachable(item.base) : null,
      trust,
      logged: Boolean(session),
      accountId: session?.accountId ?? null,
      savedAt: session?.savedAt ?? null,
    })
  }
  const mode = fileMode(STATE)
  const signer = Boolean(process.env.QISHUI_SIGNER_URL)
  const liveness = (['soda', 'netease', 'qq'] as const).map((platform) => sessionLiveness(platform))
  const blockers: string[] = []
  for (const row of rows) {
    if (row.needsBridge === true && row.bridgeReachable === false) {
      blockers.push(`${String(row.label)} 的本地桥未启动：${String(row.base)}（${String(row.bridge)}）`)
    }
    if (row.logged !== true) blockers.push(`${String(row.label)} 未登录：npm run cli -- login ${String(row.platform)}`)
  }
  for (const item of liveness) {
    if (item.expired) blockers.push(`${item.label} 会话已过期需重登：${item.expiredReason ?? '上游判定失效'}（npm run cli -- login ${item.platform}）`)
  }
  if (!signer) blockers.push('汽水写请求缺少签名服务：未设置 QISHUI_SIGNER_URL，sync 写入会被拒绝（只读预览不受影响）')
  if (mode !== null && (mode & 0o077) !== 0) blockers.push(`状态目录权限过宽：${STATE}（${mode.toString(8)}）`)
  const payload = {
    ok: blockers.length === 0,
    state: { dir: STATE, mode: mode === null ? null : mode.toString(8) },
    sodaSearchBase: SODA_SEARCH_API,
    sodaSigner: signer ? '已配置' : '未配置',
    platforms: rows,
    sessions: liveness,
    blockers,
  }
  if (flags.json === true) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
    return
  }
  process.stdout.write('Music Pilot 0.2.3-cn.4 扫码前置条件自检\n')
  process.stdout.write(`状态目录：${STATE}（权限 ${mode === null ? '尚未创建' : mode.toString(8)}）\n`)
  process.stdout.write(`汽水搜索接口：${SODA_SEARCH_API}\n`)
  for (const row of rows) {
    const bridgeText = row.needsBridge === true ? `本地桥 ${row.bridgeReachable === true ? '可达' : '不可达'}；可信性 ${String(row.trust)}` : String(row.bridge)
    process.stdout.write(`${String(row.label)}：${String(row.base)}；${bridgeText}；${row.logged === true ? `已保存会话（账号 ${String(row.accountId ?? '未记录')}）` : '未登录'}\n`)
  }
  process.stdout.write(`汽水写请求签名服务：${signer ? '已配置' : '未配置（写入会被拒绝）'}\n`)
  for (const item of liveness) {
    const at = item.lastRefreshedAt ?? item.lastVerifiedAt
    const when = at === null ? '尚未保活' : `上次保活 ${new Date(at).toISOString()}`
    process.stdout.write(`${item.label} 会话：${item.logged ? item.note : '未登录'}；${when}\n`)
  }
  if (blockers.length === 0) {
    process.stdout.write('结论：前置条件齐备，可直接扫码登录与同步。\n')
    return
  }
  process.stdout.write('结论：仍有前置条件未满足：\n')
  for (const blocker of blockers) process.stdout.write(`  · ${blocker}\n`)
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  const command = argv[0]
  const { positional, flags, multi } = argsOf(argv.slice(1))
  switch (command) {
    case 'directions':
      for (const [from, to] of DIRECTIONS) process.stdout.write(`${from} → ${to}\n`)
      return
    case 'status':
      return cmdStatus(positional, flags)
    case 'login':
      return cmdLogin(positional, flags)
    case 'select':
      return cmdSelect(positional, flags)
    case 'preview':
      return cmdPreview(positional, flags, multi)
    case 'preview-all':
      return cmdPreviewAll(flags, multi)
    case 'sync':
      return cmdSync(positional, flags, multi)
    case 'serve':
      return cmdServe(flags)
    case 'watch':
      return cmdWatch(flags)
    case 'library':
      return cmdLibrary(flags)
    case 'doctor':
      return cmdDoctor(flags)
    case 'selftest':
      return cmdSelftest()
    case '--help':
      process.stdout.write(USAGE)
      return
    case 'help':
    case undefined:
      return usage()
    default:
      process.stderr.write(`未知命令：${command}\n`)
      return usage()
  }
}

main().catch((error: unknown) => {
  if (error instanceof AuthFailure) {
    process.stderr.write(`鉴权失效：${error.message}\n`)
    process.exit(4)
  }
  if (error instanceof Failure) {
    process.stderr.write(`${error.message}\n`)
    process.exit(1)
  }
  process.stderr.write(`未预期的错误：${error instanceof Error ? error.stack ?? error.message : String(error)}\n`)
  process.exit(1)
})

export { qrSvg, STATE }

// 离线回环自测：不碰任何真实账号，不写任何真实收藏。
// 所有行为都通过 CLI 子进程驱动（真实进程边界 = 真实「重启」），仿真器只监听 127.0.0.1。
// 覆盖：六向只读预览 6/6、汽水同名自建单拦截、首曲丢响应重启恢复、结果未知不重发、明确拒绝才重发、
//       401/分页中断零写、换号隔离、源取消/目标移除抑制、同一候选只写一次、存疑零写、
//       本地网页只读与同步触发、别名 pending/suppressed 门禁、丢响应后用户移出不重发、并发同步互斥、
//       QQ/汽水残缺包络零写入、汽水探测失败不回退、写入途中换号、
//       写请求已发出后的异常（200 {} / 写后查号 401）判结果未知、活进程锁不得被超时强删、
//       attempts === 0 首次写入与 attempts >= 1 重发契约、
//       LLM 多候选选曲与安全降级（无匹配 / 鉴权失败 / 超时 / 幻觉 ID 一律零写入）、
//       checking 过渡态（一次查无不抑制、独立回读或再次见到即恢复、连续两次可靠缺失才抑制）、
//       --only 精准同步、目标搜索限流退避重试与限流耗尽零写入、
//       watch --once 自动多向增量同步与不重复写、统一本地喜欢库 state/library.json 原子落盘与跨平台映射、
//       网易云 /login/refresh 会话刷新持久化、单平台 401 失效不阻塞其余平台监听、
//       保活刷新期间并发新登录（会话 CAS，放弃旧写入）、watch --dry-run 100% 只读（不刷新、不落盘 expired）、
//       换目标账号按（平台 + 账号）维度补齐、/like 401 明确拒写只记 rejected 且库里不留 pending 阻塞重登、
//       并发同步在文件锁内重读合并 state/library.json（不丢记录）、
//       写前 / 写后验号 401 保留平台归属（账本语义不变：rejected / unknown），Watch 精准标记该平台 expired、
//       汽水扫码设备身份持久化（严格格式校验 + 0600 原子落盘，跨二维码与跨重启复用）、状态目录隔离、
//       is_frontier 透传、error_code=7 冷却 5 秒后恢复轮询、
//       网易云「我喜欢」防缓存读（timestamp + x-apicache-force-fetch）、/likelist 滞后时用「喜欢的音乐」歌单交叉确认
//       （不误入 checking）、歌单读取异常一律 fail-closed 零写入、服务端压小页长时歌单分页读完并去重、
//       歌单声明条数多于实到条数（真机 559 vs 551）不得误判为读取不完整、
//       歌单缺归属字段 / 归属不符 / 空页却声明还有更多一律中止、并发读取的防缓存 timestamp 严格唯一。
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import fs, { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { createServer, request as httpRequest } from 'node:http'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { runInNewContext } from 'node:vm'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Emulator, type EmuTrack, type PlatformName, type Stats } from './emulators.ts'

/* eslint-disable @typescript-eslint/no-explicit-any */
type Json = any

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
// 进程内（in-process）场景会经 store.ts 落盘（例如汽水扫码的设备身份）：状态目录必须与仓库默认 state/
// 以及外部 MUSICPILOT_STATE 彻底隔离，绝不读写真实状态文件，也让只读副本（chmod a-w）能跑通全部场景。
// store.ts 在首次加载时读取该环境变量，所以必须在任何 store.ts / login.ts 被动态 import 之前设置；
// 所有子进程 spawn 都显式传各自的 MUSICPILOT_STATE，不受这里影响。
const EXTERNAL_STATE = process.env.MUSICPILOT_STATE ?? null
const REPO_STATE = join(ROOT, 'state')
const IN_PROCESS_STATE = mkdtempSync(join(tmpdir(), 'musicpilot-selftest-state-'))
process.env.MUSICPILOT_STATE = IN_PROCESS_STATE

/** 记录某个状态目录下 soda-device.json 的现状（未设置 / 缺失 / 权限 + 时间戳 + 内容），用于隔离回归。 */
function sodaDeviceSnapshot(dir: string | null): string {
  if (!dir) return 'absent'
  const file = join(dir, 'soda-device.json')
  try {
    const stat = statSync(file)
    return JSON.stringify({ mode: stat.mode & 0o777, mtimeMs: stat.mtimeMs, size: stat.size, text: readFileSync(file, 'utf8') })
  } catch {
    return 'missing'
  }
}
const STATE_BASELINE = { external: sodaDeviceSnapshot(EXTERNAL_STATE), repo: sodaDeviceSnapshot(REPO_STATE) }
const PLATFORM_LIST: PlatformName[] = ['soda', 'netease', 'qq']

// ───────────────────────── 测试曲目（跨平台同一录音） ─────────────────────────
const SONGS = {
  A: { title: '晨光', artist: '林一', ms: 210_000, album: '晨光专辑' },
  B: { title: '夜航', artist: '林一', ms: 195_000, album: '夜航专辑' },
  C: { title: '潮汐', artist: '苏二', ms: 240_000, album: '潮汐专辑' },
  D: { title: '归途', artist: '苏二', ms: 180_000, album: '归途专辑' },
  P1: { title: '试音', artist: '汽水自建', ms: 200_000, album: '自建专辑' },
  P2: { title: '回声', artist: '汽水自建', ms: 205_000, album: '自建专辑' },
  E: { title: '歧义', artist: '周三', ms: 220_000, album: '歧义专辑' },
  F: { title: '残缺', artist: '', ms: 0, album: '' },
} as const
type SongKey = keyof typeof SONGS
const SONG_ORDER: SongKey[] = ['A', 'B', 'C', 'D', 'P1', 'P2', 'E', 'F']

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}
function idFor(platform: PlatformName, key: SongKey, variant = 0): string {
  const n = pad2(SONG_ORDER.indexOf(key) + 1)
  if (platform === 'soda') return `11${n}${variant}`
  if (platform === 'netease') return `22${n}${variant}`
  return `mid${key}${variant}`
}
function emuTrack(platform: PlatformName, key: SongKey, variant = 0): EmuTrack {
  const song = SONGS[key]
  const track: EmuTrack = { id: idFor(platform, key, variant), title: song.title, artist: song.artist, ms: song.ms, album: song.album }
  if (platform === 'qq') {
    track.qqId = `9${pad2(SONG_ORDER.indexOf(key) + 1)}${variant}`
    track.songType = 0
  }
  return track
}

function setFavs(emu: Emulator, platform: PlatformName, keys: SongKey[], variant = 0): void {
  emu.state[platform].favorites = keys.map((key) => emuTrack(platform, key, variant))
}
function setCatalog(emu: Emulator, platform: PlatformName, keys: SongKey[], variant = 0): void {
  emu.state[platform].catalog = keys.map((key) => emuTrack(platform, key, variant))
}
function addSodaPlaylist(
  emu: Emulator,
  playlist: { id: string; title: string; isFavorite?: boolean; tracks: SongKey[]; ownerId?: string },
): void {
  emu.state.soda.playlists.push({
    id: playlist.id,
    title: playlist.title,
    ownerId: playlist.ownerId ?? emu.state.soda.accountId,
    ...(playlist.isFavorite === undefined ? {} : { isFavorite: playlist.isFavorite }),
    tracks: playlist.tracks.map((key) => emuTrack('soda', key)),
  })
}
function seedAccounts(emu: Emulator, ids: Partial<Record<PlatformName, string>> = {}): void {
  emu.state.soda.accountId = ids.soda ?? '1001'
  emu.state.soda.nickname = '汽水测试号'
  emu.state.netease.accountId = ids.netease ?? '2001'
  emu.state.netease.nickname = '网易测试号'
  emu.state.qq.accountId = ids.qq ?? '3001'
  emu.state.qq.nickname = 'QQ测试号'
  emu.state.qq.bridgeLoggedIn = true
}

// ───────────────────────── 本地状态文件（父进程只读写文件，不加载被测模块） ─────────────────────────
function writeSession(dir: string, platform: PlatformName, accountId: string): void {
  const file = join(dir, 'sessions', `${platform}.json`)
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const session = {
    platform,
    cookie: `selftest-${platform}-music-cookie; __csrf=selftest`,
    ...(platform === 'qq' ? { bridgeCookie: 'selftest-qq-bridge-cookie' } : {}),
    accountId,
    nickname: `selftest-${platform}`,
    savedAt: Date.now(),
    source: 'qr',
  }
  writeFileSync(file, JSON.stringify(session), { mode: 0o600 })
}
function writeSessions(dir: string, ids: Partial<Record<PlatformName, string>> = {}): void {
  writeSession(dir, 'soda', ids.soda ?? '1001')
  writeSession(dir, 'netease', ids.netease ?? '2001')
  writeSession(dir, 'qq', ids.qq ?? '3001')
}
function readLedgers(dir: string): Array<{ scope: string; ledger: Json }> {
  const folder = join(dir, 'ledgers')
  if (!existsSync(folder)) return []
  return readdirSync(folder)
    .filter((name) => name.endsWith('.json'))
    .map((name) => ({ scope: name.replace(/\.json$/, ''), ledger: JSON.parse(readFileSync(join(folder, name), 'utf8')) as Json }))
}
function allEntries(dir: string): Array<{ scope: string; sourceId: string; entry: Json }> {
  return readLedgers(dir).flatMap(({ scope, ledger }) =>
    Object.entries((ledger.entries ?? {}) as Record<string, Json>).map(([sourceId, entry]) => ({ scope, sourceId, entry })),
  )
}
function readSelection(dir: string): Json | null {
  const file = join(dir, 'selections', 'soda.json')
  if (!existsSync(file)) return null
  return JSON.parse(readFileSync(file, 'utf8')) as Json
}
function hashFile(file: string): string {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

/** 直接改写账本文件里的某一条记录（模拟崩溃后的磁盘状态）。 */
function patchEntry(dir: string, sourceId: string, patch: (entry: Json) => Json): boolean {
  const folder = join(dir, 'ledgers')
  if (!existsSync(folder)) return false
  for (const name of readdirSync(folder).filter((item) => item.endsWith('.json'))) {
    const file = join(folder, name)
    const ledger = JSON.parse(readFileSync(file, 'utf8')) as Json
    const entries = (ledger.entries ?? {}) as Record<string, Json>
    if (!entries[sourceId]) continue
    entries[sourceId] = patch(entries[sourceId])
    writeFileSync(file, `${JSON.stringify(ledger, null, 2)}\n`, { mode: 0o600 })
    return true
  }
  return false
}

/** 用一个独立进程去抢文件锁（真实跨进程边界），返回它的输出（ACQUIRED / REFUSED）。 */
async function probeLock(dir: string, scope: string, timeoutMs: number): Promise<{ code: number; out: string }> {
  const probe = join(dir, 'lock-probe.mjs')
  writeFileSync(
    probe,
    [
      `process.env.MUSICPILOT_STATE = ${JSON.stringify(dir)}`,
      `const { acquireLock } = await import(${JSON.stringify(join(ROOT, 'src/core/store.ts'))})`,
      `try { const handle = await acquireLock(${JSON.stringify(scope)}, { timeoutMs: ${timeoutMs} }); handle.release(); console.log('ACQUIRED') }`,
      `catch (error) { console.log('REFUSED') }`,
      '',
    ].join('\n'),
  )
  const child = spawn(process.execPath, [probe], { cwd: ROOT, env: { ...process.env, MUSICPILOT_STATE: dir }, stdio: ['ignore', 'pipe', 'pipe'] })
  let out = ''
  child.stdout.on('data', (chunk) => {
    out += String(chunk)
  })
  child.stderr.on('data', (chunk) => {
    out += String(chunk)
  })
  const code = await new Promise<number>((resolve) => child.on('exit', (value) => resolve(value ?? 1)))
  return { code, out: out.trim() }
}

// ───────────────────────── 子进程与 HTTP 工具 ─────────────────────────
type Run = { code: number; stdout: string; stderr: string; json: Json }

function cliEnv(dir: string, base: string, extraEnv: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    MUSICPILOT_STATE: dir,
    MUSICPILOT_SODA_BASE: base,
    MUSICPILOT_SODA_SEARCH_BASE: base,
    MUSICPILOT_NETEASE_BASE: base,
    MUSICPILOT_QQ_BASE: base,
    QISHUI_SIGNER_URL: `${base}/sign`,
    MUSICPILOT_SODA_REQUIRE_SIGNER: '1',
    MUSICPILOT_SODA_DURATION_UNIT: 'ms',
    MUSICPILOT_TRUST_BRIDGE: 'off',
    // 离线自测默认关闭两次搜索之间的间隔（真实默认 700ms），避免自测被节流拖慢。
    MUSICPILOT_SEARCH_DELAY_MS: '0',
    ...extraEnv,
  }
  // 自测必须与宿主机环境隔离：未显式传入时，绝不继承任何 LLM 选曲配置。
  for (const name of [
    'MUSICPILOT_LLM_BASE_URL',
    'MUSICPILOT_LLM_API_KEY',
    'MUSICPILOT_LLM_MODEL',
    'MUSICPILOT_LLM_TIMEOUT_MS',
    'MUSICPILOT_LLM_MAX_RETRIES',
  ]) {
    if (!(name in extraEnv)) delete env[name]
  }
  return env
}

async function runCli(dir: string, base: string, args: string[], extraEnv: Record<string, string> = {}): Promise<Run> {
  const child = spawn(process.execPath, [join(ROOT, 'src/cli.ts'), ...args], { cwd: ROOT, env: cliEnv(dir, base, extraEnv), stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (chunk) => {
    stdout += String(chunk)
  })
  child.stderr.on('data', (chunk) => {
    stderr += String(chunk)
  })
  const timer = setTimeout(() => child.kill('SIGKILL'), 90_000)
  const code = await new Promise<number>((resolve) => child.on('exit', (value) => resolve(value ?? 1)))
  clearTimeout(timer)
  let json: Json = null
  try {
    json = JSON.parse(stdout)
  } catch {
    json = null
  }
  return { code, stdout, stderr, json }
}

function httpJson(
  port: number,
  options: { method?: string; path: string; headers?: Record<string, string>; body?: unknown },
): Promise<{ status: number; text: string; json: Json }> {
  return new Promise((resolve, reject) => {
    const payload = options.body === undefined ? undefined : JSON.stringify(options.body)
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        method: options.method ?? 'GET',
        path: options.path,
        headers: {
          'Content-Type': 'application/json',
          ...(payload ? { 'Content-Length': String(Buffer.byteLength(payload)) } : {}),
          ...(options.headers ?? {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk) => chunks.push(chunk as Buffer))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          let json: Json = null
          try {
            json = JSON.parse(text)
          } catch {
            json = null
          }
          resolve({ status: res.statusCode ?? 0, text, json })
        })
      },
    )
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

// ───────────────────────── 场景框架 ─────────────────────────
type Ctx = {
  dir: string
  emu: Emulator
  base: string
  cli: (args: string[], env?: Record<string, string>) => Promise<Run>
  check: (cond: unknown, message: string) => void
  eq: (actual: unknown, expected: unknown, message: string) => void
  note: (message: string) => void
  resetStats: () => void
  /** 当前这一轮（自上次 resetStats 起）的仿真器计数。 */
  now: () => Stats
  /** 累计计数（含此前各轮），用于场景级不变量。 */
  stats: () => { writes: number; writeAttempts: number; writeIds: string[]; unlikes: number; deletes: number; paths: string[] }
  /** 清空仿真器与本地账本/选单，回到干净世界（已累计的计数保留）。 */
  fresh: () => void
  ledgers: () => Array<{ scope: string; ledger: Json }>
  entries: () => Array<{ scope: string; sourceId: string; entry: Json }>
  entry: (sourceId: string) => Json | undefined
  selection: () => Json | null
  sessions: (ids?: Partial<Record<PlatformName, string>>) => void
  session: (platform: PlatformName, accountId: string) => void
}

type Scenario = { name: string; title: string; run: (ctx: Ctx) => Promise<void> }

function assertNoDestructive(ctx: Ctx, where: string): void {
  const stats = ctx.stats()
  ctx.check(stats.deletes === 0, `${where}：不得发出任何 DELETE 请求（实际 ${stats.deletes}）`)
  ctx.check(stats.unlikes === 0, `${where}：不得发出任何取消收藏请求（实际 ${stats.unlikes}）`)
}

function hasPath(paths: string[], needle: string): boolean {
  return paths.some((path) => path.includes(needle))
}

// ───────────────────────── 场景 1：六向只读差异预览 6/6 ─────────────────────────
const sixDirections: Scenario = {
  name: 'six-directions',
  title: '三平台六向只读差异预览 6/6',
  async run(ctx) {
    const { emu } = ctx
    seedAccounts(emu)
    ctx.sessions()
    setFavs(emu, 'soda', ['A', 'B'])
    setFavs(emu, 'netease', ['C'])
    setFavs(emu, 'qq', ['D'])
    for (const platform of PLATFORM_LIST) setCatalog(emu, platform, ['A', 'B', 'C', 'D'])

    const run = await ctx.cli(['preview-all', '--json'])
    ctx.eq(run.code, 0, `preview-all 退出码应为 0（stderr：${run.stderr.trim()}）`)
    const plans = run.json as Json[]
    ctx.check(Array.isArray(plans) && plans.length === 6, `必须返回 6 个方向，实际 ${Array.isArray(plans) ? plans.length : '非数组'}`)
    if (Array.isArray(plans)) {
      const pairs = plans.map((plan) => `${plan.from}->${plan.to}`).sort().join(',')
      ctx.eq(
        pairs,
        'netease->qq,netease->soda,qq->netease,qq->soda,soda->netease,soda->qq',
        '六个方向必须正好是汽水↔网易云、汽水↔QQ、网易云↔QQ 的两两双向',
      )
      for (const plan of plans) {
        const label = `${plan.from}->${plan.to}`
        ctx.check(plan.readOnly === true, `${label} 必须标记 readOnly`)
        ctx.check(Array.isArray(plan.items) && plan.items.length > 0, `${label} 必须有源曲目`)
        ctx.check((plan.counts?.ready ?? 0) >= 1, `${label} 应至少找到 1 首可新增（实际 ${plan.counts?.ready}）`)
        ctx.check(plan.suppressions !== undefined, `${label} 必须给出 suppressions 字段`)
      }
    }
    ctx.eq(ctx.stats().writes, 0, '预览不得生效任何写入')
    ctx.eq(ctx.stats().writeAttempts, 0, '预览不得发出任何写入请求')
    ctx.eq(ctx.ledgers().length, 0, '预览不得创建或改写本地账本')
    assertNoDestructive(ctx, '六向预览')
    ctx.note(`六向预览完成：写入 0 次，账本 0 个`)
  },
}

// ───────────────────────── 场景 2：汽水同名自建歌单拦截 ─────────────────────────
const sodaInterception: Scenario = {
  name: 'soda-selfmade-interception',
  title: '汽水同名自建「我喜欢」歌单拦截（零写入）',
  async run(ctx) {
    const { emu } = ctx
    seedAccounts(emu)
    ctx.sessions()
    emu.state.soda.systemCollectionAvailable = false
    setFavs(emu, 'soda', ['A'])
    addSodaPlaylist(emu, { id: '9001', title: '我喜欢', isFavorite: true, tracks: ['P1', 'P2'] })
    setFavs(emu, 'netease', [])
    setCatalog(emu, 'netease', ['P1', 'P2'])
    setFavs(emu, 'qq', [])

    // 1) 未确认时预览必须拒绝，且零写入。
    const preview = await ctx.cli(['preview', 'soda', 'netease', '--json'])
    ctx.eq(preview.code, 1, `未确认来源时 preview 必须失败（stderr：${preview.stderr.trim()}）`)
    ctx.check(preview.stderr.includes('未确认汽水「我喜欢」来源'), '必须显式提示用户确认来源')
    ctx.eq(ctx.stats().writes, 0, '拒绝时不得有任何写入生效')
    ctx.eq(ctx.stats().writeAttempts, 0, '拒绝时不得发出任何写入请求')
    ctx.eq(ctx.ledgers().length, 0, '拒绝时不得创建账本')
    ctx.eq(ctx.selection(), null, '拒绝时不得落盘任何选单记录')

    // 2) 同步同样必须拒绝。
    const syncRun = await ctx.cli(['sync', 'soda', 'netease', '--yes', '--json'])
    ctx.eq(syncRun.code, 1, `未确认来源时 sync 必须失败（stderr：${syncRun.stderr.trim()}）`)
    ctx.eq(ctx.stats().writes, 0, '未确认来源时同步不得写入')

    // 3) 候选列表必须把同名自建歌单标为疑似，且绝不自动选中。
    const list = await ctx.cli(['select', 'soda', '--list', '--json'])
    ctx.eq(list.code, 0, `select --list 应成功（stderr：${list.stderr.trim()}）`)
    const candidates = list.json as Json[]
    const suspect = Array.isArray(candidates) ? candidates.find((item) => item.id === '9001') : undefined
    ctx.check(suspect !== undefined, '本人歌单列表必须包含 9001')
    ctx.check(suspect?.suspect === true, '同名 + is_favorite 的歌单必须标为疑似自建')
    ctx.check(
      Array.isArray(suspect?.reasons) && suspect.reasons.some((reason: string) => reason.includes('我喜欢')) && suspect.reasons.some((reason: string) => reason.includes('is_favorite')),
      `疑似原因必须同时点出名称与 is_favorite（实际 ${JSON.stringify(suspect?.reasons)}）`,
    )
    ctx.eq(ctx.selection(), null, '列目录不得自动选中任何歌单')

    // 4) 系统判据不可用时，--confirm-system 必须拒绝。
    const confirmSystem = await ctx.cli(['select', 'soda', '--confirm-system'])
    ctx.eq(confirmSystem.code, 1, '系统判据不可用时 --confirm-system 必须拒绝')
    ctx.eq(ctx.selection(), null, '拒绝后不得落盘选单')

    // 5) 疑似歌单必须带 --i-verified 才能人工确认。
    const confirmPlain = await ctx.cli(['select', 'soda', '--playlist', '9001', '--confirm'])
    ctx.eq(confirmPlain.code, 1, '疑似自建歌单未加 --i-verified 时必须拒绝确认')
    ctx.eq(ctx.selection(), null, '未核对时不得落盘选单')

    const confirmVerified = await ctx.cli(['select', 'soda', '--playlist', '9001', '--confirm', '--i-verified'])
    ctx.eq(confirmVerified.code, 0, `人工核对后应允许确认（stderr：${confirmVerified.stderr.trim()}）`)
    const selection = ctx.selection()
    ctx.check(selection?.kind === 'playlist' && selection?.playlistId === '9001', `选单记录应为 playlist:9001（实际 ${JSON.stringify(selection)}）`)

    // 6) 确认后预览恢复，且依然只读。
    ctx.resetStats()
    const previewOk = await ctx.cli(['preview', 'soda', 'netease', '--json'])
    ctx.eq(previewOk.code, 0, `确认后 preview 应成功（stderr：${previewOk.stderr.trim()}）`)
    ctx.eq(previewOk.json?.items?.length, 2, '源应来自人工确认歌单的 2 首')
    ctx.eq(previewOk.json?.counts?.ready, 2, '两首都应在目标找到唯一候选')
    ctx.eq(ctx.stats().writes, 0, '确认后的预览仍然只读')

    // 7) 歌单身份变化（改名）必须重新确认。
    emu.state.soda.playlists[0]!.title = '我的喜欢改名版'
    ctx.resetStats()
    const afterRename = await ctx.cli(['preview', 'soda', 'netease', '--json'])
    ctx.eq(afterRename.code, 1, '已确认歌单改名后必须拒绝继续')
    ctx.check(afterRename.stderr.includes('身份发生变化'), `必须提示身份变化（stderr：${afterRename.stderr.trim()}）`)
    ctx.eq(ctx.stats().writes, 0, '身份变化时零写入')
    assertNoDestructive(ctx, '汽水拦截')
    ctx.note('未确认零写入；疑似歌单需 --i-verified；改名后拒绝继续')
  },
}

// ───────────────────────── 场景 3：首曲丢响应 + 重启恢复（I1/I2） ─────────────────────────
const lostResponseRecovery: Scenario = {
  name: 'lost-response-recovery',
  title: '首曲写入丢响应 → pending → 重启先回读再决定（I1/I2）',
  async run(ctx) {
    const { emu } = ctx
    seedAccounts(emu)
    ctx.sessions()
    setFavs(emu, 'soda', ['A', 'B'])
    setFavs(emu, 'netease', [])
    setCatalog(emu, 'netease', ['A', 'B'])
    setFavs(emu, 'qq', [])

    const sodaA = idFor('soda', 'A')
    const sodaB = idFor('soda', 'B')
    const neteaseA = idFor('netease', 'A')
    const neteaseB = idFor('netease', 'B')

    // 第一次：写入已生效但响应丢失。
    emu.faults.dropResponseAfterApply = 1
    const first = await ctx.cli(['sync', 'soda', 'netease', '--yes', '--json'])
    ctx.eq(first.code, 3, `写入结果不明时应中止并返回 3（stderr：${first.stderr.trim()}）`)
    ctx.check(first.json?.aborted === true, '报告必须标记 aborted')
    ctx.check(String(first.json?.abortReason ?? '').includes('不明'), `中止原因必须说明结果不明（实际 ${String(first.json?.abortReason)}）`)
    ctx.eq(ctx.stats().writes, 1, '仿真器侧写入确实已生效 1 次')
    ctx.eq(ctx.stats().writeIds.join(','), neteaseA, '生效的必须是第一首')
    ctx.check(emu.state.netease.favorites.some((track) => track.id === neteaseA), '目标平台此时已收藏第一首')
    const pendingEntry = ctx.entry(sodaA)
    ctx.check(pendingEntry?.state === 'pending', `第一首账本必须为 pending（实际 ${JSON.stringify(pendingEntry)}）`)
    ctx.eq(pendingEntry?.attempts, 1, 'pending 记录必须已登记 1 次尝试')
    ctx.check(ctx.entry(sodaB) === undefined, '中止后第二首不得留下任何账本记录')

    // 第二次：全新进程（真实重启），故障已恢复。
    ctx.resetStats()
    emu.faults.dropResponseAfterApply = 0
    const second = await ctx.cli(['sync', 'soda', 'netease', '--yes', '--json'])
    ctx.eq(second.code, 0, `重启后应完成（stderr：${second.stderr.trim()}）`)
    ctx.check(Array.isArray(second.json?.confirmedByReadback) && second.json.confirmedByReadback.includes(sodaA), '第一首必须靠回读确认，而不是重发')
    ctx.check(Array.isArray(second.json?.written) && second.json.written.includes(sodaB), '第二首应正常新增')
    ctx.eq(ctx.now().writes, 1, '重启后只应新增第二首')
    ctx.eq(ctx.now().writeIds.join(','), neteaseB, '重启后不得重发第一首')
    ctx.check(hasPath(ctx.now().paths, 'GET /likelist'), '重启后必须先回读目标平台')
    ctx.check(ctx.entry(sodaA)?.state === 'confirmed', '回读后第一首必须转为 confirmed')
    ctx.check(ctx.entry(sodaB)?.state === 'confirmed', '第二首必须为 confirmed')

    // 第三次：幂等，零写入。
    ctx.resetStats()
    const third = await ctx.cli(['sync', 'soda', 'netease', '--yes', '--json'])
    ctx.eq(third.code, 0, `第三次同步应成功（stderr：${third.stderr.trim()}）`)
    ctx.eq(ctx.now().writes, 0, '已确认的曲目不得重复写入（I1）')
    ctx.eq(ctx.now().writeAttempts, 0, '已确认的曲目不得再发写入请求')
    ctx.eq(third.json?.plan?.counts?.done, 2, '两首都应显示为已同步')
    assertNoDestructive(ctx, '丢响应恢复')
    ctx.note(`写入序列：${[neteaseA, neteaseB].join(' → ')}；重启后零重发`)
  },
}

// ───────────────────────── 场景 3b：结果未知（丢响应/超时）→ 回读查无也不重发（I1/I2/I3） ─────────────────────────
const unknownOutcomeNoResend: Scenario = {
  name: 'unknown-outcome-no-resend',
  title: '写入结果未知（响应丢失/超时）→ 回读查无也不盲目重发，保持 pending 待人工核对',
  async run(ctx) {
    const { emu } = ctx
    seedAccounts(emu)
    ctx.sessions()
    setFavs(emu, 'soda', ['A'])
    setFavs(emu, 'netease', [])
    setCatalog(emu, 'netease', ['A'])
    setFavs(emu, 'qq', [])
    const sodaA = idFor('soda', 'A')
    const neteaseA = idFor('netease', 'A')

    // 第一次：请求在生效前就断开。客户端无法区分「没送达」与「已送达但响应丢了」→ 一律按结果未知处理。
    emu.faults.dropRequestBeforeApply = 1
    const first = await ctx.cli(['sync', 'soda', 'netease', '--yes', '--json'])
    ctx.eq(first.code, 3, `结果未知时应中止并返回 3（stderr：${first.stderr.trim()}）`)
    ctx.check(first.json?.aborted === true, '报告必须标记 aborted')
    ctx.eq(ctx.stats().writes, 0, '写入未送达，目标不应有变化')
    ctx.eq(ctx.stats().writeAttempts, 1, '确实发出过 1 次写入请求')
    ctx.eq(ctx.entry(sodaA)?.state, 'pending', '账本必须保持 pending')
    ctx.eq(ctx.entry(sodaA)?.attempts, 1, '必须登记 1 次尝试')
    ctx.eq(ctx.entry(sodaA)?.lastOutcome, 'unknown', '结局必须记为「结果未知」')
    ctx.check(!emu.state.netease.favorites.some((track) => track.id === neteaseA), '目标确实未收藏')

    // 第二次：全新进程（真实重启）。回读查无也不能重发——那会把用户手动移出的曲目重新写回去。
    ctx.resetStats()
    const second = await ctx.cli(['sync', 'soda', 'netease', '--yes', '--json'])
    ctx.eq(second.code, 0, `结果未知时不得中止，也不得写入（stderr：${second.stderr.trim()}）`)
    ctx.eq(ctx.now().writes, 0, '结果未知时回读查无也不得重发（I1/I3）')
    ctx.eq(ctx.now().writeAttempts, 0, '结果未知时不得再发出写入请求')
    ctx.check(hasPath(ctx.now().paths, 'GET /likelist'), '必须先回读目标平台')
    ctx.check(!hasPath(ctx.now().paths, 'POST /like'), `不得发出写入请求（paths：${ctx.now().paths.join(' | ')}）`)
    ctx.eq(ctx.entry(sodaA)?.state, 'pending', '必须保持 pending 等待人工核对')
    ctx.eq(ctx.entry(sodaA)?.attempts, 1, '不得再登记尝试')
    const skipped = (second.json?.skipped ?? []) as Json[]
    ctx.check(
      skipped.some((item) => item.sourceId === sodaA && String(item.reason).includes('结果未知')),
      `必须说明为何不重发（实际 ${JSON.stringify(skipped)}）`,
    )

    // 第三次：后续任何一轮都不得补写。
    ctx.resetStats()
    const third = await ctx.cli(['sync', 'soda', 'netease', '--yes', '--json'])
    ctx.eq(third.code, 0, `第三次同步应成功且零写入（stderr：${third.stderr.trim()}）`)
    ctx.eq(ctx.now().writes, 0, '结果未知不得在后续任何一轮被补写')
    ctx.eq(ctx.now().writeAttempts, 0, '结果未知不得在后续任何一轮发出写入请求')
    ctx.eq(ctx.entry(sodaA)?.state, 'pending', '账本必须始终保持 pending')
    assertNoDestructive(ctx, '结果未知不重发')
    ctx.note('结果未知 → 回读查无也不重发：写入 0 次，账本保持 pending 待人工核对')
  },
}

// ───────────────────────── 场景 3c：平台明确拒绝（确定未落库）→ 回读确认未收藏 → 同凭据重发一次 ─────────────────────────
const definiteRejectionResend: Scenario = {
  name: 'definite-rejection-resend',
  title: '平台明确拒绝（确定未落库）→ 回读确认未收藏 → 用同一凭据重发一次',
  async run(ctx) {
    const { emu } = ctx
    seedAccounts(emu)
    ctx.sessions()
    setFavs(emu, 'soda', ['A'])
    setFavs(emu, 'netease', [])
    setCatalog(emu, 'netease', ['A'])
    setFavs(emu, 'qq', [])
    const sodaA = idFor('soda', 'A')
    const neteaseA = idFor('netease', 'A')

    emu.faults.writeEnvelopeError = true
    const first = await ctx.cli(['sync', 'soda', 'netease', '--yes', '--json'])
    ctx.eq(first.code, 3, `明确拒绝时应中止并返回 3（stderr：${first.stderr.trim()}）`)
    ctx.check(String(first.json?.abortReason ?? '').includes('拒绝'), `中止原因必须说明被拒绝（实际 ${String(first.json?.abortReason)}）`)
    ctx.eq(ctx.stats().writes, 0, '明确拒绝时不得有写入生效')
    ctx.eq(ctx.entry(sodaA)?.state, 'pending', '账本必须保持 pending')
    ctx.eq(ctx.entry(sodaA)?.lastOutcome, 'rejected', '结局必须记为「明确被拒（确定未落库）」')
    ctx.check(!emu.state.netease.favorites.some((track) => track.id === neteaseA), '目标确实未收藏')

    ctx.resetStats()
    emu.faults.writeEnvelopeError = false
    const second = await ctx.cli(['sync', 'soda', 'netease', '--yes', '--json'])
    ctx.eq(second.code, 0, `重发应成功（stderr：${second.stderr.trim()}）`)
    ctx.eq(ctx.now().writes, 1, '重发应生效 1 次')
    ctx.eq(ctx.now().writeIds.join(','), neteaseA, '重发必须使用同一目标凭据')
    ctx.eq(ctx.entry(sodaA)?.attempts, 2, '尝试次数应为 2（首次 + 一次重发）')
    ctx.check(ctx.entry(sodaA)?.state === 'confirmed', '重发成功后必须 confirmed')
    const likeIndex = ctx.now().paths.findIndex((path) => path.includes('POST /like'))
    const readIndex = ctx.now().paths.findIndex((path) => path.includes('GET /likelist'))
    ctx.check(readIndex >= 0 && likeIndex > readIndex, `必须先回读再重发（paths：${ctx.now().paths.join(' | ')}）`)

    ctx.resetStats()
    const third = await ctx.cli(['sync', 'soda', 'netease', '--yes', '--json'])
    ctx.eq(third.code, 0, `第三次同步应成功（stderr：${third.stderr.trim()}）`)
    ctx.eq(ctx.now().writes, 0, '已确认的曲目不得重复写入（I1）')
    assertNoDestructive(ctx, '明确拒绝重发')
    ctx.note('只有「明确被拒（确定未落库）」才允许用同一凭据重发一次')
  },
}

// ───────────────────────── 场景 4：401 / 分页中断 / 残缺快照零写入（I4） ─────────────────────────
const zeroWriteOnDefect: Scenario = {
  name: 'zero-write-on-defect',
  title: '401、分页中断、残缺快照一律零写入（I4）',
  async run(ctx) {
    const { emu } = ctx
    seedAccounts(emu)
    ctx.sessions()
    setFavs(emu, 'soda', ['A', 'B', 'C'])
    emu.state.soda.pageSize = 2
    setFavs(emu, 'netease', [])
    setCatalog(emu, 'netease', ['A', 'B', 'C'])
    setFavs(emu, 'qq', [])

    const expectZeroWrite = async (label: string, args: string[], expectCode: number, needle: string, env?: Record<string, string>) => {
      ctx.resetStats()
      const run = await ctx.cli(args, env)
      ctx.eq(run.code, expectCode, `${label}：退出码应为 ${expectCode}（stderr：${run.stderr.trim()}）`)
      ctx.check(run.stderr.includes(needle) || String(run.json?.abortReason ?? '').includes(needle), `${label}：必须给出原因「${needle}」（stderr：${run.stderr.trim()}）`)
      ctx.eq(ctx.now().writes, 0, `${label}：不得有任何写入生效`)
      ctx.eq(ctx.now().writeAttempts, 0, `${label}：不得发出任何写入请求`)
      ctx.eq(ctx.ledgers().length, 0, `${label}：不得创建账本`)
    }

    // a) 全站 401：鉴权失效立即中止，绝不当成空列表。
    emu.faults.unauthorized = true
    await expectZeroWrite('全站 401', ['sync', 'soda', 'netease', '--yes', '--json'], 4, '授权')
    emu.faults.unauthorized = false

    // b) 只有目标「我喜欢」接口 401：同样必须中止。
    emu.faults.unauthorizedPaths = ['/likelist']
    await expectZeroWrite('目标 401', ['sync', 'soda', 'netease', '--yes', '--json'], 4, '授权')
    emu.faults.unauthorizedPaths = []

    // c) 汽水分页中断：声明还有更多但没有游标。
    emu.faults.sodaTruncateCursor = true
    await expectZeroWrite('分页缺游标', ['sync', 'soda', 'netease', '--yes', '--json'], 1, '游标')
    emu.faults.sodaTruncateCursor = false

    // d) 游标异常：永远返回同一个游标。
    emu.faults.sodaRepeatCursor = true
    await expectZeroWrite('游标重复', ['sync', 'soda', 'netease', '--yes', '--json'], 1, '游标')
    emu.faults.sodaRepeatCursor = false

    // e) 缺少 has_more 且条数与声明总数不符：残缺快照不得当完整。
    emu.faults.sodaMissingHasMore = true
    await expectZeroWrite('缺少 has_more', ['sync', 'soda', 'netease', '--yes', '--json'], 1, '不符')
    emu.faults.sodaMissingHasMore = false

    // f) 网易云声明数据不完整。
    emu.faults.neteasePartial = true
    await expectZeroWrite('网易云 partial', ['sync', 'soda', 'netease', '--yes', '--json'], 1, '不完整')
    emu.faults.neteasePartial = false

    // g) 未配置汽水签名服务：写请求必须在发出前被拒绝（写入目标是汽水）。
    ctx.fresh()
    seedAccounts(emu)
    ctx.sessions()
    setFavs(emu, 'netease', ['A', 'B', 'C'])
    setFavs(emu, 'soda', [])
    setCatalog(emu, 'soda', ['A', 'B', 'C'])
    setFavs(emu, 'qq', [])
    ctx.resetStats()
    const noSigner = await ctx.cli(['sync', 'netease', 'soda', '--yes', '--json'], { QISHUI_SIGNER_URL: '' })
    ctx.eq(noSigner.code, 3, `缺少签名服务时应中止并返回 3（stderr：${noSigner.stderr.trim()}）`)
    ctx.check(String(noSigner.json?.abortReason ?? '').includes('签名'), `中止原因必须说明签名服务缺失（实际 ${String(noSigner.json?.abortReason)}）`)
    ctx.eq(ctx.now().writes, 0, '缺少签名服务时不得有任何写入生效')
    ctx.eq(ctx.now().writeAttempts, 0, '缺少签名服务时不得把写请求发到平台')
    ctx.check(!hasPath(ctx.now().paths, 'POST /luna/pc/me/collection/media'), '缺少签名服务时不得出现汽水写请求')
    const noSignerEntries = ctx.entries()
    ctx.check(
      noSignerEntries.length >= 1 && noSignerEntries.every((item) => item.entry?.state === 'pending'),
      `缺少签名服务时账本只能留下 pending（实际 ${JSON.stringify(noSignerEntries.map((item) => item.entry?.state))}）`,
    )

    // h) 写请求本身返回 401：立即中止，随后必须先回读再决定。
    ctx.fresh()
    seedAccounts(emu)
    ctx.sessions()
    setFavs(emu, 'soda', ['A', 'B', 'C'])
    emu.state.soda.pageSize = 100
    setFavs(emu, 'netease', [])
    setCatalog(emu, 'netease', ['A', 'B', 'C'])
    setFavs(emu, 'qq', [])
    ctx.resetStats()
    emu.faults.writeUnauthorizedAfter = 0
    const writeAuth = await ctx.cli(['sync', 'soda', 'netease', '--yes', '--json'])
    ctx.eq(writeAuth.code, 3, `写入 401 应中止（stderr：${writeAuth.stderr.trim()}）`)
    ctx.check(String(writeAuth.json?.abortReason ?? '').includes('鉴权失效'), `中止原因必须说明鉴权失效（实际 ${String(writeAuth.json?.abortReason)}）`)
    ctx.eq(ctx.now().writes, 0, '写入 401 时不得有写入生效')
    ctx.check(hasPath(ctx.now().paths, 'POST /like'), `确实发出过一次写入请求（paths：${ctx.now().paths.join(' | ')}）`)
    ctx.eq(ctx.entry(idFor('soda', 'A'))?.state, 'pending', '写入 401 后必须保持 pending')

    ctx.resetStats()
    emu.faults.writeUnauthorizedAfter = -1
    const recover = await ctx.cli(['sync', 'soda', 'netease', '--yes', '--json'])
    ctx.eq(recover.code, 0, `故障恢复后应完成（stderr：${recover.stderr.trim()}）`)
    const likeIndex = ctx.now().paths.findIndex((path) => path.includes('POST /like'))
    const readIndex = ctx.now().paths.findIndex((path) => path.includes('GET /likelist'))
    ctx.check(readIndex >= 0 && likeIndex > readIndex, `恢复时必须先回读再重发（paths：${ctx.now().paths.join(' | ')}）`)
    ctx.eq(ctx.now().writes, 3, '恢复后三首各写一次')
    assertNoDestructive(ctx, '零写入场景')
    ctx.note('401/分页中断/残缺快照：写入 0 次、账本 0 个；缺签名与写入 401：零生效写入，账本只留 pending')
  },
}

// ───────────────────────── 场景 5：换号与选单硬隔离（I5） ─────────────────────────
const accountIsolation: Scenario = {
  name: 'account-isolation',
  title: '换号隔离：会话、账本、选单都不跨账号复用（I5）',
  async run(ctx) {
    const { emu } = ctx
    seedAccounts(emu)
    ctx.sessions()
    setFavs(emu, 'soda', ['A'])
    setFavs(emu, 'netease', [])
    setCatalog(emu, 'netease', ['A'])
    setFavs(emu, 'qq', [])
    const sodaA = idFor('soda', 'A')

    const first = await ctx.cli(['sync', 'soda', 'netease', '--yes', '--json'])
    ctx.eq(first.code, 0, `首次同步应成功（stderr：${first.stderr.trim()}）`)
    ctx.eq(ctx.stats().writes, 1, '首次同步写入 1 首')
    const ledgersBefore = ctx.ledgers()
    ctx.eq(ledgersBefore.length, 1, '应只有 1 个账本作用域')
    const oldScope = ledgersBefore[0]!.scope
    const oldFile = join(ctx.dir, 'ledgers', `${oldScope}.json`)
    const oldHash = hashFile(oldFile)

    // 目标换号：仿真器切到新账号，但本地会话仍是旧账号 → 必须拒绝。
    emu.state.netease.accountId = '2002'
    emu.state.netease.favorites = []
    ctx.resetStats()
    const stale = await ctx.cli(['preview', 'soda', 'netease', '--json'])
    ctx.eq(stale.code, 1, '会话账号与当前账号不符时必须拒绝')
    ctx.check(stale.stderr.includes('不符'), `必须提示账号不符（stderr：${stale.stderr.trim()}）`)
    ctx.eq(ctx.now().writes, 0, '账号不符时零写入')

    // 重新登录新账号后：必须落到全新作用域，旧账本一字不改。
    ctx.session('netease', '2002')
    ctx.resetStats()
    const second = await ctx.cli(['sync', 'soda', 'netease', '--yes', '--json'])
    ctx.eq(second.code, 0, `新账号同步应成功（stderr：${second.stderr.trim()}）`)
    ctx.eq(ctx.now().writes, 1, '新账号应重新写入 1 首（旧账本不迁移）')
    const ledgersAfter = ctx.ledgers()
    ctx.eq(ledgersAfter.length, 2, '换号后必须出现新的账本作用域')
    ctx.check(ledgersAfter.some((item) => item.scope === oldScope), '旧作用域账本必须仍在')
    ctx.eq(hashFile(oldFile), oldHash, '旧账号账本内容不得被改写')
    const newScope = ledgersAfter.map((item) => item.scope).find((scope) => scope !== oldScope)
    ctx.check(newScope !== undefined, '必须能识别新作用域')
    const newEntries = ctx.entries().filter((item) => item.scope === newScope)
    ctx.eq(newEntries.length, 1, '新作用域必须只有本轮条目')
    ctx.eq(newEntries[0]?.entry?.state, 'confirmed', '新作用域条目应为 confirmed')
    ctx.check(
      ctx.entries().every((item) => item.entry?.state !== 'pending'),
      '换号不得把旧账号的 pending 带进新账号',
    )

    // 源换号 + 选单隔离：旧账号确认过的歌单不得被新账号复用。
    emu.state.soda.systemCollectionAvailable = false
    addSodaPlaylist(emu, { id: '9101', title: '我喜欢', isFavorite: true, tracks: ['P1'] })
    const confirm = await ctx.cli(['select', 'soda', '--playlist', '9101', '--confirm', '--i-verified'])
    ctx.eq(confirm.code, 0, `旧账号人工确认应成功（stderr：${confirm.stderr.trim()}）`)
    ctx.eq(ctx.selection()?.accountId, '1001', '选单记录必须绑定旧账号')

    emu.state.soda.accountId = '1002'
    emu.state.soda.playlists = []
    addSodaPlaylist(emu, { id: '9102', title: '我喜欢', isFavorite: true, tracks: ['P2'], ownerId: '1002' })
    ctx.session('soda', '1002')
    ctx.resetStats()
    const afterSwitch = await ctx.cli(['preview', 'soda', 'netease', '--json'])
    ctx.eq(afterSwitch.code, 1, '新账号不得复用旧账号的选单确认')
    ctx.check(afterSwitch.stderr.includes('未确认汽水「我喜欢」来源'), `必须提示未确认来源（stderr：${afterSwitch.stderr.trim()}）`)
    ctx.eq(ctx.now().writes, 0, '选单隔离失效时零写入')
    ctx.eq(ctx.selection()?.accountId, '1001', '旧账号的选单记录不得被改写')
    assertNoDestructive(ctx, '换号隔离')
    ctx.note('旧账本哈希不变；新账号独立作用域；选单按账号隔离')
  },
}

// ───────────────────────── 场景 6：源取消 / 目标移除抑制（I3） ─────────────────────────
const suppression: Scenario = {
  name: 'suppression',
  title: '源取消不删目标；目标被手动移出后先 checking、连续两次可靠缺失才 suppressed（I3）',
  async run(ctx) {
    const { emu } = ctx
    seedAccounts(emu)
    ctx.sessions()
    setFavs(emu, 'soda', ['A', 'B'])
    setFavs(emu, 'netease', [])
    setCatalog(emu, 'netease', ['A', 'B'])
    setFavs(emu, 'qq', [])
    const sodaA = idFor('soda', 'A')
    const sodaB = idFor('soda', 'B')
    const neteaseA = idFor('netease', 'A')
    const neteaseB = idFor('netease', 'B')

    const first = await ctx.cli(['sync', 'soda', 'netease', '--yes', '--json'])
    ctx.eq(first.code, 0, `首次同步应成功（stderr：${first.stderr.trim()}）`)
    ctx.eq(ctx.stats().writes, 2, '首次同步写入 2 首')
    ctx.check(emu.state.netease.favorites.some((track) => track.id === neteaseA), '目标已收藏 A')
    ctx.check(emu.state.netease.favorites.some((track) => track.id === neteaseB), '目标已收藏 B')

    // 源取消喜欢 A：目标不得被删。
    emu.state.soda.favorites = emu.state.soda.favorites.filter((track) => track.id !== sodaA)
    ctx.resetStats()
    const second = await ctx.cli(['sync', 'soda', 'netease', '--yes', '--json'])
    ctx.eq(second.code, 0, `源取消后同步应成功（stderr：${second.stderr.trim()}）`)
    ctx.eq(ctx.now().writes, 0, '源取消不得触发任何写入')
    ctx.check(emu.state.netease.favorites.some((track) => track.id === neteaseA), '源取消后目标收藏必须保留（只增不删）')
    ctx.eq(ctx.entry(sodaA)?.state, 'confirmed', '源取消不得改写账本状态')

    // 观察窗口设为 0：让「第二次可靠缺失」能在下一轮判定（真实默认 120000ms）。
    const noWindow = { MUSICPILOT_CHECKING_WINDOW_MS: '0' }
    // 目标用户手动移出 B：第一次查无只能进入 checking（平台缓存延迟），预览不落盘、不写入。
    emu.state.netease.favorites = emu.state.netease.favorites.filter((track) => track.id !== neteaseB)
    ctx.resetStats()
    const preview = await ctx.cli(['preview', 'soda', 'netease', '--json'])
    ctx.eq(preview.code, 0, `预览应成功（stderr：${preview.stderr.trim()}）`)
    ctx.check(
      Array.isArray(preview.json?.checkings) && preview.json.checkings.some((item: Json) => item.sourceId === sodaB),
      `预览必须报告 B 需要进入 checking（实际 ${JSON.stringify(preview.json?.checkings)}）`,
    )
    ctx.eq(preview.json?.suppressions?.length ?? 0, 0, '一次查无绝不能直接判抑制')
    ctx.eq(preview.json?.counts?.checking, 1, 'B 应显示为待复核')
    ctx.eq(ctx.now().writes, 0, '预览不得写入')
    ctx.eq(ctx.entry(sodaB)?.state, 'confirmed', '预览不得把状态迁移落盘')

    // 第一次可靠缺失：confirmed → checking，不补写也不抑制。
    ctx.resetStats()
    const third = await ctx.cli(['sync', 'soda', 'netease', '--yes', '--json'], noWindow)
    ctx.eq(third.code, 0, `同步应成功（stderr：${third.stderr.trim()}）`)
    ctx.check(Array.isArray(third.json?.checking) && third.json.checking.includes(sodaB), '报告必须包含待复核的 B')
    ctx.eq(third.json?.suppressed?.length ?? 0, 0, '第一次查无不得抑制')
    ctx.eq(ctx.now().writes, 0, 'checking 期间不得补写')
    ctx.eq(ctx.now().writeAttempts, 0, 'checking 期间不得发出写入请求')
    ctx.eq(ctx.entry(sodaB)?.state, 'checking', '账本必须先转为 checking')
    // 第二次可靠缺失（观察窗口已过 + 按 ID 独立回读仍不在库）：才允许转 suppressed。
    ctx.resetStats()
    const fourth = await ctx.cli(['sync', 'soda', 'netease', '--yes', '--json'], noWindow)
    ctx.eq(fourth.code, 0, `同步应成功（stderr：${fourth.stderr.trim()}）`)
    ctx.check(Array.isArray(fourth.json?.suppressed) && fourth.json.suppressed.includes(sodaB), '报告必须包含被抑制的 B')
    ctx.eq(ctx.now().writes, 0, '被抑制的曲目不得补写')
    ctx.eq(ctx.now().writeAttempts, 0, '被抑制的曲目不得发出写入请求')
    ctx.check(!emu.state.netease.favorites.some((track) => track.id === neteaseB), '目标仍不应有 B')
    ctx.eq(ctx.entry(sodaB)?.state, 'suppressed', '连续两次可靠缺失后账本必须转为 suppressed')

    // 再跑两次、源重新喜欢，都不得反复补写。
    ctx.resetStats()
    emu.state.soda.favorites = [emuTrack('soda', 'A'), emuTrack('soda', 'B')]
    for (let round = 0; round < 2; round += 1) {
      const again = await ctx.cli(['sync', 'soda', 'netease', '--yes', '--json'], noWindow)
      ctx.eq(again.code, 0, `第 ${round + 5} 次同步应成功（stderr：${again.stderr.trim()}）`)
      ctx.eq(ctx.now().writes, 0, '抑制后不得反复补写')
      ctx.eq(ctx.now().writeAttempts, 0, '目标仍缺失时不得发出写入请求')
      ctx.eq(ctx.entry(sodaB)?.state, 'suppressed', '抑制状态必须保持')
    }

    // 用户在目标重新喜欢 B：预览报告恢复但不落盘，同步只更新账本。
    emu.state.netease.favorites.push(emuTrack('netease', 'B'))
    ctx.resetStats()
    const seen = await ctx.cli(['preview', 'soda', 'netease', '--json'])
    ctx.eq(seen.code, 0, `预览应成功（stderr：${seen.stderr.trim()}）`)
    ctx.check(seen.json?.restores?.some((item: Json) => item.sourceId === sodaB), '预览必须报告 B 恢复确认')
    ctx.eq(seen.json?.counts?.suppressed, 0, '目标已有 B，预览不得再判抑制')
    ctx.eq(ctx.entry(sodaB)?.state, 'suppressed', '预览不得将恢复落盘')
    const healed = await ctx.cli(['sync', 'soda', 'netease', '--yes', '--json'])
    ctx.eq(healed.code, 0, `同步应成功（stderr：${healed.stderr.trim()}）`)
    ctx.eq(healed.json?.suppressed?.length, 0, '目标已有 B，同步不得再判抑制')
    ctx.eq(ctx.entry(sodaB)?.state, 'confirmed', '目标重新出现时账本必须恢复 confirmed')
    ctx.eq(ctx.entry(sodaB)?.misses, undefined, '恢复时必须清除缺失次数')
    ctx.eq(ctx.entry(sodaB)?.checkingSince, undefined, '恢复时必须清除观察窗口')
    ctx.eq(ctx.now().writes, 0, '恢复确认不得补写')
    ctx.eq(ctx.now().writeAttempts, 0, '恢复确认不得发出写入请求')
    assertNoDestructive(ctx, '抑制场景')
    ctx.note('目标缺失才保持 suppressed；用户重新喜欢后恢复 confirmed，全程不补写')
  },
}

// ───────────────────────── 场景 7：同一候选只写一次 / 存疑零写 ─────────────────────────
const claimsAndUncertain: Scenario = {
  name: 'claims-and-uncertain',
  title: '同一目标候选只写一次；歧义与信息不足一律存疑零写入',
  async run(ctx) {
    const { emu } = ctx
    seedAccounts(emu)
    ctx.sessions()
    // 源侧两首「同一录音」（不同汽水 ID），目标只有一条候选。
    emu.state.soda.favorites = [emuTrack('soda', 'A', 0), emuTrack('soda', 'A', 1), emuTrack('soda', 'E'), emuTrack('soda', 'F')]
    setFavs(emu, 'netease', [])
    emu.state.netease.catalog = [emuTrack('netease', 'A'), emuTrack('netease', 'E', 0), emuTrack('netease', 'E', 1)]
    setFavs(emu, 'qq', [])

    const preview = await ctx.cli(['preview', 'soda', 'netease', '--json'])
    ctx.eq(preview.code, 0, `预览应成功（stderr：${preview.stderr.trim()}）`)
    ctx.eq(preview.json?.counts?.ready, 1, '同一候选只能被一首源曲目认领')
    ctx.eq(preview.json?.counts?.uncertain, 3, '重复录音、歧义候选、信息不足都必须存疑')
    ctx.eq(ctx.stats().writes, 0, '预览零写入')

    ctx.resetStats()
    const run = await ctx.cli(['sync', 'soda', 'netease', '--yes', '--json'])
    ctx.eq(run.code, 0, `同步应成功（stderr：${run.stderr.trim()}）`)
    ctx.eq(ctx.now().writes, 1, '只应写入 1 首（唯一可信候选）')
    ctx.eq(ctx.now().writeIds.join(','), idFor('netease', 'A'), '写入的必须是认领的那一条')
    ctx.check(
      Array.isArray(run.json?.skipped) && run.json.skipped.length === 3,
      `三条存疑必须全部跳过（实际 ${JSON.stringify(run.json?.skipped)}）`,
    )
    ctx.check(
      !emu.state.netease.favorites.some((track) => track.id === idFor('netease', 'E', 0)) &&
        !emu.state.netease.favorites.some((track) => track.id === idFor('netease', 'E', 1)),
      '歧义候选不得写入',
    )
    assertNoDestructive(ctx, '认领与存疑')
    ctx.note('1 首写入，3 首存疑跳过')
  },
}

// ───────────────────────── 场景 8：本地网页只读、跨站防护与同步触发 ─────────────────────────
const localWeb: Scenario = {
  name: 'local-web',
  title: '本地网页：二维码页、连接状态、六向预览只读、跨站拒绝、同步需确认',
  async run(ctx) {
    const { emu } = ctx
    seedAccounts(emu)
    ctx.sessions()
    setFavs(emu, 'soda', ['A', 'B'])
    setFavs(emu, 'netease', [])
    setCatalog(emu, 'netease', ['A', 'B'])
    setFavs(emu, 'qq', [])
    setCatalog(emu, 'qq', [])

    let port = 0
    let child: ReturnType<typeof spawn> | null = null
    for (let attempt = 0; attempt < 5 && port === 0; attempt += 1) {
      const candidate = 18000 + Math.floor(Math.random() * 2000)
      const proc = spawn(process.execPath, [join(ROOT, 'src/cli.ts'), 'serve', '--port', String(candidate)], {
        cwd: ROOT,
        env: {
          ...process.env,
          MUSICPILOT_STATE: ctx.dir,
          MUSICPILOT_SODA_BASE: ctx.base,
          MUSICPILOT_SODA_SEARCH_BASE: ctx.base,
          MUSICPILOT_NETEASE_BASE: ctx.base,
          MUSICPILOT_QQ_BASE: ctx.base,
          QISHUI_SIGNER_URL: `${ctx.base}/sign`,
          MUSICPILOT_SODA_REQUIRE_SIGNER: '1',
          MUSICPILOT_SODA_DURATION_UNIT: 'ms',
          MUSICPILOT_TRUST_BRIDGE: 'off',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let out = ''
      proc.stdout.on('data', (chunk) => {
        out += String(chunk)
      })
      const ready = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), 8000)
        const poll = setInterval(() => {
          if (/http:\/\/127\.0\.0\.1:(\d+)\//.test(out)) {
            clearInterval(poll)
            clearTimeout(timer)
            resolve(true)
          }
        }, 100)
        proc.on('exit', () => {
          clearInterval(poll)
          clearTimeout(timer)
          resolve(false)
        })
      })
      if (ready) {
        port = candidate
        child = proc
      } else {
        proc.kill('SIGKILL')
      }
    }
    ctx.check(port !== 0, '本地网页应能启动')
    if (port === 0 || !child) return

    try {
      const page = await httpJson(port, { path: '/' })
      ctx.eq(page.status, 200, '首页应返回 200')
      const recordsEmpty = await httpJson(port, { path: '/api/records' })
      ctx.eq(recordsEmpty.status, 200, '无历史时同步记录应返回 200')
      ctx.eq(recordsEmpty.json?.records?.length, 0, '无历史时返回空数组')
      ctx.eq(recordsEmpty.json?.library?.total, 0, '空曲库总数为零')
      const recordsHeaders = await fetch(`http://127.0.0.1:${port}/api/records`)
      ctx.eq(recordsHeaders.headers.get('cache-control'), 'no-store', '同步记录不得被缓存')
      await recordsHeaders.text()

      const unknownAsset = await httpJson(port, { path: '/web/%2e%2e%2fllm.json' })
      ctx.eq(unknownAsset.status, 404, '静态资源白名单拒绝访问其他文件')
      const cssRes = await fetch(`http://127.0.0.1:${port}/styles.css`)
      ctx.eq(cssRes.status, 200, '静态样式 /styles.css 应返回 200')
      ctx.eq(cssRes.headers.get('x-content-type-options'), 'nosniff', '样式响应应包含 nosniff')
      ctx.eq(cssRes.headers.get('x-frame-options'), 'DENY', '样式响应应包含 X-Frame-Options: DENY')
      await cssRes.text()

      const jsRes = await fetch(`http://127.0.0.1:${port}/app.js`)
      ctx.eq(jsRes.status, 200, '静态脚本 /app.js 应返回 200')
      ctx.eq(jsRes.headers.get('x-content-type-options'), 'nosniff', '脚本响应应包含 nosniff')
      const appJsText = await jsRes.text()

      // 用真实 HTTP 静态脚本驱动 DOM 和请求：覆盖筛选、勾选与乱序保护。
      const testUi = async (dedupFixtures: Json[]) => {
        interface MockEl {
          id: string
          value: string
          checked: boolean
          disabled: boolean
          hidden: boolean
          textContent: string
          className: string
          title: string
          type: string
          dataset: Record<string, string>
          style: Record<string, string>
          children: MockEl[]
          options: Array<{ value: string; text: string }>
          listeners: Map<string, Array<(ev: { target: MockEl }) => void>>
          classList: {
            add: (c: string) => void
            remove: (c: string) => void
            toggle: (c: string, force?: boolean) => boolean
            contains: (c: string) => boolean
          }
          addEventListener: (ev: string, fn: (ev: { target: MockEl }) => void) => void
          dispatchEvent: (ev: string) => void
          setAttribute: (_k: string, _v: string) => void
          replaceChildren: (...nodes: MockEl[]) => void
          append: (...nodes: MockEl[]) => void
          appendChild: (node: MockEl) => MockEl
          add: (opt: { value: string; text: string }) => void
          querySelector: (_sel: string) => MockEl
          querySelectorAll: (sel: string) => MockEl[]
          reportValidity: () => boolean
          focus: () => void
        }
        const elements = new Map<string, MockEl>()
        const makeEl = (id = ''): MockEl => {
          const classes = new Set<string>()
          const el: MockEl = {
            id,
            value: '',
            checked: false,
            disabled: false,
            hidden: false,
            textContent: '',
            className: '',
            title: '',
            type: '',
            dataset: {},
            style: {},
            children: [],
            options: [],
            listeners: new Map(),
            classList: {
              add: (c) => classes.add(c),
              remove: (c) => {
                classes.delete(c)
              },
              toggle: (c, force) => {
                const next = force ?? !classes.has(c)
                if (next) classes.add(c)
                else classes.delete(c)
                return next
              },
              contains: (c) => classes.has(c),
            },
            addEventListener: (ev, fn) => {
              const list = el.listeners.get(ev) ?? []
              list.push(fn)
              el.listeners.set(ev, list)
            },
            dispatchEvent: (ev) => {
              if (ev === 'click' && el.disabled) return
              for (const fn of el.listeners.get(ev) ?? []) fn({ target: el })
            },
            setAttribute: () => {},
            replaceChildren: (...nodes) => {
              el.children = [...nodes]
            },
            append: (...nodes) => {
              el.children.push(...nodes)
            },
            appendChild: (node) => {
              el.children.push(node)
              return node
            },
            add: (opt) => {
              if (el.options.length === 0) el.value = opt.value
              el.options.push(opt)
            },
            querySelector: () => makeEl(),
            querySelectorAll: (sel) => {
              if (!sel.includes('data-track-id')) return []
              const found: MockEl[] = []
              const walk = (node: MockEl) => {
                if (node.dataset.trackId) found.push(node)
                for (const child of node.children) walk(child)
              }
              walk(el)
              return found
            },
            reportValidity: () => true,
            focus: () => {},
          }
          return el
        }
        const getEl = (id: string): MockEl => {
          let el = elements.get(id)
          if (!el) {
            el = makeEl(id)
            elements.set(id, el)
          }
          return el
        }
        const filters = ['all', 'synced', 'pending', 'present', 'skipped', 'suppressed'].map((status) => {
          const button = makeEl()
          button.dataset.status = status
          return button
        })
        const pressFilter = (status: string) => filters.find((button) => button.dataset.status === status)?.dispatchEvent('click')
        const visibleTracks = () => getEl('recordsBody').children.map((tr) => tr.children[1]?.children[0]?.textContent).filter(Boolean)
        const selectedBoxes = () => getEl('recordsBody').querySelectorAll('[data-track-id]')
        const flush = () => new Promise((resolve) => setImmediate(resolve))
        const previewQueue: Array<{ body: Record<string, unknown>; resolve: (val: unknown) => void }> = []
        const syncPayloads: Array<Record<string, unknown>> = []
        let recordFixture: Json = null
        const mockFetch = (url: string, init?: { method?: string; body?: string }) => {
          const parsedBody = init?.body ? (JSON.parse(init.body) as Record<string, unknown>) : {}
          if (url === '/api/preview') {
            return new Promise((resolve) => {
              previewQueue.push({
                body: parsedBody,
                resolve: (payload) => resolve({ ok: true, status: 200, json: async () => payload }),
              })
            })
          }
          if (url === '/api/sync') {
            syncPayloads.push(parsedBody)
            return Promise.resolve({
              ok: true,
              status: 200,
              json: async () => ({
                ok: true,
                report: { aborted: false, written: parsedBody.only ?? [], confirmedByReadback: [], suppressed: [], pending: [], skipped: [] },
              }),
            })
          }
          const reply = (payload: object) => Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true, ...payload }) })
          if (url === '/api/watch-state?summary=1') return reply({ sessions: [] })
          if (url === '/api/directions') return reply({ directions: [{ from: 'soda', to: 'netease' }, { from: 'soda', to: 'qq' }] })
          if (url === '/api/records') {
            if (recordFixture) return reply(recordFixture)
            return reply({
              library: { total: 3, byPlatform: { netease: 1, qq: 1, soda: 3 } },
              records: [
                { id: 'history1', title: 'Nebula', artist: 'Alice', from: 'soda', to: 'qq', status: 'synced' },
                { id: 'history2', title: 'Sunrise', artist: 'Bob', from: 'soda', to: 'netease', status: 'suppressed' },
                { id: 'history3', title: 'Rain', artist: 'Carol', from: 'soda', to: 'netease', status: 'pending' },
              ],
            })
          }
          if (url === '/api/llm/config') {
            return Promise.resolve({
              ok: true,
              status: 200,
              json: async () => ({ ok: true, config: { enabled: false, activeId: null, providers: [] }, defaults: {}, presets: [] }),
            })
          }
          return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true, rows: [] }) })
        }
        const bodyEl = makeEl('body')
        const doc = {
          body: bodyEl,
          getElementById: getEl,
          querySelectorAll: (sel: string) => {
            return sel === '#statusFilters button' ? filters : []
          },
          addEventListener: () => {},
          createElement: () => makeEl(),
          createTextNode: (t: string) => makeEl(t),
        }
        const sandbox = {
          document: doc,
          localStorage: { getItem: () => 'light', setItem: () => {} },
          Option: function (text: string, value: string) {
            return { text, value }
          },
          fetch: mockFetch,
          crypto: { randomUUID: () => '00000000-0000-4000-8000-000000000000' },
          setTimeout,
          clearTimeout,
          setInterval,
          clearInterval,
          Date,
          Map,
          Set,
          JSON,
          Promise,
          Error,
          Object,
          Array,
          String,
          Number,
          Boolean,
          Math,
        }
        getEl('direction').add({ text: '全部方向', value: '' })
        runInNewContext(appJsText, sandbox)
        await flush()
        ctx.eq(visibleTracks().join(','), 'Nebula,Sunrise,Rain', '默认展示全部历史记录')
        ctx.eq(selectedBoxes().length, 0, '包括处理中在内，历史记录一律不可勾选')
        ctx.eq(getEl('previewBtn').disabled, true, '全部方向下不发起检查')
        pressFilter('synced')
        ctx.eq(visibleTracks().join(','), 'Nebula', '状态筛选只显示已同步')
        getEl('recordSearch').value = 'bOB'
        getEl('recordSearch').dispatchEvent('input')
        ctx.eq(visibleTracks().length, 0, '实时搜索与状态筛选叠加')
        pressFilter('suppressed')
        ctx.eq(visibleTracks().join(','), 'Sunrise', '实时搜索按歌手、不区分大小写')
        getEl('recordSearch').value = ''
        getEl('recordSearch').dispatchEvent('input')

        const chooseDirection = (value: string) => {
          getEl('direction').value = value
          getEl('direction').dispatchEvent('change')
        }
        chooseDirection('soda:netease')
        ctx.eq(visibleTracks().join(','), 'Sunrise,Rain', '方向筛选只显示对应方向')
        getEl('previewBtn').dispatchEvent('click')
        ctx.eq(previewQueue[0]?.body.to, 'netease', '第一次检查使用所选方向')

        chooseDirection('soda:qq')
        getEl('previewBtn').dispatchEvent('click')
        ctx.eq(previewQueue[1]?.body.to, 'qq', '切换方向后可以立即检查新方向')

        // 3. 第 2 个请求（qq）先返回，勾选歌曲并确认
        previewQueue[1].resolve({
          ok: true,
          plan: {
            from: 'soda',
            to: 'qq',
            sourceSelection: '系统',
            targetSelection: '我喜欢',
            items: [
              { state: 'ready', source: { id: 'soda_A', title: 'Track A', artist: 'Artist' }, reason: 'LLM 选曲：适合' },
              { state: 'pending', source: { id: 'soda_B', title: 'Track B', artist: 'Artist' } },
            ],
          },
        })
        await flush()
        ctx.eq(visibleTracks().join(','), 'Track A,Track B', '检查结果使用同一张表，聚焦待同步结果')
        ctx.eq(selectedBoxes().map((box) => box.dataset.trackId).join(','), 'soda_A', '仅可同步的歌曲显示勾选框')
        ctx.eq(getEl('recordsBody').children[0]?.children[4]?.children[0]?.textContent, 'AI 优选', 'AI 候选使用产品文案')
        getEl('selectPage').checked = true
        getEl('selectPage').dispatchEvent('change')
        ctx.eq(getEl('syncSelectedBtn').disabled, true, '选中歌曲但未确认不能同步')
        getEl('confirm').checked = true
        getEl('confirm').dispatchEvent('change')
        ctx.eq(getEl('syncSelectedBtn').disabled, false, '勾选曲目与确认后同步按钮应可用')

        // 4. 旧的第 1 个请求（netease）此时晚到，必须被静默丢弃
        previewQueue[0].resolve({
          ok: true,
          plan: {
            from: 'soda',
            to: 'netease',
            sourceSelection: '系统',
            targetSelection: '我喜欢',
            items: [{ state: 'ready', source: { id: 'stale', title: 'Stale result', artist: 'Artist' }, reason: 'ok' }],
          },
        })
        await flush()
        ctx.eq(visibleTracks().join(','), 'Track A,Track B', '迟到的旧响应不会污染当前记录')

        // 5. 点击「同步勾选曲目」，必须发往 qq，绝不能发往 netease
        getEl('syncSelectedBtn').dispatchEvent('click')
        await flush()
        ctx.eq(syncPayloads.length, 1, '应只发出 1 次同步请求')
        ctx.eq(syncPayloads[0]?.to, 'qq', '乱序晚到响应不得改写目标方向，必须发往 qq')
        ctx.eq((syncPayloads[0]?.only as string[] | undefined)?.[0], 'soda_A', '应同步勾选的 soda_A')

        // 再次完成检查并选中，切换方向须立即清空确认和勾选。
        getEl('previewBtn').dispatchEvent('click')
        previewQueue[2].resolve({ ok: true, plan: {
          from: 'soda', to: 'qq', items: [{ state: 'ready', source: { id: 'C', title: 'Track C', artist: 'Artist' } }],
        } })
        await flush()
        const checkbox = selectedBoxes()[0]
        ctx.check(Boolean(checkbox), '第二次检查可重新勾选')
        if (checkbox) { checkbox.checked = true; checkbox.dispatchEvent('change') }
        getEl('confirm').checked = true
        getEl('confirm').dispatchEvent('change')
        ctx.eq(getEl('syncSelectedBtn').disabled, false, '切换前勾选与确认有效')
        chooseDirection('soda:netease')
        ctx.eq(getEl('confirm').checked, false, '切换方向后必须取消确认勾选')
        ctx.eq(selectedBoxes().length, 0, '切换方向后不保留旧勾选项')
        ctx.eq(getEl('syncSelectedBtn').disabled, true, '切换方向后同步按钮必须禁用')

        // A → B → A：即使迟到结果的方向碰巧相同，也只能接受最新一轮检查。
        getEl('previewBtn').dispatchEvent('click')
        chooseDirection('soda:qq')
        chooseDirection('soda:netease')
        getEl('previewBtn').dispatchEvent('click')
        const resolveNetease = (index: number, title: string) => previewQueue[index].resolve({ ok: true, plan: {
          from: 'soda', to: 'netease', items: [{ state: 'ready', source: { id: title, title, artist: 'Artist' } }],
        } })
        resolveNetease(4, 'Newest')
        await flush()
        resolveNetease(3, 'Same direction but stale')
        await flush()
        ctx.eq(visibleTracks().join(','), 'Newest,Rain', '切回同方向后，预览序号仍拒绝更早的响应')

        for (const fixture of dedupFixtures) {
          recordFixture = fixture
          const status = fixture.records[0]?.status
          getEl('recordsRefresh').dispatchEvent('click')
          await flush()
          for (const direction of ['', 'soda:netease']) {
            chooseDirection(direction)
            ctx.eq(visibleTracks().join(','), SONGS.A.title, `${status} / ${direction || '全部方向'}：时长相差 4 秒只显示一行`)
            ctx.eq(getEl('statTracks').textContent, 1, '曲库计数只计算一次')
            ctx.eq(getEl(status === 'synced' ? 'statSynced' : 'statSkipped').textContent, 1, '状态计数只计算一次')
          }
        }
      }

      const htmlRes = await fetch(`http://127.0.0.1:${port}/`)
      ctx.eq(htmlRes.status, 200, '首页 fetch 应返回 200')
      ctx.check(String(htmlRes.headers.get('content-security-policy') ?? '').includes("script-src 'self'"), '首页 CSP 应限制 script-src 为 self')

      const directions = await httpJson(port, { path: '/api/directions' })
      ctx.eq(directions.json?.directions?.length, 6, '接口必须给出 6 个方向')

      const status = await httpJson(port, { path: '/api/status?probe=1' })
      ctx.eq(status.json?.rows?.length, 3, '状态必须覆盖三个平台')
      ctx.check(
        Array.isArray(status.json?.rows) && status.json.rows.every((row: Json) => row.logged === true && String(row.note).includes('联网核对通过')),
        `三个平台都应联网核对通过（实际 ${JSON.stringify(status.json?.rows)}）`,
      )

      const soda = await httpJson(port, { path: '/api/soda/state' })
      ctx.check(soda.json?.logged === true && soda.json?.probe?.ok === true, '汽水判据应可用')

      const preview = await httpJson(port, { method: 'POST', path: '/api/preview', body: { from: 'soda', to: 'netease' } })
      ctx.eq(preview.status, 200, '预览接口应返回 200')
      ctx.eq(preview.json?.plan?.readOnly, true, '网页预览必须只读')
      ctx.eq(preview.json?.plan?.counts?.ready, 2, '应找到 2 首可新增')
      ctx.eq(ctx.stats().writes, 0, '网页预览不得写入')

      const all = await httpJson(port, { method: 'POST', path: '/api/preview-all', body: {} })
      ctx.eq(all.json?.plans?.length, 6, '网页一次预览应覆盖 6 个方向')
      ctx.eq(ctx.stats().writes, 0, '六向网页预览不得写入')

      const noConfirm = await httpJson(port, { method: 'POST', path: '/api/sync', body: { from: 'soda', to: 'netease' } })
      ctx.eq(noConfirm.status, 400, '未确认时同步接口必须拒绝')
      ctx.eq(ctx.stats().writes, 0, '未确认时不得写入')

      const crossOrigin = await httpJson(port, {
        method: 'POST',
        path: '/api/sync',
        headers: { Origin: 'http://evil.example' },
        body: { from: 'soda', to: 'netease', confirm: true },
      })
      ctx.eq(crossOrigin.status, 400, '跨站请求必须被拒绝')
      ctx.check(String(crossOrigin.json?.error ?? '').includes('跨站'), `必须说明跨站原因（实际 ${JSON.stringify(crossOrigin.json)}）`)
      ctx.eq(ctx.stats().writes, 0, '跨站请求不得写入')

      const badHost = await httpJson(port, { path: '/api/status', headers: { Host: 'evil.example' } })
      ctx.eq(badHost.status, 400, '非本机 Host 必须被拒绝')
      ctx.eq((await httpJson(port, { path: '/api/records', headers: { Origin: 'http://evil.example' } })).status, 400, '跨站请求不能读取记录')
      ctx.eq((await httpJson(port, { path: '/api/records', headers: { Host: 'evil.example' } })).status, 400, '非本机 Host 不能读取记录')
      ctx.eq((await httpJson(port, { path: '/api/records', method: 'POST' })).status, 404, '记录接口不接受写入')

      for (const badOnly of [[], [''], ['   '], [123], 'not-an-array']) {
        const badRes = await httpJson(port, {
          method: 'POST',
          path: '/api/sync',
          body: { from: 'soda', to: 'netease', confirm: true, only: badOnly },
        })
        ctx.eq(badRes.status, 400, `非法 only 参数应被拒绝：${JSON.stringify(badOnly)}`)
      }
      ctx.eq(ctx.stats().writes, 0, '非法 only 参数不得写入')

      const onlyFirst = await httpJson(port, {
        method: 'POST',
        path: '/api/sync',
        body: { from: 'soda', to: 'netease', confirm: true, only: [idFor('soda', 'A')] },
      })
      ctx.eq(onlyFirst.status, 200, `指定 only 单曲同步应成功（${JSON.stringify(onlyFirst.json?.error ?? '')}）`)
      ctx.eq(onlyFirst.json?.report?.written?.length, 1, '指定 only 单曲同步应只新增 1 首')
      ctx.eq(onlyFirst.json?.report?.written?.[0], idFor('soda', 'A'), 'only 同步的曲目应为 soda A')
      ctx.eq(ctx.stats().writes, 1, '仿真器侧应只生效 1 次写入')

      const synced = await httpJson(port, { method: 'POST', path: '/api/sync', body: { from: 'soda', to: 'netease', confirm: true } })
      ctx.eq(synced.status, 200, `确认后同步应成功（${JSON.stringify(synced.json?.error ?? '')}）`)
      ctx.eq(synced.json?.report?.written?.length, 1, '整向补齐剩余 1 首')
      ctx.eq(ctx.stats().writes, 2, '仿真器侧累计应生效 2 次写入')

      setFavs(emu, 'soda', ['A', 'B', 'C', 'D'])
      setFavs(emu, 'netease', ['A', 'B', 'C'])
      const noNew = await httpJson(port, { method: 'POST', path: '/api/sync',
        body: { from: 'soda', to: 'netease', confirm: true, only: [idFor('soda', 'C'), idFor('soda', 'D')] } })
      ctx.eq(noNew.status, 200, '已有和未匹配的曲目可以保存同步结果')
      ctx.eq(ctx.stats().writes, 2, '目标已有或未匹配的歌曲不写入')
      const libraryFile = join(ctx.dir, 'library.json')
      const ledgerPath = join(ctx.dir, 'ledgers')
      const ledgerFiles = readdirSync(ledgerPath).map((name) => join(ledgerPath, name))
      const snapshot = () => [libraryFile, ...ledgerFiles].map((file) => [statSync(file).mtimeMs, readFileSync(file, 'utf8')])
      const beforeRecords = snapshot()
      const records = await httpJson(port, { path: '/api/records' })
      ctx.eq(JSON.stringify(snapshot()), JSON.stringify(beforeRecords), '接口不改动账本或曲库的内容和更新时间')
      ctx.eq(records.status, 200, '有历史时同步记录应返回 200')
      ctx.eq(records.json?.library?.total, 4, '曲库总数应包含不曾写入的歌曲')
      ctx.eq(records.json?.records?.length, 4, '聚合账本与曲库，不重复显示同一个结果')
      const rows: Json[] = records.json?.records ?? []
      ctx.check(rows.every((row, i) => i === 0 || rows[i - 1].updatedAt >= row.updatedAt), '同步记录按更新时间倒序')
      const a = rows.find((row) => row.sourceId === idFor('soda', 'A'))
      ctx.eq(a?.title, SONGS.A.title, '账本使用源曲目名称')
      ctx.eq(a?.artist, SONGS.A.artist, '返回歌手')
      ctx.eq(a?.album, SONGS.A.album, '返回专辑')
      ctx.eq(a?.from, 'soda', '返回源平台')
      ctx.eq(a?.to, 'netease', '返回目标平台')
      ctx.eq(a?.target?.title, SONGS.A.title, '返回目标匹配版本')
      ctx.eq(a?.status, 'synced', '已确认账本条目展示为已同步')
      ctx.eq(a?.coverage?.netease, 'synced', '目标在平台覆盖中已同步')
      ctx.eq(a?.coverage?.qq, null, '无 QQ 记录时覆盖状态明确为空')
      ctx.eq(a?.coverage?.soda, 'present', '源端在平台覆盖中已收藏')
      ctx.eq(rows.find((row) => row.title === SONGS.C.title)?.status, 'present', '无账本的目标已有结果来自曲库')
      ctx.eq(rows.find((row) => row.title === SONGS.D.title)?.status, 'unmatched', '无账本的未匹配结果来自曲库')
      ctx.check(!/music-cookie|__csrf|accountId|apiKey|targetRef|\"reason\"/.test(records.text), '记录响应不得包含账号、凭据和内部字段')
      ctx.eq(ctx.stats().writes, 2, '读取记录不发任何收藏写入')

      setFavs(emu, 'soda', ['A', 'B', 'C', 'D', 'P1'])
      setCatalog(emu, 'netease', ['A', 'B', 'C', 'P1'])
      emu.faults.dropRequestBeforeApply = 1
      const interrupted = await httpJson(port, { method: 'POST', path: '/api/sync',
        body: { from: 'soda', to: 'netease', confirm: true, only: [idFor('soda', 'P1')] } })
      ctx.eq(interrupted.json?.report?.pending?.[0], idFor('soda', 'P1'), '写入结果未知应保留待确认账本')
      // 模拟账本已发布、曲库尚未写入；聚合仍必须展示真实账本，而不是假装为空。
      rmSync(libraryFile)
      const ledgerOnly = await httpJson(port, { path: '/api/records' })
      ctx.eq(ledgerOnly.status, 200, '曲库缺失时仍可读取账本记录')
      ctx.eq(ledgerOnly.json?.records?.length, 3, '仅有账本时包括两条已同步和一条处理中')
      const pending = (ledgerOnly.json?.records ?? []).find((row: Json) => row.sourceId === idFor('soda', 'P1'))
      ctx.eq(pending?.status, 'pending', '待确认状态来自账本而非曲库')
      ctx.eq(pending?.target, null, '曲库缺失时不猜测目标版本')
      ctx.eq(ctx.stats().writes, 2, '读取待确认账本不会重发')

      // Write two distinct library keys via a real uncertain result (180s vs 184s).
      for (const file of ledgerFiles) rmSync(file)
      emu.state.soda.favorites = [{ ...emuTrack('soda', 'A'), ms: 180_000 }]
      emu.state.netease.favorites = [{ ...emuTrack('netease', 'A'), ms: 184_000 }]
      const uncertain = await httpJson(port, { method: 'POST', path: '/api/sync',
        body: { from: 'soda', to: 'netease', confirm: true } })
      ctx.eq(uncertain.json?.report?.skipped?.[0]?.state, 'uncertain', '时长相差 4 秒时不直接写入')
      for (const name of readdirSync(ledgerPath)) {
        const file = join(ledgerPath, name)
        ctx.eq(Object.keys(JSON.parse(readFileSync(file, 'utf8')).entries).length, 0, '不确定候选不创建账本条目')
        rmSync(file)
      }
      const rawLibrary = JSON.parse(readFileSync(libraryFile, 'utf8'))
      const sourceTrack = rawLibrary.tracks.find((track: Json) => track.platforms.soda)
      const targetTrack = rawLibrary.tracks.find((track: Json) => track.platforms.netease)
      ctx.eq(rawLibrary.tracks.length, 2, '原始曲库确有两个不同的键')
      ctx.eq(targetTrack.ms - sourceTrack.ms, 4000, '源/目标曲目时长相差 4 秒')
      ctx.eq(sourceTrack.directions[0]?.target?.id, idFor('netease', 'A'), '方向结果保存精确目标曲目 ID')
      rawLibrary.tracks.reverse() // Target is visited first; it must not become a standalone row.
      targetTrack.platforms.netease.updatedAt += 1000 // Exact link survives a later target observation.
      writeFileSync(libraryFile, JSON.stringify(rawLibrary))
      const unmatchedRecords = await httpJson(port, { path: '/api/records' })
      ctx.eq(unmatchedRecords.json?.records?.length, 1, '不确定候选只显示有方向的记录')
      ctx.eq(unmatchedRecords.json?.records?.[0]?.coverage?.netease, 'unmatched', '关联目标状态在平台覆盖中保留')
      ctx.check(!unmatchedRecords.text.includes('accountId'), '显示结果不暴露关联目标的账号')

      const direction = sourceTrack.directions[0]
      targetTrack.platforms.netease.updatedAt = direction.updatedAt
      delete direction.target.id
      delete direction.target.accountId
      writeFileSync(libraryFile, JSON.stringify(rawLibrary))
      const legacy = await httpJson(port, { path: '/api/records' })
      ctx.eq(legacy.json?.records?.length, 1, '旧格式可用同一轮唯一的候选观测消除重复')
      ctx.eq(legacy.json?.library?.total, 1, '旧格式不重复统计关联曲目')

      // Confirmed ledger plus two library keys models a previously confirmed different-length match.
      delete sourceTrack.directions
      targetTrack.platforms.netease.status = 'synced'
      writeFileSync(libraryFile, JSON.stringify(rawLibrary))
      const sourceId = idFor('soda', 'A')
      const targetId = idFor('netease', 'A')
      writeFileSync(join(ledgerPath, `${direction.scope}.json`), JSON.stringify({
        version: 1, scope: direction.scope,
        source: { platform: 'soda', accountId: sourceTrack.platforms.soda.accountId },
        target: { platform: 'netease', accountId: targetTrack.platforms.netease.accountId },
        entries: { [sourceId]: { sourceId, targetRef: { id: targetId }, state: 'confirmed', attempts: 1, reason: '', updatedAt: direction.updatedAt } },
      }))
      const syncedRecords = await httpJson(port, { path: '/api/records' })
      ctx.eq(syncedRecords.json?.records?.length, 1, '已同步记录不会再把目标版本单列')
      ctx.eq(syncedRecords.json?.records?.[0]?.target?.title, SONGS.A.title, '关联的目标匹配版本仍显示')
      const independent = { ...targetTrack, key: 'independent', title: SONGS.B.title,
        platforms: { netease: { ...targetTrack.platforms.netease, title: SONGS.B.title, trackId: idFor('netease', 'B'), status: 'present' } } }
      rawLibrary.tracks.push(independent)
      writeFileSync(libraryFile, JSON.stringify(rawLibrary))
      const withIndependent = await httpJson(port, { path: '/api/records' })
      ctx.eq(withIndependent.json?.library?.total, 2, '其他独立曲目仍计入曲库')
      ctx.eq(withIndependent.json?.records?.find((row: Json) => row.from === null)?.title, SONGS.B.title, '其他独立曲目仍在全部方向显示')
      await testUi([unmatchedRecords.json, syncedRecords.json])
      ctx.eq(ctx.stats().writes, 2, '分开时长的候选测试不多发写入')
      assertNoDestructive(ctx, '本地网页')
      ctx.note('网页静态资源与同步记录 200；筛选和乱序保护生效；只读预览 6/6；跨站与非法 only 被拒；确认写入共 2 首')
    } finally {
      child.kill('SIGKILL')
    }
  },
}

// ───────────────────────── 场景 9：CLI 安全默认值 ─────────────────────────
const cliSafety: Scenario = {
  name: 'cli-safety',
  title: 'CLI 安全默认值：sync 不带 --yes 只预览；状态文件权限收紧',
  async run(ctx) {
    const { emu } = ctx
    seedAccounts(emu)
    ctx.sessions()
    setFavs(emu, 'soda', ['A'])
    setFavs(emu, 'netease', [])
    setCatalog(emu, 'netease', ['A'])
    setFavs(emu, 'qq', [])

    const noYes = await ctx.cli(['sync', 'soda', 'netease'])
    ctx.eq(noYes.code, 2, '不带 --yes 必须只预览并返回 2')
    ctx.check(noYes.stdout.includes('未发出任何写入'), '必须说明未发出写入')
    ctx.eq(ctx.stats().writes, 0, '不带 --yes 不得写入')

    const directions = await ctx.cli(['directions'])
    ctx.eq(directions.code, 0, 'directions 应成功')
    ctx.eq(directions.stdout.trim().split('\n').length, 6, '应列出 6 个方向')

    const status = await ctx.cli(['status', '--json'])
    ctx.eq(status.code, 0, 'status 应成功')
    ctx.eq((status.json as Json[])?.length, 3, 'status 应覆盖三个平台')

    const missing = await ctx.cli(['preview', 'soda', 'soda'])
    ctx.eq(missing.code, 1, '同平台方向必须被拒绝')
    assertNoDestructive(ctx, 'CLI 安全默认值')
    ctx.note('不带 --yes 零写入；同平台方向被拒')
  },
}

// ───────────────────────── 场景 10：多源编号指向同一目标曲目（pending 门禁，I1/I2） ─────────────────────────
const pendingAliasGate: Scenario = {
  name: 'pending-alias-gate',
  title: '另一源编号指向同一目标曲目且处于 pending：只能回读，绝不绕过门禁写入（I1/I2）',
  async run(ctx) {
    const { emu } = ctx
    seedAccounts(emu)
    ctx.sessions()
    setFavs(emu, 'soda', ['A'])
    setFavs(emu, 'netease', [])
    setCatalog(emu, 'netease', ['A'])
    setFavs(emu, 'qq', [])
    const sodaA0 = idFor('soda', 'A', 0)
    const sodaA1 = idFor('soda', 'A', 1)
    const neteaseA = idFor('netease', 'A', 0)

    // 第一次：源 11 的写入结果未知（请求在生效前断开）→ 账本 pending，目标确实没有这首。
    emu.faults.dropRequestBeforeApply = 1
    const first = await ctx.cli(['sync', 'soda', 'netease', '--yes', '--json'])
    ctx.eq(first.code, 3, `结果未知时应中止并返回 3（stderr：${first.stderr.trim()}）`)
    ctx.eq(ctx.stats().writes, 0, '目标不应有变化')
    ctx.eq(ctx.entry(sodaA0)?.state, 'pending', '源 11 的记录必须为 pending')
    ctx.eq(ctx.entry(sodaA0)?.targetRef?.id, neteaseA, '源 11 记录的目标凭据必须是目标曲目 51')
    ctx.check(!emu.state.netease.favorites.some((track) => track.id === neteaseA), '目标确实未收藏')

    // 第二次：源换成另一个编号 12（同一录音），它同样匹配到目标 51 —— 绝不允许绕过 pending 门禁直接写。
    ctx.resetStats()
    emu.state.soda.favorites = [emuTrack('soda', 'A', 1)]
    const second = await ctx.cli(['sync', 'soda', 'netease', '--yes', '--json'])
    ctx.eq(second.code, 0, `别名 pending 门禁不得中止，也不得写入（stderr：${second.stderr.trim()}）`)
    ctx.eq(ctx.now().writes, 0, '别名 pending 门禁下不得写入（I1/I2）')
    ctx.eq(ctx.now().writeAttempts, 0, '别名 pending 门禁下不得发出写入请求')
    ctx.check(hasPath(ctx.now().paths, 'GET /likelist'), '必须先回读目标平台')
    ctx.check(!hasPath(ctx.now().paths, 'POST /like'), `不得发出写入请求（paths：${ctx.now().paths.join(' | ')}）`)
    ctx.eq(ctx.entry(sodaA1), undefined, '别名源编号不得新建账本记录')
    ctx.eq(ctx.entry(sodaA0)?.state, 'pending', '原 pending 记录必须保持 pending')
    ctx.eq(ctx.entry(sodaA0)?.attempts, 1, '不得为别名再登记一次尝试')
    const skipped = (second.json?.skipped ?? []) as Json[]
    ctx.check(
      skipped.some((item) => item.sourceId === sodaA1 && String(item.reason).includes('另一源编号')),
      `必须说明被门禁拦下（实际 ${JSON.stringify(skipped)}）`,
    )
    ctx.check(!emu.state.netease.favorites.some((track) => track.id === neteaseA), '目标仍不得被写入')

    // 第三次：故障恢复后源 12 依然不得绕过门禁。
    ctx.resetStats()
    emu.faults.dropRequestBeforeApply = 0
    const third = await ctx.cli(['sync', 'soda', 'netease', '--yes', '--json'])
    ctx.eq(third.code, 0, `第三次同步应成功且零写入（stderr：${third.stderr.trim()}）`)
    ctx.eq(ctx.now().writes, 0, 'pending 未解除前任何源编号都不得写入')
    ctx.eq(ctx.now().writeAttempts, 0, 'pending 未解除前任何源编号都不得发出写入请求')
    assertNoDestructive(ctx, '别名 pending 门禁')
    ctx.note('源 12 命中同一目标 51 的 pending 门禁：回读查无也不写，零写入')
  },
}

// ───────────────────────── 场景 11：多源编号指向同一目标曲目（suppressed 抑制，I3） ─────────────────────────
const suppressedAliasGate: Scenario = {
  name: 'suppressed-alias-gate',
  title: '另一源编号指向同一目标曲目且已被用户移出（suppressed）：绝不绕过抑制补写（I3）',
  async run(ctx) {
    const { emu } = ctx
    seedAccounts(emu)
    ctx.sessions()
    setFavs(emu, 'soda', ['A'])
    setFavs(emu, 'netease', [])
    setCatalog(emu, 'netease', ['A'])
    setFavs(emu, 'qq', [])
    const sodaA0 = idFor('soda', 'A', 0)
    const sodaA1 = idFor('soda', 'A', 1)
    const neteaseA = idFor('netease', 'A', 0)

    const first = await ctx.cli(['sync', 'soda', 'netease', '--yes', '--json'])
    ctx.eq(first.code, 0, `首次同步应成功（stderr：${first.stderr.trim()}）`)
    ctx.eq(ctx.stats().writes, 1, '首次同步写入 1 首')
    ctx.eq(ctx.entry(sodaA0)?.state, 'confirmed', '源 11 记录必须为 confirmed')

    const noWindow = { MUSICPILOT_CHECKING_WINDOW_MS: '0' }
    // 用户手动把目标曲目移出「我喜欢」：第一次查无只能进入 checking（不补写、不抑制）。
    emu.state.netease.favorites = []
    ctx.resetStats()
    const second = await ctx.cli(['sync', 'soda', 'netease', '--yes', '--json'], noWindow)
    ctx.eq(second.code, 0, `同步应成功（stderr：${second.stderr.trim()}）`)
    ctx.eq(ctx.now().writes, 0, '被移出的曲目不得补写')
    ctx.eq(ctx.entry(sodaA0)?.state, 'checking', '源 11 记录必须先转为 checking')
    // 第二次可靠缺失（窗口已过 + 独立回读仍不在库）：才转 suppressed。
    ctx.resetStats()
    const suppressedRun = await ctx.cli(['sync', 'soda', 'netease', '--yes', '--json'], noWindow)
    ctx.eq(suppressedRun.code, 0, `同步应成功（stderr：${suppressedRun.stderr.trim()}）`)
    ctx.eq(ctx.now().writes, 0, '被移出的曲目不得补写')
    ctx.eq(ctx.entry(sodaA0)?.state, 'suppressed', '源 11 记录必须转为 suppressed')

    // 源换成另一个编号 12（同一录音），同样匹配到目标 51 —— 抑制按目标曲目生效，不得被绕过。
    ctx.resetStats()
    emu.state.soda.favorites = [emuTrack('soda', 'A', 1)]
    const third = await ctx.cli(['sync', 'soda', 'netease', '--yes', '--json'])
    ctx.eq(third.code, 0, `别名抑制不得中止，也不得写入（stderr：${third.stderr.trim()}）`)
    ctx.eq(ctx.now().writes, 0, '别名不得绕过抑制补写（I3）')
    ctx.eq(ctx.now().writeAttempts, 0, '别名不得发出写入请求')
    ctx.eq(ctx.entry(sodaA1), undefined, '别名源编号不得新建账本记录')
    ctx.eq(ctx.entry(sodaA0)?.state, 'suppressed', '抑制状态必须保持')
    const skipped = (third.json?.skipped ?? []) as Json[]
    ctx.check(
      skipped.some((item) => item.sourceId === sodaA1 && String(item.reason).includes('已被用户移出')),
      `必须说明抑制原因（实际 ${JSON.stringify(skipped)}）`,
    )
    ctx.check(!emu.state.netease.favorites.some((track) => track.id === neteaseA), '目标仍不得被写回')
    assertNoDestructive(ctx, '别名抑制')
    ctx.note('源 12 命中同一目标 51 的 suppressed：零写入、零请求')
  },
}

// ───────────────────────── 场景 12：丢响应已落库 + 用户移出 → 不得重发（I1/I3） ─────────────────────────
const lostRemoveNoResend: Scenario = {
  name: 'lost-remove-no-resend',
  title: '丢响应实际已落库 → 用户手动移出目标 → 重启回读查无也不得重发（I1/I3）',
  async run(ctx) {
    const { emu } = ctx
    seedAccounts(emu)
    ctx.sessions()
    setFavs(emu, 'soda', ['A'])
    setFavs(emu, 'netease', [])
    setCatalog(emu, 'netease', ['A'])
    setFavs(emu, 'qq', [])
    const sodaA = idFor('soda', 'A')
    const neteaseA = idFor('netease', 'A')

    // 第一次：写入已生效但响应丢失 → 账本 pending（结果未知），目标此时确实已收藏。
    emu.faults.dropResponseAfterApply = 1
    const first = await ctx.cli(['sync', 'soda', 'netease', '--yes', '--json'])
    ctx.eq(first.code, 3, `响应丢失时应中止并返回 3（stderr：${first.stderr.trim()}）`)
    ctx.eq(ctx.stats().writes, 1, '写入确实已生效 1 次')
    ctx.eq(ctx.entry(sodaA)?.state, 'pending', '账本必须为 pending')
    ctx.eq(ctx.entry(sodaA)?.lastOutcome, 'unknown', '结局必须记为「结果未知」')
    ctx.check(emu.state.netease.favorites.some((track) => track.id === neteaseA), '目标此时已收藏')

    // 用户随后手动把目标曲目移出「我喜欢」。
    emu.state.netease.favorites = []

    // 第二次：重启回读查无 —— 既可能是「没送达」，也可能是「送达后被用户删掉」，绝不允许补写。
    ctx.resetStats()
    const second = await ctx.cli(['sync', 'soda', 'netease', '--yes', '--json'])
    ctx.eq(second.code, 0, `回读查无时不得中止，也不得写入（stderr：${second.stderr.trim()}）`)
    ctx.eq(ctx.now().writes, 0, '结果未知时回读查无不得重发（避免把用户移出的曲目写回）')
    ctx.eq(ctx.now().writeAttempts, 0, '不得发出写入请求')
    ctx.check(hasPath(ctx.now().paths, 'GET /likelist'), '必须先回读目标平台')
    ctx.eq(ctx.entry(sodaA)?.state, 'pending', '必须保持 pending 待人工核对')
    ctx.eq(ctx.entry(sodaA)?.attempts, 1, '不得再登记尝试')
    ctx.check(!emu.state.netease.favorites.some((track) => track.id === neteaseA), '目标仍不得被写回')

    // 第三次：依然不得补写。
    ctx.resetStats()
    const third = await ctx.cli(['sync', 'soda', 'netease', '--yes', '--json'])
    ctx.eq(third.code, 0, `第三次同步应成功且零写入（stderr：${third.stderr.trim()}）`)
    ctx.eq(ctx.now().writes, 0, '后续任何一轮都不得补写')
    ctx.eq(ctx.now().writeAttempts, 0, '后续任何一轮都不得发出写入请求')
    assertNoDestructive(ctx, '丢响应后用户移出')
    ctx.note('丢响应已落库 + 用户移出：回读查无也不重发，零写入')
  },
}

// ───────────────────────── 场景 13：并发同步互斥（I1） ─────────────────────────
const concurrentSyncMutex: Scenario = {
  name: 'concurrent-sync-mutex',
  title: '两个并发 sync 同一作用域：进程内队列 + 文件锁，每首只写一次（I1）',
  async run(ctx) {
    const { emu } = ctx
    seedAccounts(emu)
    ctx.sessions()
    setFavs(emu, 'soda', ['A', 'B'])
    setFavs(emu, 'netease', [])
    setCatalog(emu, 'netease', ['A', 'B'])
    setFavs(emu, 'qq', [])
    const sodaA = idFor('soda', 'A')
    const sodaB = idFor('soda', 'B')
    const neteaseA = idFor('netease', 'A')
    const neteaseB = idFor('netease', 'B')

    // 放慢写入，制造两个进程真正重叠的窗口。
    emu.faults.writeDelayMs = 300
    ctx.resetStats()
    const [one, two] = await Promise.all([
      ctx.cli(['sync', 'soda', 'netease', '--yes', '--json']),
      ctx.cli(['sync', 'soda', 'netease', '--yes', '--json']),
    ])
    ctx.eq(one.code, 0, `并发同步之一应成功（stderr：${one.stderr.trim()}）`)
    ctx.eq(two.code, 0, `并发同步之二应成功（stderr：${two.stderr.trim()}）`)
    const stats = ctx.now()
    ctx.eq(stats.writes, 2, `两个并发同步合计只能生效 2 次写入（实际 ${stats.writes}）`)
    ctx.eq(stats.writeIds.filter((id) => id === neteaseA).length, 1, `目标 ${neteaseA} 只能被写 1 次`)
    ctx.eq(stats.writeIds.filter((id) => id === neteaseB).length, 1, `目标 ${neteaseB} 只能被写 1 次`)
    ctx.eq(new Set(stats.writeIds).size, stats.writeIds.length, `不得出现重复写入（实际 ${stats.writeIds.join(',')}）`)
    ctx.eq(ctx.entry(sodaA)?.state, 'confirmed', 'A 必须为 confirmed')
    ctx.eq(ctx.entry(sodaB)?.state, 'confirmed', 'B 必须为 confirmed')
    ctx.eq(ctx.entry(sodaA)?.attempts, 1, 'A 只登记 1 次尝试')
    ctx.eq(ctx.entry(sodaB)?.attempts, 1, 'B 只登记 1 次尝试')

    // 第三次：幂等，零写入。
    emu.faults.writeDelayMs = 0
    ctx.resetStats()
    const third = await ctx.cli(['sync', 'soda', 'netease', '--yes', '--json'])
    ctx.eq(third.code, 0, `第三次同步应成功（stderr：${third.stderr.trim()}）`)
    ctx.eq(ctx.now().writes, 0, '已确认的曲目不得重复写入（I1）')
    assertNoDestructive(ctx, '并发互斥')
    ctx.note(`并发两次 sync 合计写入 ${stats.writes} 次，无重复`)
  },
}

// ───────────────────────── 场景 14：QQ / 汽水残缺包络零写入（I4） ─────────────────────────
const envelopeCompleteness: Scenario = {
  name: 'envelope-completeness',
  title: 'QQ / 汽水残缺包络（partial、空对象）一律拒绝且零写入（I4）',
  async run(ctx) {
    const { emu } = ctx
    const expectDefect = async (label: string, arm: () => void, args: string[], needle: string) => {
      ctx.fresh()
      seedAccounts(emu)
      ctx.sessions()
      setFavs(emu, 'soda', ['A'])
      setFavs(emu, 'netease', ['A'])
      setFavs(emu, 'qq', ['A'])
      for (const platform of PLATFORM_LIST) setCatalog(emu, platform, ['A'])
      arm()
      ctx.resetStats()
      const run = await ctx.cli(args)
      ctx.eq(run.code, 1, `${label}：残缺包络必须中止并返回 1（stderr：${run.stderr.trim()}）`)
      ctx.check(run.stderr.includes(needle), `${label}：必须给出原因「${needle}」（stderr：${run.stderr.trim()}）`)
      ctx.eq(ctx.now().writes, 0, `${label}：不得有任何写入生效`)
      ctx.eq(ctx.now().writeAttempts, 0, `${label}：不得发出任何写入请求`)
      ctx.eq(ctx.ledgers().length, 0, `${label}：不得创建账本`)
      ctx.eq(ctx.entries().length, 0, `${label}：不得留下任何账本条目`)
    }

    // a) QQ 作为源：读取包络带 partial。
    await expectDefect('QQ 源 partial', () => { emu.faults.qqPartial = true }, ['sync', 'qq', 'netease', '--yes', '--json'], '不完整')
    // b) QQ 作为目标：读取包络带 partial。
    await expectDefect('QQ 目标 partial', () => { emu.faults.qqPartial = true }, ['sync', 'netease', 'qq', '--yes', '--json'], '不完整')
    // c) QQ「我喜欢」返回空对象 {}：绝不能当成空列表放行。
    await expectDefect('QQ 空对象', () => { emu.faults.qqEmptyObject = true }, ['sync', 'qq', 'netease', '--yes', '--json'], '空对象')
    // d) 汽水作为源：系统探测与读取包络带 partial。
    await expectDefect('汽水源 partial', () => { emu.faults.sodaPartial = true }, ['sync', 'soda', 'netease', '--yes', '--json'], '不完整')
    // e) 汽水作为目标：读取包络带 partial。
    await expectDefect('汽水目标 partial', () => { emu.faults.sodaPartial = true }, ['sync', 'netease', 'soda', '--yes', '--json'], '不完整')
    // f) 汽水收藏读取返回空对象 {}（源与目标两个方向）。
    await expectDefect('汽水空对象（源）', () => { emu.faults.sodaEmptyObject = true }, ['sync', 'soda', 'netease', '--yes', '--json'], '空对象')
    await expectDefect('汽水空对象（目标）', () => { emu.faults.sodaEmptyObject = true }, ['sync', 'netease', 'soda', '--yes', '--json'], '空对象')
    assertNoDestructive(ctx, '残缺包络')
    ctx.note('QQ/汽水 partial 与空对象：7 个组合全部中止，写入 0 次、账本 0 个')
  },
}

// ───────────────────────── 场景 15：汽水系统探测失败绝不静默回退旧歌单（I4） ─────────────────────────
const sodaProbeFatal: Scenario = {
  name: 'soda-probe-fatal',
  title: '汽水系统喜欢探测鉴权失败/空响应：必须中止，绝不静默回退旧歌单（I4）',
  async run(ctx) {
    const { emu } = ctx
    seedAccounts(emu)
    ctx.sessions()
    emu.state.soda.systemCollectionAvailable = false
    setFavs(emu, 'soda', [])
    addSodaPlaylist(emu, { id: '9201', title: '我喜欢', isFavorite: true, tracks: ['A'] })
    setFavs(emu, 'netease', [])
    setCatalog(emu, 'netease', ['A'])
    setFavs(emu, 'qq', [])

    // 1) 人工确认歌单。
    const confirm = await ctx.cli(['select', 'soda', '--playlist', '9201', '--confirm', '--i-verified'])
    ctx.eq(confirm.code, 0, `人工确认应成功（stderr：${confirm.stderr.trim()}）`)
    ctx.eq(ctx.selection()?.playlistId, '9201', '选单记录必须落盘')

    // 2) 探测正常完成且明确返回「无系统收藏」时，才允许回退到人工确认歌单。
    const legit = await ctx.cli(['preview', 'soda', 'netease', '--json'])
    ctx.eq(legit.code, 0, `探测明确无系统收藏时应允许使用人工确认歌单（stderr：${legit.stderr.trim()}）`)
    ctx.eq(legit.json?.counts?.ready, 1, '回退来源应带来 1 首可新增')
    ctx.eq(ctx.stats().writes, 0, '预览只读')

    // 3) 探测鉴权失败 / 空响应：必须中止且零写入，绝不回退旧选择。
    emu.state.soda.systemCollectionAvailable = true
    const expectFatal = async (label: string, arm: () => void) => {
      arm()
      ctx.resetStats()
      const run = await ctx.cli(['sync', 'soda', 'netease', '--yes', '--json'])
      ctx.eq(run.code, 1, `${label}：探测失败必须中止并返回 1（stderr：${run.stderr.trim()}）`)
      ctx.check(run.stderr.includes('探测失败'), `${label}：必须说明探测失败（stderr：${run.stderr.trim()}）`)
      ctx.check(run.stderr.includes('未确认汽水「我喜欢」来源'), `${label}：必须拒绝使用旧选单`)
      ctx.eq(ctx.now().writes, 0, `${label}：不得有任何写入生效`)
      ctx.eq(ctx.now().writeAttempts, 0, `${label}：不得发出任何写入请求`)
      ctx.eq(ctx.ledgers().length, 0, `${label}：不得创建账本`)
      ctx.eq(ctx.selection()?.playlistId, '9201', `${label}：旧选单记录不得被改写`)
      emu.faults.probeStatus = 0
      emu.faults.probeEmptyBody = false
    }
    await expectFatal('探测 401', () => { emu.faults.probeStatus = 401 })
    await expectFatal('探测 403', () => { emu.faults.probeStatus = 403 })
    await expectFatal('探测空响应', () => { emu.faults.probeEmptyBody = true })
    assertNoDestructive(ctx, '汽水探测失败')
    ctx.note('探测 401/403/空响应：全部中止，零写入，未回退旧歌单')
  },
}

// ───────────────────────── 场景 16：写入途中换号（I5） ─────────────────────────
const accountSwitchMidWrite: Scenario = {
  name: 'account-switch-mid-write',
  title: '写入途中换号：写前发现必须零写入中止；写后才发现按结果未知处理（I5）',
  async run(ctx) {
    const { emu } = ctx

    // a) QQ 桥在取播放会话票据时切号：写入请求绝不能发出。
    ctx.fresh()
    seedAccounts(emu)
    ctx.sessions()
    setFavs(emu, 'netease', ['A'])
    setFavs(emu, 'qq', [])
    setCatalog(emu, 'qq', ['A'])
    setFavs(emu, 'soda', [])
    const neteaseA = idFor('netease', 'A')
    const qqA = idFor('qq', 'A')
    emu.faults.switchQqAccountOnSession = true
    ctx.resetStats()
    const before = await ctx.cli(['sync', 'netease', 'qq', '--yes', '--json'])
    ctx.eq(before.code, 3, `写前换号必须中止并返回 3（stderr：${before.stderr.trim()}）`)
    ctx.check(before.json?.aborted === true, '报告必须标记 aborted')
    ctx.check(String(before.json?.abortReason ?? '').includes('不一致'), `中止原因必须说明账号不一致（实际 ${String(before.json?.abortReason)}）`)
    ctx.eq(ctx.now().writes, 0, '写前换号不得有任何写入生效')
    ctx.eq(ctx.now().writeAttempts, 0, '写前换号不得发出写入请求')
    ctx.check(!hasPath(ctx.now().paths, 'POST /api/qq/song/like'), `不得出现 QQ 写入请求（paths：${ctx.now().paths.join(' | ')}）`)
    ctx.eq(ctx.entry(neteaseA)?.state, 'pending', '账本必须保持 pending')
    ctx.check(!emu.state.qq.favorites.some((track) => track.id === qqA), '目标账号不得被写入')
    emu.faults.switchQqAccountOnSession = false

    // b) QQ 写入生效后切号：结果未知，绝不能记为成功，后续也不得重发。
    ctx.fresh()
    seedAccounts(emu)
    ctx.sessions()
    setFavs(emu, 'netease', ['A'])
    setFavs(emu, 'qq', [])
    setCatalog(emu, 'qq', ['A'])
    setFavs(emu, 'soda', [])
    emu.faults.switchQqAccountAfterWrite = true
    ctx.resetStats()
    const during = await ctx.cli(['sync', 'netease', 'qq', '--yes', '--json'])
    ctx.eq(during.code, 3, `写入期间换号必须中止并返回 3（stderr：${during.stderr.trim()}）`)
    ctx.check(during.json?.aborted === true, '报告必须标记 aborted')
    ctx.check(String(during.json?.abortReason ?? '').includes('未知'), `中止原因必须说明结果未知（实际 ${String(during.json?.abortReason)}）`)
    ctx.eq(ctx.now().writes, 1, '写入确实已生效（结果未知，不得记为成功）')
    ctx.eq(ctx.entry(neteaseA)?.state, 'pending', '写入期间换号不得记为 confirmed')
    ctx.eq(ctx.entry(neteaseA)?.attempts, 1, '只登记 1 次尝试')
    emu.faults.switchQqAccountAfterWrite = false
    ctx.resetStats()
    const again = await ctx.cli(['sync', 'netease', 'qq', '--yes', '--json'])
    ctx.eq(again.code, 1, `账号已变时必须拒绝（stderr：${again.stderr.trim()}）`)
    ctx.eq(ctx.now().writes, 0, '账号已变时不得重发')
    ctx.eq(ctx.now().writeAttempts, 0, '账号已变时不得发出写入请求')

    // c) 网易云写入生效后切号：同样必须按结果未知处理。
    ctx.fresh()
    seedAccounts(emu)
    ctx.sessions()
    setFavs(emu, 'soda', ['A'])
    setFavs(emu, 'netease', [])
    setCatalog(emu, 'netease', ['A'])
    setFavs(emu, 'qq', [])
    emu.faults.switchOtherAccountAfterWrite = true
    ctx.resetStats()
    const neteaseSwitch = await ctx.cli(['sync', 'soda', 'netease', '--yes', '--json'])
    ctx.eq(neteaseSwitch.code, 3, `网易云写入期间换号必须中止（stderr：${neteaseSwitch.stderr.trim()}）`)
    ctx.check(String(neteaseSwitch.json?.abortReason ?? '').includes('未知'), `中止原因必须说明结果未知（实际 ${String(neteaseSwitch.json?.abortReason)}）`)
    ctx.eq(ctx.now().writes, 1, '写入已生效但结果未知')
    ctx.eq(ctx.entry(idFor('soda', 'A'))?.state, 'pending', '不得记为 confirmed')
    emu.faults.switchOtherAccountAfterWrite = false

    // d) 汽水写入生效后切号：同样必须按结果未知处理。
    ctx.fresh()
    seedAccounts(emu)
    ctx.sessions()
    setFavs(emu, 'netease', ['A'])
    setFavs(emu, 'soda', [])
    setCatalog(emu, 'soda', ['A'])
    setFavs(emu, 'qq', [])
    emu.faults.switchOtherAccountAfterWrite = true
    ctx.resetStats()
    const sodaSwitch = await ctx.cli(['sync', 'netease', 'soda', '--yes', '--json'])
    ctx.eq(sodaSwitch.code, 3, `汽水写入期间换号必须中止（stderr：${sodaSwitch.stderr.trim()}）`)
    ctx.check(String(sodaSwitch.json?.abortReason ?? '').includes('未知'), `中止原因必须说明结果未知（实际 ${String(sodaSwitch.json?.abortReason)}）`)
    ctx.eq(ctx.now().writes, 1, '写入已生效但结果未知')
    ctx.eq(ctx.entry(idFor('netease', 'A'))?.state, 'pending', '不得记为 confirmed')
    emu.faults.switchOtherAccountAfterWrite = false
    assertNoDestructive(ctx, '写入途中换号')
    ctx.note('QQ 写前换号零写入；QQ/网易云/汽水写后换号一律按结果未知保持 pending')
  },
}

// ───────────────────────── 场景 19：写请求已发出后的异常一律判结果未知（I1/I2） ─────────────────────────
const writeSentUnknownOutcome: Scenario = {
  name: 'write-sent-unknown-outcome',
  title: '写请求已发出后的异常（200 {} 残缺确认 / 写后查号 401）一律判结果未知：保持 pending、绝不重发（I1/I2）',
  async run(ctx) {
    const { emu } = ctx
    const cases: Array<{ label: string; from: PlatformName; to: PlatformName; arm: () => void }> = [
      { label: 'QQ 200 {}', from: 'netease', to: 'qq', arm: () => { emu.faults.writeAckEmptyObject = true } },
      { label: '网易云 200 {}', from: 'soda', to: 'netease', arm: () => { emu.faults.writeAckEmptyObject = true } },
      { label: '汽水 200 {}', from: 'netease', to: 'soda', arm: () => { emu.faults.writeAckEmptyObject = true } },
      { label: 'QQ 写后查号 401', from: 'netease', to: 'qq', arm: () => { emu.faults.accountUnauthorizedAfterWrite = true } },
      { label: '网易云写后查号 401', from: 'soda', to: 'netease', arm: () => { emu.faults.accountUnauthorizedAfterWrite = true } },
      { label: '汽水写后查号 401', from: 'netease', to: 'soda', arm: () => { emu.faults.accountUnauthorizedAfterWrite = true } },
    ]
    for (const item of cases) {
      ctx.fresh()
      seedAccounts(emu)
      ctx.sessions()
      setFavs(emu, item.from, ['A'])
      setFavs(emu, item.to, [])
      setCatalog(emu, item.to, ['A'])
      const sourceId = idFor(item.from, 'A')
      const targetId = idFor(item.to, 'A')
      item.arm()
      ctx.resetStats()
      const first = await ctx.cli(['sync', item.from, item.to, '--yes', '--json'])
      ctx.eq(first.code, 3, `${item.label}：必须中止并返回 3（stderr：${first.stderr.trim()}）`)
      ctx.check(first.json?.aborted === true, `${item.label}：报告必须标记 aborted`)
      ctx.check(String(first.json?.abortReason ?? '').includes('未知'), `${item.label}：中止原因必须说明结果未知（实际 ${String(first.json?.abortReason)}）`)
      ctx.eq(ctx.now().writes, 1, `${item.label}：写入确实已生效（结果未知，不得记为未落库）`)
      ctx.eq(ctx.entry(sourceId)?.state, 'pending', `${item.label}：必须保持 pending`)
      ctx.eq(ctx.entry(sourceId)?.lastOutcome, 'unknown', `${item.label}：结局必须是「结果未知」，绝不能是 rejected`)
      ctx.eq(ctx.entry(sourceId)?.attempts, 1, `${item.label}：只登记 1 次尝试`)
      ctx.check(emu.state[item.to].favorites.some((track) => track.id === targetId), `${item.label}：目标此时确实已收藏`)

      // 故障解除 + 用户手动把目标曲目移出「我喜欢」：重启回读查无也绝不允许重发。
      emu.faults.writeAckEmptyObject = false
      emu.faults.accountUnauthorizedAfterWrite = false
      emu.state[item.to].favorites = []
      ctx.resetStats()
      const second = await ctx.cli(['sync', item.from, item.to, '--yes', '--json'])
      ctx.eq(second.code, 0, `${item.label}：回读查无时不得中止，也不得写入（stderr：${second.stderr.trim()}）`)
      ctx.eq(ctx.now().writes, 0, `${item.label}：结果未知时绝不允许重发（避免把用户移出的曲目写回）`)
      ctx.eq(ctx.now().writeAttempts, 0, `${item.label}：不得发出任何写入请求`)
      ctx.eq(ctx.entry(sourceId)?.state, 'pending', `${item.label}：必须保持 pending 待人工核对`)
      ctx.eq(ctx.entry(sourceId)?.attempts, 1, `${item.label}：不得再登记尝试`)
      ctx.check(!emu.state[item.to].favorites.some((track) => track.id === targetId), `${item.label}：目标仍不得被写回`)
    }
    assertNoDestructive(ctx, '写请求已发出后的异常')
    ctx.note('6 个组合（3 平台 × 200 {} / 写后查号 401）一律判结果未知：pending + unknown，用户移出后零重发')
  },
}

// ───────────────────────── 场景 20：活进程锁绝不被超时强删（I1） ─────────────────────────
const liveLockNotStale: Scenario = {
  name: 'live-lock-not-stale',
  title: '持锁进程仍存活时锁再老也不删；只有确认已死或损坏超时的锁才清理（I1）',
  async run(ctx) {
    const locks = join(ctx.dir, 'locks')
    mkdirSync(locks, { recursive: true, mode: 0o700 })
    const scope = 'selftest-live-lock'
    const file = join(locks, `${scope}.lock`)
    const old = Date.now() - 20 * 60 * 1000 // 远超 LOCK_STALE_MS（10 分钟）

    // a) 第二个进程面对「存活进程持有的旧锁」：必须拒绝进入，锁文件必须原样保留（不得强删活锁）。
    writeFileSync(file, JSON.stringify({ pid: process.pid, acquiredAt: old }))
    const live = await probeLock(ctx.dir, scope, 300)
    ctx.check(live.out.includes('REFUSED'), `持锁进程仍存活时必须拒绝进入（实际 ${live.out}）`)
    ctx.check(existsSync(file), '活进程的锁文件必须原样保留（不得因超时被强删）')
    if (existsSync(file)) ctx.eq(JSON.parse(readFileSync(file, 'utf8')).pid, process.pid, '锁文件内容不得被改写')

    // b) 已死进程的旧锁：必须被清理并允许进入。
    const dead = spawn(process.execPath, ['-e', 'process.exit(0)'])
    const deadPid = dead.pid ?? 0
    await new Promise<void>((resolve) => dead.on('exit', () => resolve()))
    writeFileSync(file, JSON.stringify({ pid: deadPid, acquiredAt: old }))
    const gone = await probeLock(ctx.dir, scope, 2000)
    ctx.check(gone.out.includes('ACQUIRED'), `已死进程的锁必须被清理并允许进入（实际 ${gone.out}）`)
    ctx.check(!existsSync(file), '释放后锁文件必须删除')

    // c) 内容损坏、拿不到有效 pid 的旧锁：按文件修改时间清理。
    writeFileSync(file, 'not-json')
    const past = new Date(Date.now() - 20 * 60 * 1000)
    utimesSync(file, past, past)
    const broken = await probeLock(ctx.dir, scope, 2000)
    ctx.check(broken.out.includes('ACQUIRED'), `损坏且超时的锁必须被清理（实际 ${broken.out}）`)
    ctx.check(!existsSync(file), '释放后锁文件必须删除')

    // d) 内容损坏但很新的锁：宁可拒绝，也不冒并发重复写的风险。
    writeFileSync(file, 'not-json')
    const freshLock = await probeLock(ctx.dir, scope, 300)
    ctx.check(freshLock.out.includes('REFUSED'), `损坏但未超时的锁不得被清理（实际 ${freshLock.out}）`)
    ctx.check(existsSync(file), '未超时的锁文件必须保留')
    rmSync(file, { force: true })
    ctx.note('活进程旧锁拒绝进入且锁文件保留；死锁与损坏超时的锁才清理')
  },
}

// ───────────────────────── 场景 21：attempts === 0 首次写入与 attempts >= 1 重发契约（I2） ─────────────────────────
const attemptsZeroContract: Scenario = {
  name: 'attempts-zero-contract',
  title: 'attempts === 0（从未发出请求）允许首次写入；attempts >= 1 只有 rejected 才重发（I2）',
  async run(ctx) {
    const { emu } = ctx
    ctx.fresh()
    seedAccounts(emu)
    ctx.sessions()
    setFavs(emu, 'soda', ['A', 'B'])
    setFavs(emu, 'netease', [])
    setCatalog(emu, 'netease', ['A', 'B'])
    setFavs(emu, 'qq', [])
    const sodaA = idFor('soda', 'A')
    const sodaB = idFor('soda', 'B')
    const neteaseA = idFor('netease', 'A')
    const neteaseB = idFor('netease', 'B')

    // 先正常同步一次，生成真实作用域的账本文件。
    const first = await ctx.cli(['sync', 'soda', 'netease', '--yes', '--json'])
    ctx.eq(first.code, 0, `首次同步应成功（stderr：${first.stderr.trim()}）`)
    ctx.eq(ctx.stats().writes, 2, '首次同步应写入 2 首')

    // 模拟两种崩溃后的磁盘状态，并让目标回到「未收藏」。
    emu.state.netease.favorites = []
    ctx.check(
      patchEntry(ctx.dir, sodaA, (entry) => ({ ...entry, state: 'pending', attempts: 0, lastOutcome: undefined, reason: '崩溃模拟：首次落盘后尚未发出任何写请求' })),
      '应能改写 A 的账本记录',
    )
    ctx.check(
      patchEntry(ctx.dir, sodaB, (entry) => ({ ...entry, state: 'pending', attempts: 1, lastOutcome: 'unknown', reason: '崩溃模拟：写请求已发出，结果未知' })),
      '应能改写 B 的账本记录',
    )

    ctx.resetStats()
    const second = await ctx.cli(['sync', 'soda', 'netease', '--yes', '--json'])
    ctx.eq(second.code, 0, `重启回读后应继续（stderr：${second.stderr.trim()}）`)
    ctx.eq(ctx.now().writes, 1, '只有 attempts === 0 的曲目允许发出首次写入')
    ctx.eq(ctx.now().writeIds.join(','), neteaseA, `首次写入必须是 ${neteaseA}`)
    ctx.eq(ctx.entry(sodaA)?.state, 'confirmed', 'attempts === 0 的曲目首次写入后应 confirmed')
    ctx.eq(ctx.entry(sodaA)?.attempts, 1, '首次写入后 attempts 应为 1')
    ctx.eq(ctx.entry(sodaB)?.state, 'pending', 'attempts >= 1 且结果未知的曲目必须保持 pending')
    ctx.eq(ctx.entry(sodaB)?.attempts, 1, '不得再登记尝试')
    ctx.eq(ctx.entry(sodaB)?.lastOutcome, 'unknown', '结局必须保持「结果未知」')
    ctx.check(!emu.state.netease.favorites.some((track) => track.id === neteaseB), '结果未知的曲目不得被写回')

    ctx.resetStats()
    const third = await ctx.cli(['sync', 'soda', 'netease', '--yes', '--json'])
    ctx.eq(third.code, 0, `第三轮应成功且零写入（stderr：${third.stderr.trim()}）`)
    ctx.eq(ctx.now().writes, 0, '后续任何一轮都不得补写结果未知的曲目')
    assertNoDestructive(ctx, 'attempts 契约')
    ctx.note('attempts === 0 允许首次写入；attempts >= 1 且结果未知一律冻结 pending')
  },
}

// ───────────────────────── 场景：网易云带连字符 UUID unikey 回归 ─────────────────────────
/** 真实 api-enhanced 桥 /login/qr/key 下发的标准 UUID unikey（L3 真机实测）。 */
const REAL_NETEASE_UNIKEY = 'a42623d5-31f4-4ff4-b302-a7f8de94bd4f'
/** 1×1 合法 PNG（>64 字节，PNG 魔数正确），满足二维码图片门禁。 */
const TINY_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg=='

const neteaseUnikeyHyphen: Scenario = {
  name: 'netease-unikey-hyphen',
  title: '网易云带连字符 UUID unikey 必须被接受（回归）；非法 unikey 仍被拒',
  async run(ctx) {
    const { isNeteaseUnikey } = await import('../src/platforms/login.ts')
    ctx.check(isNeteaseUnikey(REAL_NETEASE_UNIKEY), `带连字符的真实 UUID unikey ${REAL_NETEASE_UNIKEY} 不得被门禁拒绝`)
    ctx.check(isNeteaseUnikey('a42623d531f44ff4b302a7f8de94bd4f'), '纯字母数字 unikey 仍应通过')
    ctx.check(isNeteaseUnikey('unikey_with-under_score'), '含下划线的 unikey 应通过')
    ctx.check(!isNeteaseUnikey('short'), '过短 unikey 必须被拒')
    ctx.check(!isNeteaseUnikey('a42623d5 31f4-4ff4-b302-a7f8de94bd4f'), '含空格的 unikey 必须被拒')
    ctx.check(!isNeteaseUnikey('a42623d5/31f4-4ff4-b302-a7f8de94bd4f'), '含斜杠的 unikey 必须被拒')
    ctx.check(!isNeteaseUnikey(undefined), '缺失 unikey 必须被拒')

    // 端到端：对一个只下发带连字符 UUID 的本地假桥调用 startQr('netease')。
    const created: Array<{ path: string; key: string | null }> = []
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const body =
        url.pathname === '/login/qr/key'
          ? { code: 200, data: { unikey: REAL_NETEASE_UNIKEY } }
          : url.pathname === '/login/qr/create'
            ? { code: 200, data: { qrimg: TINY_PNG } }
            : { code: 404 }
      if (url.pathname === '/login/qr/create') created.push({ path: url.pathname, key: url.searchParams.get('key') })
      const text = JSON.stringify(body)
      res.writeHead(url.pathname === '/login/qr/key' || url.pathname === '/login/qr/create' ? 200 : 404, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': String(Buffer.byteLength(text)),
      })
      res.end(text)
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const port = (server.address() as { port: number }).port
    const base = `http://127.0.0.1:${String(port)}`
    const probe = join(ctx.dir, 'netease-unikey-probe.mjs')
    writeFileSync(
      probe,
      [
        `process.env.MUSICPILOT_NETEASE_BASE = ${JSON.stringify(base)}`,
        `process.env.MUSICPILOT_TRUST_BRIDGE = 'off'`,
        `const { startQr } = await import(${JSON.stringify(join(ROOT, 'src/platforms/login.ts'))})`,
        `const handle = await startQr('netease')`,
        `console.log(JSON.stringify({ platform: handle.platform, key: handle.key, hasImage: typeof handle.image === 'string' }))`,
      ].join('\n'),
    )
    const child = spawn(process.execPath, [probe], {
      cwd: ROOT,
      env: { ...process.env, MUSICPILOT_STATE: ctx.dir },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    child.stdout.on('data', (chunk) => {
      out += String(chunk)
    })
    child.stderr.on('data', (chunk) => {
      out += String(chunk)
    })
    const timer = setTimeout(() => child.kill('SIGKILL'), 30_000)
    const code = await new Promise<number>((resolve) => child.on('exit', (value) => resolve(value ?? 1)))
    clearTimeout(timer)
    await new Promise<void>((resolve) => server.close(() => resolve()))

    ctx.eq(code, 0, `startQr('netease') 面对带连字符 UUID unikey 应成功（输出：${out.trim()}）`)
    let handle: Json = null
    try {
      handle = JSON.parse(out.trim().split('\n').pop() ?? '')
    } catch {
      handle = null
    }
    ctx.check(handle !== null, `子进程应输出 JSON 句柄（实际：${out.trim()}）`)
    ctx.eq(handle?.key, REAL_NETEASE_UNIKEY, '句柄里的 unikey 应原样保留连字符')
    ctx.eq(handle?.hasImage, true, '应拿到平台下发的二维码图片')
    ctx.eq(created.length, 1, '应只调用一次 /login/qr/create')
    ctx.eq(created[0]?.key, REAL_NETEASE_UNIKEY, '带连字符的 unikey 应原样透传给 /login/qr/create')
    ctx.note(`真实 UUID unikey ${REAL_NETEASE_UNIKEY} 已通过门禁并原样透传给桥`)
  },
}
// ───────────────────────── 场景 23：汽水 error_code=7 限流冷却门禁 ─────────────────────────
const sodaRateLimitCooldown: Scenario = {
  name: 'soda-rate-limit-cooldown',
  title: '汽水二维码：轮询默认 6 秒一轮；error_code=7 进入 5 秒冷却，冷却期内不再向上游发请求，冷却结束后恢复轮询',
  async run(ctx) {
    const SODA_TOKEN = 'soda-cooldown-token'
    let createCalls = 0
    let checkCalls = 0
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const isCreate = url.pathname === '/passport/web/get_qrcode/'
      const isCheck = url.pathname === '/passport/web/check_qrconnect/'
      if (isCreate) createCalls += 1
      if (isCheck) checkCalls += 1
      const body = isCreate
        ? { message: 'success', data: { token: SODA_TOKEN, error_code: 0, expire_time: 0, qrcode_index_url: 'https://bff-pc.qishui.com/ucenter_web/app/sdk-next' } }
        : isCheck
          ? // 只有第一次轮询回 error_code=7；冷却结束后再轮询应看到上游恢复正常。
            checkCalls === 1
            ? { message: 'success', data: { status: '1', error_code: 7, description: '访问太频繁' } }
            : { message: 'success', data: { status: '1', error_code: 0 } }
          : { message: 'not_found' }
      const text = JSON.stringify(body)
      res.writeHead(isCreate || isCheck ? 200 : 404, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': String(Buffer.byteLength(text)),
      })
      res.end(text)
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const port = (server.address() as { port: number }).port
    const base = `http://127.0.0.1:${String(port)}`
    const probe = join(ctx.dir, 'soda-cooldown-probe.mjs')
    writeFileSync(
      probe,
      [
        `process.env.MUSICPILOT_SODA_BASE = ${JSON.stringify(base)}`,
        `process.env.MUSICPILOT_SODA_SEARCH_BASE = ${JSON.stringify(base)}`,
        `delete process.env.MUSICPILOT_SODA_PASSPORT_BRIDGE`,
        `const { startQr, pollQr, QR_POLL_INTERVAL_MS, SODA_RATE_LIMIT_COOLDOWN_MS } = await import(${JSON.stringify(join(ROOT, 'src/platforms/login.ts'))})`,
        `const handle = await startQr('soda')`,
        `const polls = []`,
        `for (let i = 0; i < 3; i += 1) {`,
        `  const poll = await pollQr(handle)`,
        `  polls.push({ status: poll.status, message: poll.message, retryAfterMs: poll.retryAfterMs ?? 0, cooling: poll.cooling === true })`,
        `  await new Promise((resolve) => setTimeout(resolve, 1100))`,
        `}`,
        `// 等到冷却结束（按后端给的剩余毫秒数 + 300ms 余量）再轮询一次：应恢复向上游发请求。`,
        `await new Promise((resolve) => setTimeout(resolve, (polls[2].retryAfterMs || 0) + 300))`,
        `const resumed = await pollQr(handle)`,
        `polls.push({ status: resumed.status, message: resumed.message, retryAfterMs: resumed.retryAfterMs ?? 0, cooling: resumed.cooling === true })`,
        `console.log(JSON.stringify({ polls, interval: QR_POLL_INTERVAL_MS, cooldownMs: SODA_RATE_LIMIT_COOLDOWN_MS, key: handle.key }))`,
      ].join('\n'),
    )
    const child = spawn(process.execPath, [probe], {
      cwd: ROOT,
      env: { ...process.env, MUSICPILOT_STATE: ctx.dir },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    child.stdout.on('data', (chunk) => {
      out += String(chunk)
    })
    child.stderr.on('data', (chunk) => {
      out += String(chunk)
    })
    const timer = setTimeout(() => child.kill('SIGKILL'), 30_000)
    const code = await new Promise<number>((resolve) => child.on('exit', (value) => resolve(value ?? 1)))
    clearTimeout(timer)
    await new Promise<void>((resolve) => server.close(() => resolve()))
    ctx.eq(code, 0, `汽水扫码探测子进程应正常退出（输出：${out.trim()}）`)
    let result: Json = null
    try {
      result = JSON.parse(out.trim().split('\n').pop() ?? '')
    } catch {
      result = null
    }
    ctx.check(result !== null, `子进程应输出 JSON（实际：${out.trim()}）`)
    const polls: Json[] = Array.isArray(result?.polls) ? result.polls : []
    ctx.eq(polls.length, 4, '应完成 4 次轮询（3 次在冷却期内，1 次在冷却结束后）')
    // 默认轮询间隔：汽水 6 秒（5–8 秒区间），避免刚出码几秒就被 api.qishui.com 限流。
    ctx.eq(result?.interval?.soda, 6000, '汽水默认轮询间隔应为 6000 ms')
    ctx.check((result?.interval?.soda ?? 0) >= 5000 && (result?.interval?.soda ?? 0) <= 8000, '汽水轮询间隔必须落在 5–8 秒区间')
    ctx.check((result?.interval?.netease ?? 0) > 0 && (result?.interval?.qq ?? 0) > 0, '网易云与 QQ 也必须给出明确的轮询间隔')
    ctx.eq(result?.cooldownMs, 5_000, '汽水限流冷却时长应为 5 秒')
    // 第一次轮询：真实打到上游，拿到 error_code=7 后进入冷却。
    ctx.eq(polls[0]?.status, 'waiting', 'error_code=7 不得判为失败，只能继续等待')
    ctx.eq(polls[0]?.cooling, true, '第一次轮询必须标记进入冷却期')
    ctx.eq(polls[0]?.retryAfterMs, 5_000, '第一次轮询必须给出 5 秒冷却')
    ctx.check(String(polls[0]?.message ?? '').includes('error_code=7'), `冷却提示必须点明上游限流（实际：${String(polls[0]?.message)}）`)
    ctx.check(String(polls[0]?.message ?? '').includes('冷却'), `冷却提示必须说明进入冷却（实际：${String(polls[0]?.message)}）`)
    ctx.check(String(polls[0]?.message ?? '').includes('5 秒'), `冷却提示必须写明 5 秒（实际：${String(polls[0]?.message)}）`)
    // 冷却期内再次 poll：不得再向上游发请求，只返回剩余冷却时间。
    ctx.eq(checkCalls, 2, `冷却期内 3 次轮询只应向上游发 1 次请求，冷却结束后恢复为第 2 次（实际 ${checkCalls} 次）`)
    ctx.eq(createCalls, 1, '二维码只应创建一次')
    for (const index of [1, 2]) {
      const poll = polls[index]
      ctx.eq(poll?.status, 'waiting', `冷却期内第 ${String(index + 1)} 次轮询应保持等待`)
      ctx.eq(poll?.cooling, true, `冷却期内第 ${String(index + 1)} 次轮询必须标记 cooling`)
      ctx.check((poll?.retryAfterMs ?? 0) > 0, `冷却期内必须给出剩余冷却毫秒数（实际 ${String(poll?.retryAfterMs)}）`)
      ctx.check((poll?.retryAfterMs ?? 0) < (polls[index - 1]?.retryAfterMs ?? 0), '剩余冷却时间必须随时间递减')
      ctx.check(String(poll?.message ?? '').includes('冷却中'), `冷却期内提示必须写明冷却中（实际：${String(poll?.message)}）`)
      ctx.check(/\d+\s*秒/.test(String(poll?.message ?? '')), `冷却期内提示必须给出剩余秒数（实际：${String(poll?.message)}）`)
    }
    // 冷却结束后：应恢复向上游轮询（不再标记 cooling，也不再给剩余冷却时间）。
    ctx.eq(polls[3]?.status, 'waiting', '冷却结束后应恢复轮询并保持等待')
    ctx.eq(polls[3]?.cooling, false, '冷却结束后不得再标记 cooling')
    ctx.eq(polls[3]?.retryAfterMs, 0, '冷却结束后不应再有剩余冷却时间')
    ctx.note(`冷却期内 3 次轮询只向上游发了 1 次请求，剩余冷却 ${String(polls[2]?.retryAfterMs ?? 0)} ms；冷却结束后恢复为第 ${String(checkCalls)} 次请求`)
  },
}

// ───────────────────────── 场景：汽水设备身份持久化 + is_frontier 透传 ─────────────────────────
const sodaDeviceIdentity: Scenario = {
  name: 'soda-device-identity',
  title: '汽水扫码：设备身份落盘 state/soda-device.json（0600）并跨二维码、跨重启复用；is_frontier 取自取码响应',
  async run(ctx) {
    // 隔离基线：外部 MUSICPILOT_STATE、仓库默认 state、进程内状态目录都不能被本场景触碰。
    const before = { external: sodaDeviceSnapshot(EXTERNAL_STATE), repo: sodaDeviceSnapshot(REPO_STATE), inProcess: sodaDeviceSnapshot(IN_PROCESS_STATE) }
    // 落盘设备身份的严格格式（与 platforms.ts 的校验同口径）。
    const IDENTITY_KEYS = ['device_id', 'install_id', 'ms_token', 'verify_portrait_id'] as const
    const STRICT: Record<(typeof IDENTITY_KEYS)[number], RegExp> = {
      device_id: /^[1-9]\d{15}$/,
      install_id: /^[1-9]\d{14}$/,
      ms_token: /^[0-9a-f]{88}==$/,
      verify_portrait_id: /^[1-9]\d{7}-[1-9]\d{3}-[1-9]\d{3}-[1-9]\d{3}-[1-9]\d{10}\.login$/,
    }
    const canonical = (value: Json): string => JSON.stringify(IDENTITY_KEYS.map((key) => [key, (value ?? {})[key] ?? null]))
    const assertStrict = (label: string, identity: Json): void => {
      for (const key of IDENTITY_KEYS) {
        ctx.check(STRICT[key].test(String(identity?.[key] ?? '')), `${label}：${key} 必须符合严格格式（实际：${String(identity?.[key])}）`)
      }
    }
    const headerText = (value: string | string[] | undefined): string | null => (typeof value === 'string' ? value : null)
    const creates: Array<{ deviceId: string | null; installId: string | null; msToken: string | null; portrait: string | null; ua: string | null }> = []
    const checks: Array<{ isFrontier: string | null; token: string | null }> = []
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const isCreate = url.pathname === '/passport/web/get_qrcode/'
      const isCheck = url.pathname === '/passport/web/check_qrconnect/'
      const chunks: Buffer[] = []
      req.on('data', (chunk) => chunks.push(Buffer.from(chunk as Buffer)))
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8')
        let body: Json = { message: 'not_found' }
        if (isCreate) {
          const index = creates.length + 1
          creates.push({
            deviceId: url.searchParams.get('device_id'),
            installId: url.searchParams.get('install_id'),
            msToken: url.searchParams.get('msToken'),
            portrait: headerText(req.headers['x-tt-passport-verify-portrait']),
            ua: headerText(req.headers['user-agent']),
          })
          // 第 1 次取码给 false，第 2 次给 true，之后不给（验证缺字段时回落到 true）。
          const frontier = index === 1 ? false : index === 2 ? true : undefined
          body = {
            message: 'success',
            data: {
              token: `soda-device-token-${String(index)}`,
              error_code: 0,
              expire_time: 0,
              qrcode_index_url: 'https://bff-pc.qishui.com/ucenter_web/app/sdk-next',
              ...(frontier === undefined ? {} : { is_frontier: frontier }),
            },
          }
        } else if (isCheck) {
          const form = new URLSearchParams(raw)
          checks.push({ isFrontier: form.get('is_frontier'), token: form.get('token') })
          body = { message: 'success', data: { status: '1', error_code: 0 } }
        }
        const text = JSON.stringify(body)
        res.writeHead(isCreate || isCheck ? 200 : 404, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': String(Buffer.byteLength(text)),
        })
        res.end(text)
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const port = (server.address() as { port: number }).port
    const base = `http://127.0.0.1:${String(port)}`
    const probe = join(ctx.dir, 'soda-device-probe.mjs')
    writeFileSync(
      probe,
      [
        `process.env.MUSICPILOT_SODA_BASE = ${JSON.stringify(base)}`,
        `process.env.MUSICPILOT_SODA_SEARCH_BASE = ${JSON.stringify(base)}`,
        `delete process.env.MUSICPILOT_SODA_PASSPORT_BRIDGE`,
        `const { startQr, pollQr, sodaDeviceFile } = await import(${JSON.stringify(join(ROOT, 'src/platforms/login.ts'))})`,
        `const { fileMode, loadJson } = await import(${JSON.stringify(join(ROOT, 'src/core/store.ts'))})`,
        `const identity = (handle) => {`,
        `  const session = handle.soda.session`,
        `  return { device_id: session.device_id, install_id: session.install_id, ms_token: session.ms_token, verify_portrait_id: session.verify_portrait_id, token: session.token }`,
        `}`,
        `const first = await startQr('soda')`,
        `const firstPoll = await pollQr(first)`,
        `const second = await startQr('soda')`,
        `const secondPoll = await pollQr(second)`,
        `const file = sodaDeviceFile()`,
        `console.log(JSON.stringify({ first: identity(first), second: identity(second), polls: [firstPoll.status, secondPoll.status], file, mode: fileMode(file), saved: loadJson(file) }))`,
      ].join('\n'),
    )
    const runProbe = async (label: string): Promise<Json> => {
      const child = spawn(process.execPath, [probe], {
        cwd: ROOT,
        env: { ...process.env, MUSICPILOT_STATE: ctx.dir },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let out = ''
      child.stdout.on('data', (chunk) => {
        out += String(chunk)
      })
      child.stderr.on('data', (chunk) => {
        out += String(chunk)
      })
      const timer = setTimeout(() => child.kill('SIGKILL'), 30_000)
      const code = await new Promise<number>((resolve) => child.on('exit', (value) => resolve(value ?? 1)))
      clearTimeout(timer)
      ctx.eq(code, 0, `${label}：汽水设备身份探测子进程应正常退出（输出：${out.trim()}）`)
      try {
        return JSON.parse(out.trim().split('\n').pop() ?? '')
      } catch {
        ctx.check(false, `${label}：子进程应输出 JSON（实际：${out.trim()}）`)
        return null
      }
    }
    const first = await runProbe('首次运行')
    const second = await runProbe('重启后运行')
    await new Promise<void>((resolve) => server.close(() => resolve()))

    ctx.check(first !== null && second !== null, '两次探测都应拿到 JSON 结果')
    // 生成的设备身份格式（严格：位数、首位非 0、小写 hex + `==`、带 .login 后缀）。
    assertStrict('首次运行', first?.first)
    assertStrict('重启后运行', second?.first)
    // 同一进程内连续两次取码：设备身份复用，token 各自不同。
    ctx.eq(first?.second?.device_id, first?.first?.device_id, '同一进程内连续两次取码必须复用同一 device_id')
    ctx.eq(first?.second?.install_id, first?.first?.install_id, '同一进程内连续两次取码必须复用同一 install_id')
    ctx.eq(first?.second?.ms_token, first?.first?.ms_token, '同一进程内连续两次取码必须复用同一 ms_token')
    ctx.eq(first?.second?.verify_portrait_id, first?.first?.verify_portrait_id, '同一进程内连续两次取码必须复用同一 verify_portrait_id')
    ctx.check(first?.first?.token !== first?.second?.token, '每次取码仍应拿到各自的新 token')
    // 跨进程（= 重启）复用落盘身份。
    ctx.eq(second?.first?.device_id, first?.first?.device_id, '重启后必须复用落盘的 device_id')
    ctx.eq(second?.first?.install_id, first?.first?.install_id, '重启后必须复用落盘的 install_id')
    ctx.eq(second?.first?.ms_token, first?.first?.ms_token, '重启后必须复用落盘的 ms_token')
    ctx.eq(second?.first?.verify_portrait_id, first?.first?.verify_portrait_id, '重启后必须复用落盘的 verify_portrait_id')
    // 落盘文件：位置、权限、字段（不得写入 token 等凭证）。
    ctx.eq(first?.file, join(ctx.dir, 'soda-device.json'), '设备身份应落在状态目录的 soda-device.json')
    ctx.eq(first?.mode, 0o600, '设备身份文件权限必须为 0600')
    ctx.eq(second?.mode, 0o600, '重启后设备身份文件权限仍必须为 0600')
    ctx.eq(
      JSON.stringify(Object.keys((first?.saved ?? {}) as Json).sort()),
      JSON.stringify(['device_id', 'install_id', 'ms_token', 'verify_portrait_id']),
      '设备身份文件只应包含四个身份字段，不得写入 token 等凭证',
    )
    ctx.eq(first?.saved?.device_id, first?.first?.device_id, '落盘的 device_id 必须与实际使用的身份一致')
    // 上游实际看到的身份与 UA。
    ctx.eq(creates.length, 4, `两次运行各取码 2 次（实际 ${String(creates.length)} 次）`)
    for (const [index, create] of creates.entries()) {
      const label = `第 ${String(index + 1)} 次取码`
      ctx.eq(create.deviceId, first?.first?.device_id, `${label}的 device_id 必须与持久化身份一致`)
      ctx.eq(create.installId, first?.first?.install_id, `${label}的 install_id 必须与持久化身份一致`)
      ctx.eq(create.msToken, first?.first?.ms_token, `${label}的 msToken 必须与持久化身份一致`)
      ctx.eq(create.portrait, first?.first?.verify_portrait_id, `${label}的 verify_portrait_id 必须与持久化身份一致`)
      ctx.eq(create.ua, 'LunaPC/3.0.0(290101097)', `${label}的护照 UA 必须与上游实测口径一致`)
    }
    // is_frontier：取码响应给什么就透传什么，缺字段时回落到 true。
    ctx.eq(checks.length, 4, `两次运行各轮询 2 次（实际 ${String(checks.length)} 次）`)
    ctx.eq(checks[0]?.isFrontier, 'false', '取码响应 is_frontier=false 时，轮询必须透传 false')
    ctx.eq(checks[1]?.isFrontier, 'true', '取码响应 is_frontier=true 时，轮询必须透传 true')
    ctx.eq(checks[2]?.isFrontier, 'true', '取码响应未给 is_frontier 时，轮询应回落到 true')
    ctx.eq(checks[3]?.isFrontier, 'true', '取码响应未给 is_frontier 时，轮询应回落到 true')
    ctx.eq(checks[0]?.token, 'soda-device-token-1', '轮询必须带本轮取码的 token')
    ctx.eq(checks[1]?.token, 'soda-device-token-2', '轮询必须带本轮取码的 token')
    ctx.eq(JSON.stringify(first?.polls), JSON.stringify(['waiting', 'waiting']), '两次轮询都应保持等待')
    ctx.note(`device_id ${String(first?.first?.device_id)} 跨 4 次取码、2 个进程保持一致；is_frontier 按取码响应透传`)

    // ── 回归：落盘字段严格校验（不合格一律安全重建并原子落盘） ──
    const VALID = {
      device_id: '1234567890123456',
      install_id: '123456789012345',
      ms_token: `${'a'.repeat(88)}==`,
      verify_portrait_id: '12345678-1234-1234-1234-12345678901.login',
    }
    const variants: Array<{ label: string; text: string }> = [
      { label: 'ms_token 被截断到 16 位', text: JSON.stringify({ ...VALID, ms_token: 'a'.repeat(16) }) },
      { label: 'verify_portrait_id 是 20 个连字符加 .login', text: JSON.stringify({ ...VALID, verify_portrait_id: `${'-'.repeat(20)}.login` }) },
      { label: 'device_id 只有 15 位', text: JSON.stringify({ ...VALID, device_id: '123456789012345' }) },
      { label: 'device_id 前导为 0', text: JSON.stringify({ ...VALID, device_id: '0123456789012345' }) },
      { label: 'install_id 有 16 位', text: JSON.stringify({ ...VALID, install_id: '1234567890123456' }) },
      { label: '缺少 verify_portrait_id', text: JSON.stringify({ device_id: VALID.device_id, install_id: VALID.install_id, ms_token: VALID.ms_token }) },
      { label: 'ms_token 是大写十六进制', text: JSON.stringify({ ...VALID, ms_token: `${'A'.repeat(88)}==` }) },
      { label: 'device_id 是数字而非字符串', text: JSON.stringify({ ...VALID, device_id: 1234567890123456 }) },
      { label: '落盘的是数组', text: JSON.stringify([VALID]) },
      { label: '落盘 JSON 已损坏', text: '{"device_id": "1234567890123456", ' },
    ]
    // 独立仿真器：只服务于下面的单次探测，不污染上面已断言的 creates / checks。
    const singleCreates: string[] = []
    const server2 = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const isCreate = url.pathname === '/passport/web/get_qrcode/'
      const isCheck = url.pathname === '/passport/web/check_qrconnect/'
      const chunks: Buffer[] = []
      req.on('data', (chunk) => chunks.push(Buffer.from(chunk as Buffer)))
      req.on('end', () => {
        if (isCreate) singleCreates.push(url.searchParams.get('device_id') ?? '')
        const body = isCreate
          ? {
              message: 'success',
              data: {
                token: `soda-single-token-${String(singleCreates.length)}`,
                error_code: 0,
                expire_time: 0,
                qrcode_index_url: 'https://bff-pc.qishui.com/ucenter_web/app/sdk-next',
                is_frontier: false,
              },
            }
          : isCheck
            ? { message: 'success', data: { status: '1', error_code: 0 } }
            : { message: 'not_found' }
        const text = JSON.stringify(body)
        res.writeHead(isCreate || isCheck ? 200 : 404, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': String(Buffer.byteLength(text)),
        })
        res.end(text)
      })
    })
    await new Promise<void>((resolve) => server2.listen(0, '127.0.0.1', () => resolve()))
    const base2 = `http://127.0.0.1:${String((server2.address() as { port: number }).port)}`
    const singleProbe = join(ctx.dir, 'soda-device-single-probe.mjs')
    writeFileSync(
      singleProbe,
      [
        `process.env.MUSICPILOT_SODA_BASE = ${JSON.stringify(base2)}`,
        `process.env.MUSICPILOT_SODA_SEARCH_BASE = ${JSON.stringify(base2)}`,
        `delete process.env.MUSICPILOT_SODA_PASSPORT_BRIDGE`,
        `const { startQr, pollQr, sodaDeviceFile } = await import(${JSON.stringify(join(ROOT, 'src/platforms/login.ts'))})`,
        `const { fileMode, loadJson } = await import(${JSON.stringify(join(ROOT, 'src/core/store.ts'))})`,
        `const { existsSync } = await import('node:fs')`,
        `const handle = await startQr('soda')`,
        `const poll = await pollQr(handle)`,
        `const session = handle.soda.session`,
        `const file = sodaDeviceFile()`,
        `console.log(JSON.stringify({`,
        `  identity: { device_id: session.device_id, install_id: session.install_id, ms_token: session.ms_token, verify_portrait_id: session.verify_portrait_id },`,
        `  token: session.token,`,
        `  poll: poll.status,`,
        `  file,`,
        `  mode: fileMode(file),`,
        `  saved: loadJson(file),`,
        `  tmp: existsSync(\`\${file}.tmp\`),`,
        `}))`,
      ].join('\n'),
    )
    const runSingle = async (label: string, stateDir: string): Promise<Json> => {
      const child = spawn(process.execPath, [singleProbe], {
        cwd: ROOT,
        env: { ...process.env, MUSICPILOT_STATE: stateDir },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let out = ''
      let err = ''
      child.stdout.on('data', (chunk) => {
        out += String(chunk)
      })
      child.stderr.on('data', (chunk) => {
        err += String(chunk)
      })
      const timer = setTimeout(() => child.kill('SIGKILL'), 30_000)
      const code = await new Promise<number>((resolve) => child.on('exit', (value) => resolve(value ?? 1)))
      clearTimeout(timer)
      ctx.eq(code, 0, `${label}：探测子进程应正常退出（stderr：${err.trim()}）`)
      try {
        return JSON.parse(out.trim().split('\n').pop() ?? '')
      } catch {
        ctx.check(false, `${label}：子进程应输出 JSON（stdout：${out.trim()} / stderr：${err.trim()}）`)
        return null
      }
    }

    for (const [index, variant] of variants.entries()) {
      const label = `非法落盘（${variant.label}）`
      const stateDir = join(ctx.dir, `soda-invalid-${String(index + 1)}`)
      mkdirSync(stateDir, { recursive: true })
      writeFileSync(join(stateDir, 'soda-device.json'), variant.text)
      const result = await runSingle(label, stateDir)
      ctx.check(result !== null, `${label}：应拿到探测结果`)
      assertStrict(label, result?.identity)
      ctx.eq(result?.file, join(stateDir, 'soda-device.json'), `${label}：设备身份必须落在该状态目录的 soda-device.json`)
      ctx.eq(result?.mode, 0o600, `${label}：重建后的设备身份文件权限必须为 0600`)
      ctx.eq(statSync(join(stateDir, 'soda-device.json')).mode & 0o777, 0o600, `${label}：从文件系统复核权限必须为 0600`)
      ctx.eq(result?.tmp, false, `${label}：不得遗留 .tmp 临时文件`)
      ctx.eq(canonical(result?.saved), canonical(result?.identity), `${label}：落盘内容必须与实际使用的身份一致`)
      ctx.eq(
        JSON.stringify(Object.keys((result?.saved ?? {}) as Json).sort()),
        JSON.stringify([...IDENTITY_KEYS].sort()),
        `${label}：落盘只应包含四个身份字段`,
      )
      // 非法值一个都不许原样复用。
      let parsed: Json = null
      try {
        parsed = JSON.parse(variant.text)
      } catch {
        parsed = null
      }
      const bad = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Json) : null
      if (bad) {
        for (const key of IDENTITY_KEYS) {
          if (bad[key] === undefined) continue
          ctx.check(String(result?.identity?.[key]) !== String(bad[key]), `${label}：非法 ${key} 不得被原样复用`)
        }
      }
      ctx.eq(result?.poll, 'waiting', `${label}：探测轮询应保持等待`)
    }

    // ── 回归：原子写权限严格 0600（预建 0644 的 .tmp 或 0644 的正式文件都不得留下 0644） ──
    const staleDir = join(ctx.dir, 'soda-stale-tmp')
    mkdirSync(staleDir, { recursive: true })
    const staleTmp = join(staleDir, 'soda-device.json.tmp')
    writeFileSync(staleTmp, `${JSON.stringify(VALID, null, 2)}\n`)
    chmodSync(staleTmp, 0o644)
    const stale = await runSingle('预建 0644 的 .tmp', staleDir)
    ctx.check(stale !== null, '预建 0644 的 .tmp：应拿到探测结果')
    ctx.eq(stale?.mode, 0o600, '预建 0644 的 .tmp 时，正式文件权限必须严格为 0600')
    ctx.eq(statSync(join(staleDir, 'soda-device.json')).mode & 0o777, 0o600, '预建 0644 的 .tmp：从文件系统复核权限必须为 0600')
    ctx.eq(stale?.tmp, false, '预建的 .tmp 应被 rename 消费，不得遗留')
    ctx.eq(existsSync(staleTmp), false, '预建的 .tmp 文件不应继续存在')
    assertStrict('预建 0644 的 .tmp', stale?.identity)
    ctx.check(stale?.identity?.device_id !== VALID.device_id, '预建的 .tmp 内容不得被当作已落盘身份复用')

    const looseDir = join(ctx.dir, 'soda-loose-mode')
    mkdirSync(looseDir, { recursive: true })
    const looseFile = join(looseDir, 'soda-device.json')
    writeFileSync(looseFile, `${JSON.stringify(VALID, null, 2)}\n`)
    chmodSync(looseFile, 0o644)
    const loose = await runSingle('合法内容但权限 0644', looseDir)
    ctx.check(loose !== null, '合法内容但权限 0644：应拿到探测结果')
    ctx.eq(loose?.identity?.device_id, VALID.device_id, '内容合法的设备身份应被复用（只修权限，不重建）')
    ctx.eq(loose?.mode, 0o600, '权限宽松的设备身份文件必须被收紧为 0600')
    ctx.eq(statSync(looseFile).mode & 0o777, 0o600, '权限宽松：从文件系统复核权限必须为 0600')

    await new Promise<void>((resolve) => server2.close(() => resolve()))

    // ── 回归：状态目录隔离（外部 / 仓库默认 / 进程内状态目录都不被本场景改写） ──
    const after = { external: sodaDeviceSnapshot(EXTERNAL_STATE), repo: sodaDeviceSnapshot(REPO_STATE), inProcess: sodaDeviceSnapshot(IN_PROCESS_STATE) }
    ctx.check(IN_PROCESS_STATE.startsWith(tmpdir()), `进程内状态目录必须位于系统临时目录（实际：${IN_PROCESS_STATE}）`)
    ctx.check(IN_PROCESS_STATE !== REPO_STATE && IN_PROCESS_STATE !== EXTERNAL_STATE, '进程内状态目录必须与仓库默认 state 及外部 MUSICPILOT_STATE 都不同')
    ctx.eq(after.external, before.external, '本场景不得改写外部 MUSICPILOT_STATE 下的 soda-device.json')
    ctx.eq(after.repo, before.repo, '本场景不得改写仓库默认 state 下的 soda-device.json')
    ctx.eq(after.inProcess, before.inProcess, '本场景的探测子进程不得改写进程内状态目录')

    // ── 回归（单元级）：生成器产出必须 100% 通过严格校验，非法样本必须全被拒 ──
    const { isSodaDeviceIdentity, newSodaDeviceIdentity } = await import('../src/platforms/platforms.ts')
    let accepted = 0
    for (let i = 0; i < 200; i += 1) {
      if (isSodaDeviceIdentity(newSodaDeviceIdentity())) accepted += 1
    }
    ctx.eq(accepted, 200, '新生成的设备身份必须 200/200 通过严格校验')
    ctx.check(isSodaDeviceIdentity(VALID), '手工构造的合法身份应通过严格校验')
    for (const variant of variants) {
      let parsed: unknown = null
      try {
        parsed = JSON.parse(variant.text)
      } catch {
        parsed = null
      }
      ctx.check(!isSodaDeviceIdentity(parsed), `严格校验必须拒绝：${variant.label}`)
    }
    ctx.check(!isSodaDeviceIdentity(null) && !isSodaDeviceIdentity('x') && !isSodaDeviceIdentity(42), '非对象必须被拒绝')
    ctx.note('落盘字段严格校验、原子写严格 0600、状态目录隔离均已回归')
  },
}

const sodaQrProtocol: Scenario = {
  name: 'soda-qr-protocol',
  title: '汽水二维码：保留服务端原码、受限确认跳转、终点 404 不丢 sessionid、Set-Cookie 属性解析、无 Cookie 明确失败',
  async run(ctx) {
    const env = ['MUSICPILOT_SODA_BASE', 'MUSICPILOT_SODA_PASSPORT_BRIDGE'] as const
    const saved = env.map((key) => process.env[key])
    const originalFetch = globalThis.fetch
    const api = 'https://api.qishui.com'
    const qrUrl = 'https://bff-pc.qishui.com/ucenter_web/app/sdk-next?token=a%2bb&uc_sdk=scan-auth'
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/pVYAAAAASUVORK5CYII='
    process.env.MUSICPILOT_SODA_BASE = api
    delete process.env.MUSICPILOT_SODA_PASSPORT_BRIDGE
    try {
      const { startQr, pollQr } = await import('../src/platforms/login.ts')
      let qr: Record<string, string> = { qrcode: png, qrcode_index_url: qrUrl }
      let state: Record<string, unknown> = { status: 3, redirect_url: `${api}/finish?ticket=redact-me` }
      let nextHop = '/done'
      let finalCookie = 'sessionid=offline-session; Domain=.qishui.com; Secure'
      let checkStatus = 200
      let checkCookie = ''
      const hops: string[] = []
      let unexpected = 0
    // 终点 404 回归用的独立路由与可调状态（不与既有的 /finish → /done 断言互相干扰）。
    const lateHops: string[] = []
    let end404Location = '/end404'
    let hop302Cookie: string | string[] = 'ticket=stub'
    let end404Status = 404
    let end404Cookies: string | string[] = ''
      globalThis.fetch = async (input, options) => {
        const url = new URL(String(input))
        const header = new Headers(options?.headers).get('cookie')
        if (url.origin === api && url.pathname === '/passport/web/get_qrcode/') {
          ctx.eq(url.searchParams.get('next'), api, '取码 next 与 libresoda 口径一致（https://api.qishui.com）')
          return Response.json({ message: 'success', data: { token: 'offline-qr', ...qr } }, { headers: { 'Set-Cookie': 'csrf=stub' } })
        }
        if (url.origin === api && url.pathname === '/passport/web/check_qrconnect/') {
          ctx.eq(header, 'csrf=stub', '轮询复用取码 Cookie')
          const form = new URLSearchParams(typeof options?.body === 'string' ? options.body : '')
          ctx.eq(form.get('next'), api, '轮询 next 与 libresoda 口径一致（https://api.qishui.com）')
          return Response.json({ message: 'success', data: state }, { status: checkStatus, headers: checkCookie ? { 'Set-Cookie': checkCookie } : {} })
        }
        if (url.origin === api && url.pathname === '/finish') {
          ctx.eq(options?.redirect, 'manual', '确认跳转不能由 fetch 自动跟随')
          ctx.eq(header, 'csrf=stub', '确认跳转复用轮询 Cookie')
          hops.push(url.pathname)
          return new Response(null, { status: 302, headers: { Location: nextHop, 'Set-Cookie': 'ticket=stub' } })
        }
        if (url.origin === api && url.pathname === '/done') {
          ctx.eq(header, 'csrf=stub; ticket=stub', '后续同源跳转携带中间 Cookie')
          hops.push(url.pathname)
          return new Response('ok', { headers: { 'Set-Cookie': finalCookie } })
        }
        if (url.origin === 'https://auth.zijieapi.com' && url.pathname === '/done') {
          ctx.eq(header, null, '字节跨源跳转不应收到汽水护照 Cookie')
          return new Response('ok', { headers: { 'Set-Cookie': 'sessionid=unrelated' } })
        }
        if (url.origin === api && url.pathname === '/finish404') {
          ctx.eq(options?.redirect, 'manual', '确认跳转不能由 fetch 自动跟随')
          lateHops.push(`${url.origin}${url.pathname}`)
          const hopHeaders = new Headers({ Location: end404Location })
          for (const raw of Array.isArray(hop302Cookie) ? hop302Cookie : [hop302Cookie]) hopHeaders.append('Set-Cookie', raw)
          return new Response(null, { status: 302, headers: hopHeaders })
        }
        if (url.pathname === '/end404' && (url.origin === api || url.origin === 'https://bff-pc.qishui.com' || url.origin === 'https://auth.zijieapi.com')) {
          if (url.origin !== api) ctx.eq(header, null, '跨源白名单跳转不应收到汽水护照 Cookie')
          lateHops.push(`${url.origin}${url.pathname}`)
          const endHeaders = new Headers()
          for (const raw of Array.isArray(end404Cookies) ? end404Cookies : end404Cookies ? [end404Cookies] : []) endHeaders.append('Set-Cookie', raw)
          return new Response('not found', { status: end404Status, headers: endHeaders })
        }
        unexpected += 1
        throw new Error('unexpected network request')
      }
      const imageHandle = await startQr('soda')
      ctx.eq(imageHandle.image, `data:image/png;base64,${png}`, '原样保留服务端 PNG 并优先展示')
      ctx.eq(imageHandle.url, null, '有 PNG 时不再重复渲染 URL')
      qr = { qrcode_index_url: qrUrl }
      const urlHandle = await startQr('soda')
      ctx.eq(urlHandle.url, qrUrl, '原样保留官方 URL（包含转义和参数顺序）')
      const confirmed = await pollQr(urlHandle)
      ctx.eq(confirmed.status, 'confirmed', '数字 3 及跳转换回 Cookie 后才确认')
      ctx.check(confirmed.cookie?.includes('sessionid=offline-session'), '应返回跳转换到的会话 Cookie')
      ctx.eq(hops.join(','), '/finish,/done', '应跟随官方确认链与相对 Location')
      state = { status: 'confirmed', description: 'redact-me' }
      const missing = await pollQr(await startQr('soda'))
      ctx.eq(missing.status, 'failed', '没有 Cookie 和确认跳转时明确失败')
      ctx.check(missing.message.includes('rawStatus=confirmed') && !missing.message.includes('redact-me'), '状态应可诊断，服务端描述不可泄露')
      state = { status: 'confirmed', redirect_url: `${api}/finish?ticket=redact-me` }
      finalCookie = 'not_sessionid=not-a-session'
      ctx.eq((await pollQr(await startQr('soda'))).status, 'failed', '跳转后的相似 Cookie 名不能被误判为登录')
      state = { status: 'scanned', redirect_url: `${api}/finish?ticket=redact-me` }
      const previousHops = hops.length
      const premature = await pollQr(await startQr('soda'))
      ctx.eq(premature.status, 'failed', '只有服务端明确确认后才能跟随确认跳转')
      ctx.check(premature.message.includes('rawStatus=scanned') && hops.length === previousHops, '未确认时需要脱敏提示且不得发送确认跳转')
      state.status = 'confirmed'
      nextHop = 'https://auth.zijieapi.com/done'
      const crossOrigin = await pollQr(await startQr('soda'))
      ctx.eq(crossOrigin.status, 'failed', '不能把跨源同名 Cookie 误认为汽水登录态')
      nextHop = 'https://api.qishui.com.evil.invalid/?secret=redact-me'
      const rejected = await pollQr(await startQr('soda'))
      ctx.eq(rejected.status, 'failed', '后续非白名单跳转也必须被拒绝')
      ctx.check(rejected.message.includes('白名单') && !rejected.message.includes('redact-me'), '拒绝原因不得展示跳转地址或票据')
      state = { status: '3', redirect_url: 'http://api.qishui.com/finish' }
      checkCookie = 'sessionid=offline-untrusted-redirect'
      ctx.eq((await pollQr(await startQr('soda'))).status, 'failed', '已有 Cookie 也不得跳过不安全的确认跳转校验')
      checkCookie = ''
      ctx.eq(unexpected, 0, '不得向白名单之外发送任何请求')

      const retryHandle = await startQr('soda')
      state = { status: 'confirmed' }
      checkStatus = 500
      checkCookie = 'sessionid=offline-rejected'
      await pollQr(retryHandle).then(
        () => ctx.check(false, 'HTTP 500 不得返回轮询状态'),
        (error: unknown) => ctx.check(error instanceof Error && error.message.includes('HTTP 500'), 'HTTP 500 仍应报错'),
      )
      state = { status: 'new' }
      checkStatus = 200
      checkCookie = ''
      ctx.eq((await pollQr(retryHandle)).status, 'waiting', 'HTTP 500 的 Cookie 不得污染下一次轮询')
      state = { status: 'scanned' }
      checkCookie = 'sessionid=offline-unconfirmed'
      ctx.eq((await pollQr(retryHandle)).status, 'scanned', '业务未确认，即使 HTTP 200 带 Cookie 也不得确认')
      state = { status: 'confirmed' }
      checkCookie = ''
      ctx.eq((await pollQr(retryHandle)).status, 'failed', '真正确认时不得复用此前未确认响应的 Cookie')
      checkCookie = 'sessionid=offline-confirmed'
      ctx.eq((await pollQr(retryHandle)).status, 'confirmed', '本轮明确确认且直接返回 Cookie 可以成功')

      checkCookie = ''
      const fixtures = ['sample-a11', 'sample-b22', 'sample-c33', 'sample-d44', 'sample-e55', 'sample-f66', 'sample-g77', 'sample-h88']
      state = { status: 'new', error_code: 19,
        description: `账号验证失败 token=${fixtures[0]}; Cookie: sessionid=${fixtures[1]}; ticket: ${fixtures[2]}; key=${fixtures[3]}; secret=${fixtures[4]}; Bearer ${fixtures[5]}; https://example.invalid/?id=${fixtures[6]}&context=${fixtures[7]}` + '很长'.repeat(150),
      }
      const sanitized = await pollQr(await startQr('soda'))
      ctx.eq(sanitized.status, 'failed', 'error_code=19 保持失败')
      ctx.check(sanitized.message.includes('error_code=19') && sanitized.message.includes('验证失败'), '失败消息应保留错误码和可读摘要')
      ctx.check(sanitized.message.length <= 160 && fixtures.every((value) => !sanitized.message.includes(value)), '失败消息必须限定长度且不含任何凭据样例')

      // ── 回归：确认跳转终点 404（next 指向无页面的 api.qishui.com 根路径）不得丢 sessionid ──
      checkCookie = ''
      checkStatus = 200
      state = { status: 'confirmed', redirect_url: `${api}/finish404?ticket=redact-me` }
      end404Status = 404
      end404Location = '/end404'
      // 1) 302 链上已下发 sessionid，终点 404 → 仍算登录成功
      hop302Cookie = 'sessionid=offline-session-404; Domain=.qishui.com; Secure'
      end404Cookies = ''
      lateHops.length = 0
      const ok404 = await pollQr(await startQr('soda'))
      ctx.eq(ok404.status, 'confirmed', '302 链已下发 sessionid 时，终点 404 仍应登录成功')
      ctx.check(ok404.cookie?.includes('sessionid=offline-session-404') === true, '应返回 302 链上换到的会话 Cookie')
      ctx.eq(lateHops.join(' → '), `${api}/finish404 → ${api}/end404`, '应跟随同源确认链直到 404 终点')
      // 2) 终点 404 响应头里下发 sessionid → 同样成功
      hop302Cookie = 'ticket=stub'
      end404Cookies = 'sessionid=offline-session-end; Domain=.qishui.com; Secure'
      const okEnd = await pollQr(await startQr('soda'))
      ctx.eq(okEnd.status, 'confirmed', '终点 404 响应头里的 Set-Cookie 也必须被收集')
      ctx.check(okEnd.cookie?.includes('sessionid=offline-session-end') === true, '应返回终点响应头里的会话 Cookie')
      // 3) 终点 404 且全链无 sessionid → 仍安全拒绝
      end404Cookies = ''
      const noSession = await pollQr(await startQr('soda'))
      ctx.eq(noSession.status, 'failed', '终点 404 且没有任何 sessionid 时必须拒绝')
      ctx.check(noSession.message.includes('确认跳转返回 HTTP 404') === true, '拒绝原因应指明终点状态码')
      ctx.check(noSession.message.includes('redact-me') === false, '拒绝原因不得泄露跳转票据')
      // 4) 终点 404 只有相似 Cookie 名 → 不得误判
      end404Cookies = 'not_sessionid=not-a-session'
      ctx.eq((await pollQr(await startQr('soda'))).status, 'failed', '终点 404 的相似 Cookie 名不能被误判为登录')
      // 5) 跨源白名单跳（bff-pc.qishui.com）显式 Domain=qishui.com → 进罐子并成功
      end404Location = 'https://bff-pc.qishui.com/end404'
      hop302Cookie = 'ticket=stub'
      end404Cookies = 'sessionid=offline-session-bff; Domain=.qishui.com; Secure'
      const okCross = await pollQr(await startQr('soda'))
      ctx.eq(okCross.status, 'confirmed', '白名单跨源跳显式 Domain=qishui.com 的会话 Cookie 应被收集')
      ctx.check(okCross.cookie?.includes('sessionid=offline-session-bff') === true, '应返回跨源跳换到的会话 Cookie')
      // 6) 跨源 host-only Cookie → 不得进 api 罐子
      end404Cookies = 'sessionid=unrelated-host-only'
      ctx.eq((await pollQr(await startQr('soda'))).status, 'failed', '跨源 host-only 的同名 Cookie 不得被当成汽水登录态')
      // 7) auth.zijieapi.com 试图替 qishui.com 下发 Cookie → 不得进罐子
      end404Location = 'https://auth.zijieapi.com/end404'
      end404Cookies = 'sessionid=offline-session-forged; Domain=.qishui.com; Secure'
      const forged = await pollQr(await startQr('soda'))
      ctx.eq(forged.status, 'failed', '非 qishui.com 域不得替 qishui.com 下发会话 Cookie')
      ctx.check(forged.cookie === undefined, '被拒绝时不得返回任何 Cookie')
      // 8) 终点 500 同理：有 sessionid 成功、无 sessionid 拒绝
      end404Location = '/end404'
      end404Status = 500
      hop302Cookie = 'sessionid=offline-session-500; Domain=.qishui.com; Secure'
      end404Cookies = ''
      ctx.eq((await pollQr(await startQr('soda'))).status, 'confirmed', '终点 500 但罐子里已有有效会话时应视为登录成功')
      hop302Cookie = 'ticket=stub'
      const fail500 = await pollQr(await startQr('soda'))
      ctx.eq(fail500.status, 'failed', '终点 500 且无有效会话时必须拒绝')
      ctx.check(fail500.message.includes('确认跳转返回 HTTP 500') === true, '拒绝原因应指明终点状态码')
      // 9) 非白名单后续跳转仍然拒绝（即使罐子里已有 sessionid）
      end404Status = 404
      hop302Cookie = 'sessionid=offline-session-404; Domain=.qishui.com; Secure'
      end404Location = 'https://api.qishui.com.evil.invalid/end404'
      const evil = await pollQr(await startQr('soda'))
      ctx.eq(evil.status, 'failed', '后续非白名单跳转必须被拒绝，即使罐子里已有 sessionid')
      ctx.check(evil.message.includes('白名单') === true, '拒绝原因应指明白名单')
      ctx.eq(unexpected, 0, '新增回归也不得向白名单之外发送任何请求')

      // ── 回归：Set-Cookie 属性解析（Max-Age / Expires 撤销，Domain 空白与多属性） ──
      checkCookie = ''
      checkStatus = 200
      state = { status: 'confirmed', redirect_url: `${api}/finish404?ticket=redact-me` }
      end404Status = 404
      end404Location = '/end404'
      // 1) 302 先下发有效 sessionid，后续跳用 Max-Age=0 撤销 → 不得再当有效会话
      hop302Cookie = 'sessionid=offline-revoked; Domain=.qishui.com; Secure'
      end404Cookies = 'sessionid=offline-revoked-value; Max-Age=0; Domain=.qishui.com'
      const revoked = await pollQr(await startQr('soda'))
      ctx.eq(revoked.status, 'failed', '后续跳用 Max-Age=0 撤销 sessionid 后不得再当有效会话')
      ctx.check(revoked.cookie === undefined, '被撤销时不得返回任何 Cookie')
      // 2) Max-Age 为负数同样视为撤销
      end404Cookies = 'sessionid=offline-revoked-value; Max-Age=-1; Domain=.qishui.com'
      ctx.eq((await pollQr(await startQr('soda'))).status, 'failed', 'Max-Age 为负数同样视为撤销')
      // 3) Expires 早于当前时间同样视为撤销
      end404Cookies = 'sessionid=offline-revoked-value; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Domain=.qishui.com'
      ctx.eq((await pollQr(await startQr('soda'))).status, 'failed', 'Expires 已过期同样视为撤销')
      // 4) Max-Age>0 优先于已过期的 Expires → 不得误撤销
      end404Cookies = 'sessionid=offline-kept; Max-Age=600; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Domain=.qishui.com'
      const kept = await pollQr(await startQr('soda'))
      ctx.eq(kept.status, 'confirmed', 'Max-Age>0 优先于已过期 Expires，不得误撤销')
      ctx.check(kept.cookie?.includes('sessionid=offline-kept') === true, '应保留 Max-Age 有效的会话 Cookie')
      // 5) Expires 在未来 → 不得被当作撤销
      end404Cookies = 'sessionid=offline-future; Expires=Fri, 01 Jan 2100 00:00:00 GMT; Domain=.qishui.com'
      ctx.eq((await pollQr(await startQr('soda'))).status, 'confirmed', 'Expires 在未来不得被当作撤销')
      // 6) 非数字 Max-Age / 解析失败的 Expires 按 RFC 忽略该属性 → 不得当作撤销
      end404Cookies = 'sessionid=offline-bad-maxage; Max-Age=abc; Domain=.qishui.com'
      ctx.eq((await pollQr(await startQr('soda'))).status, 'confirmed', '非数字 Max-Age 按 RFC 忽略，不得当作撤销')
      end404Cookies = 'sessionid=offline-bad-expires; Expires=not-a-date; Domain=.qishui.com'
      ctx.eq((await pollQr(await startQr('soda'))).status, 'confirmed', '解析失败的 Expires 按 RFC 忽略，不得当作撤销')
      // 7) 撤销同样受域名规则约束：跨源 host-only 的撤销不得删掉 api 罐子里的会话
      end404Location = 'https://bff-pc.qishui.com/end404'
      end404Cookies = 'sessionid=offline-cross-revoke; Max-Age=0'
      const crossRevoke = await pollQr(await startQr('soda'))
      ctx.eq(crossRevoke.status, 'confirmed', '跨源 host-only 的撤销不得删掉 api 罐子里的会话')
      ctx.check(crossRevoke.cookie?.includes('sessionid=offline-revoked') === true, '应保留同源跳下发的会话 Cookie')
      // 8) 只撤销 sessionid、仍有其它有效会话键 → 仍算登录成功，且被撤销的键不残留
      end404Location = '/end404'
      hop302Cookie = ['sessionid=offline-revoked; Domain=.qishui.com; Secure', 'sid_tt=offline-sid; Domain=.qishui.com; Secure']
      end404Cookies = 'sessionid=offline-revoked-value; Max-Age=0; Domain=.qishui.com'
      const partial = await pollQr(await startQr('soda'))
      ctx.eq(partial.status, 'confirmed', '撤销 sessionid 后仍有其它有效会话键时应成功')
      ctx.check(partial.cookie?.includes('sid_tt=offline-sid') === true && partial.cookie?.includes('sessionid=') === false, '被撤销的键不得残留在 Cookie 里')

      // 9) 属性名与等号两侧的空白必须被识别：Domain = other.invalid 不得退化成 host-only
      hop302Cookie = 'ticket=stub'
      end404Location = '/end404'
      end404Cookies = 'sessionid=offline-spaced; Domain = other.invalid'
      const spaced = await pollQr(await startQr('soda'))
      ctx.eq(spaced.status, 'failed', 'Domain = other.invalid 必须被识别并整条拒绝，不得退化成 host-only')
      ctx.check(spaced.cookie === undefined, '被拒绝时不得返回任何 Cookie')
      // 10) 带空白的合法 Domain 正常生效
      end404Cookies = 'sessionid=offline-spaced-ok; Domain = .qishui.com; Secure'
      const spacedOk = await pollQr(await startQr('soda'))
      ctx.eq(spacedOk.status, 'confirmed', 'Domain = .qishui.com（带空白）应正常生效')
      ctx.check(spacedOk.cookie?.includes('sessionid=offline-spaced-ok') === true, '应返回带空白 Domain 的会话 Cookie')
      // 11) 多个 Domain 取最后一个：bff-pc.qishui.com 的 Cookie 不得进 api 罐子
      end404Location = 'https://bff-pc.qishui.com/end404'
      end404Cookies = 'sessionid=offline-multi; Domain=qishui.com; Domain=bff-pc.qishui.com'
      const multi = await pollQr(await startQr('soda'))
      ctx.eq(multi.status, 'failed', '多个 Domain 取最后一个：bff-pc.qishui.com 的 Cookie 不得进 api 罐子')
      // 12) 最后一个 Domain 不域匹配下发跳 → 整条 Cookie 作废（不得退回前一个）
      end404Location = '/end404'
      end404Cookies = 'sessionid=offline-multi-invalid; Domain=qishui.com; Domain=other.invalid'
      const multiInvalid = await pollQr(await startQr('soda'))
      ctx.eq(multiInvalid.status, 'failed', '最后一个 Domain 不域匹配下发跳时整条 Cookie 作废')
      ctx.check(multiInvalid.cookie === undefined, '整条作废时不得返回任何 Cookie')
      // 13) 多个 Domain 以最后一个为准
      end404Cookies = 'sessionid=offline-multi-ok; Domain=other.invalid; Domain=qishui.com'
      const multiOk = await pollQr(await startQr('soda'))
      ctx.eq(multiOk.status, 'confirmed', '多个 Domain 时以最后一个为准')
      ctx.check(multiOk.cookie?.includes('sessionid=offline-multi-ok') === true, '应返回最后一个 Domain 生效的会话 Cookie')
      // 14) 空 Domain 属性按 RFC 忽略 → 同源 host-only 仍有效
      end404Cookies = 'sessionid=offline-empty-domain; Domain='
      ctx.eq((await pollQr(await startQr('soda'))).status, 'confirmed', '空 Domain 属性按 RFC 忽略后同源 host-only 仍有效')
      ctx.eq(unexpected, 0, '属性解析回归也不得向白名单之外发送任何请求')
    } finally {
      globalThis.fetch = originalFetch
      for (const [i, key] of env.entries()) {
        const value = saved[i]
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  },
}

// ───────────────────────── 仿真 LLM（OpenAI-compatible Chat Completions，只监听 127.0.0.1） ─────────────────────────
type LlmReply = { status?: number; content?: string; raw?: string; delayMs?: number; location?: string }
type FakeLlm = {
  base: string
  calls: Json[]
  requests: { authorization: string | undefined; path: string | undefined; method: string | undefined }[]
  setHandler: (next: (body: Json) => LlmReply | Promise<LlmReply>) => void
  close: () => Promise<void>
}
async function startFakeLlm(): Promise<FakeLlm> {
  const calls: Json[] = []
  const requests: FakeLlm['requests'] = []
  let handler: (body: Json) => LlmReply | Promise<LlmReply> = () => ({ content: '{}' })
  const server = createServer((req, res) => {
    requests.push({ authorization: req.headers.authorization, path: req.url, method: req.method })
    res.on('error', () => {})
    const chunks: Buffer[] = []
    req.on('data', (chunk) => chunks.push(chunk as Buffer))
    req.on('end', () => {
      void (async () => {
        let body: Json = null
        try {
          body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        } catch {
          body = null
        }
        calls.push(body)
        const reply = await handler(body)
        if (reply.delayMs) await new Promise<void>((resolve) => setTimeout(resolve, reply.delayMs))
        if (reply.location) res.setHeader('Location', reply.location)
        if (reply.raw !== undefined) {
          res.writeHead(reply.status ?? 200, { 'Content-Type': 'application/json' })
          res.end(reply.raw)
          return
        }
        res.writeHead(reply.status ?? 200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: reply.content ?? '{}' } }] }))
      })().catch(() => {
        try {
          if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end('{}')
        } catch {
          /* 客户端已断开（超时用例）：忽略 */
        }
      })
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('仿真 LLM 未能监听回环端口')
  return {
    base: `http://127.0.0.1:${address.port}/v1`,
    calls,
    requests,
    setHandler: (next) => {
      handler = next
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  }
}
function verdictContent(selectedId: string | null, reason: string): string {
  return JSON.stringify({ selectedId, reason })
}
function llmEnv(base: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    MUSICPILOT_LLM_BASE_URL: base,
    MUSICPILOT_LLM_API_KEY: 'selftest-key',
    MUSICPILOT_LLM_MODEL: 'selftest-model',
    MUSICPILOT_LLM_MAX_RETRIES: '0',
    ...extra,
  }
}
function llmTrack(id: string, title: string, album: string, ms = 215_000): EmuTrack {
  return { id, title, artist: 'Labrinth', ms, album }
}

function startTestConsole(ctx: Ctx, env: Record<string, string>) {
  const child = spawn(process.execPath, [join(ROOT, 'src/cli.ts'), 'serve', '--port', '0'], {
    cwd: ROOT,
    env: cliEnv(ctx.dir, ctx.base, env),
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const exited = once(child, 'exit')
  let stderr = ''
  child.stderr.on('data', (chunk) => { stderr += String(chunk) })
  const listening = new Promise<number>((resolve) => {
    let text = ''
    child.stdout.on('data', (chunk) => {
      text += String(chunk)
      const address = /http:\/\/127\.0\.0\.1:(\d+)\//.exec(text)
      if (address) resolve(Number(address[1]))
    })
  })
  let timer: ReturnType<typeof setTimeout> | undefined
  const port = Promise.race([listening, exited.then(() => 0), new Promise<number>((resolve) => { timer = setTimeout(() => resolve(0), 8_000) })])
    .then((value) => {
      ctx.check(value > 0, `控制台应启动并可使用回环随机端口（stderr：${stderr.trim()}）`)
      return value
    }).finally(() => clearTimeout(timer))
  return { port, close: async () => { child.kill('SIGTERM'); await exited } }
}

// ───────────────────────── 场景：本地控制台配置与 CLI 共享 ─────────────────────────
const llmConsoleConfig: Scenario = {
  name: 'llm-console-config',
  title: '大模型控制台：多 Provider 持久化与脱敏、连通性探针、CLI 实时共享与本地配置优先',
  async run(ctx) {
    const llm = await startFakeLlm()
    const fullEnv = llmEnv(llm.base, { MUSICPILOT_LLM_MODEL: 'env-model' })
    const partialEnv = { MUSICPILOT_LLM_BASE_URL: llm.base }
    const completeWeb = startTestConsole(ctx, fullEnv)
    const partialWeb = startTestConsole(ctx, partialEnv)
    try {
      const [port, partialPort] = await Promise.all([completeWeb.port, partialWeb.port])
      if (!port || !partialPort) return
      const get = (path: string) => httpJson(port, { path })
      const post = (path: string, body: unknown, headers?: Record<string, string>) => httpJson(port, { path, method: 'POST', body, ...(headers ? { headers } : {}) })
      const configPath = '/api/llm/config'
      const testPath = '/api/llm/test'
      const file = join(ctx.dir, 'llm.json')
      const key = 'sk-selftest-private-1234'
      const page = await get('/')
      ctx.check(page.status === 200 && /<input\b[^>]*id="llmKey"[^>]*type="password"/.test(page.text), '大模型密钥输入不以明文显示')
      const empty = await get(configPath)
      ctx.eq(empty.json?.config?.enabled, false, '默认关闭本地选曲设置')
      ctx.eq(empty.json?.activeModel, 'env-model', '未配置本地服务时返回实际启用的环境模型名称')
      ctx.eq(empty.json?.presets?.map((p: Json) => p.baseUrl).join(','), ',https://api.minimaxi.com/v1,http://127.0.0.1:1234/v1,https://api.openai.com/v1', '接口返回四种快捷预设')
      const a = { id: 'first', name: '远端 Provider', protocol: 'openai-compatible', baseUrl: `${llm.base}/`, apiKey: key, model: 'first-model', timeoutMs: 2_000, maxRetries: 0 }
      const b = { ...a, id: 'second', name: '本地 Provider', baseUrl: `${llm.base}/chat/completions`, apiKey: '', model: 'second-model' }
      const input = { version: 1, enabled: true, activeId: a.id, providers: [a, b] }
      ctx.eq((await post(configPath, input, { Origin: 'https://untrusted.example' })).status, 400, '拒绝跨站修改大模型配置')
      ctx.eq((await post(testPath, { provider: a }, { 'Content-Type': 'text/plain' })).status, 400, '拒绝非 JSON 探针')
      ctx.check(!existsSync(file), '拒绝的请求不落盘')
      const saved = await post(configPath, input)
      ctx.eq(saved.status, 200, '保存两套 Provider')
      ctx.eq(saved.json?.config?.providers?.length, 2, '保存响应包含两套 Provider')
      ctx.eq(saved.json?.activeModel, a.model, '侧栏显示刚保存的生效模型名称')
      ctx.eq(saved.json?.config?.providers?.[0]?.apiKey, 'sk-***1234', 'API 只返回密钥掩码')
      ctx.eq(saved.json?.config?.providers?.[0]?.hasKey, true, '有密钥标记')
      ctx.eq(saved.json?.config?.providers?.[1]?.hasKey, false, '允许无密钥的本地 Provider')
      ctx.eq(saved.json?.config?.providers?.[0]?.baseUrl, llm.base, 'Base URL 去除末尾斜线')
      ctx.check(!saved.text.includes(key) && !(await get(configPath)).text.includes(key) && !(await get('/')).text.includes(key), '读写接口及网页都不返回明文密钥')
      if (process.platform !== 'win32') {
        ctx.eq(statSync(file).mode & 0o777, 0o600, '配置文件权限为 0600')
        ctx.eq(statSync(ctx.dir).mode & 0o777, 0o700, '状态目录权限为 0700')
      }
      ctx.eq((await post(configPath, { ...input, activeId: 'missing' })).status, 400, '拒绝不存在的生效 Provider')
      for (const apiKey of ['', saved.json?.config?.providers?.[0]?.apiKey]) {
        ctx.eq((await post(configPath, { ...input, providers: [{ ...a, apiKey }, b] })).status, 200, '留空或回传掩码可以保存')
        const disk = JSON.parse(readFileSync(file, 'utf8'))
        ctx.eq(disk.providers[0].apiKey, key, '留空或回传掩码保留已存密钥')
      }
      ctx.check(!existsSync(`${file}.tmp`), '成功写入不留下临时文件')

      // 只在隔离的进程内状态目录注入故障，不影响上面的控制台子进程。
      const { saveLlmConfig } = await import('../src/core/llm-config.ts')
      const isolatedFile = join(IN_PROCESS_STATE, 'llm.json')
      const isolatedTemp = `${isolatedFile}.tmp`
      const originalRename = fs.renameSync
      let reachedRename = false
      fs.renameSync = (from, to) => {
        if (from !== isolatedTemp || to !== isolatedFile) return originalRename(from, to)
        reachedRename = existsSync(isolatedTemp)
        throw new Error('selftest: injected LLM rename failure')
      }
      syncBuiltinESMExports()
      try {
        const error = await saveLlmConfig(input).catch((failure: unknown) => failure)
        ctx.check(reachedRename, '模拟 rename 失败前已创建临时配置文件')
        ctx.check(error instanceof Error && error.message === '无法保存本地大模型配置，请检查状态目录权限', 'rename 失败按保存失败反馈')
        ctx.check(!existsSync(isolatedTemp) && !existsSync(isolatedFile), 'rename 失败不留下临时配置，也不发布最终配置')
      } finally {
        fs.renameSync = originalRename
        syncBuiltinESMExports()
      }

      llm.setHandler(() => ({ content: key })) // 恶意或误配的模型可能直接回显密钥。
      const beforeProbe = readFileSync(file, 'utf8')
      const probe = await post(testPath, { provider: { ...a, apiKey: '', model: 'unsaved-probe-model' } })
      ctx.check(probe.status === 200 && probe.json?.ok === true && !probe.text.includes(key), '探针成功但不回显上游文本')
      ctx.eq(llm.requests.at(-1)?.authorization, `Bearer ${key}`, '未修改密钥的探针复用原密钥')
      ctx.eq(llm.requests.at(-1)?.path, '/v1/chat/completions', '探针访问 Chat Completions')
      ctx.eq(llm.calls.at(-1)?.model, 'unsaved-probe-model', '探针使用草稿模型，不依赖保存')
      ctx.eq(llm.calls.at(-1)?.messages?.length, 1, '探针只有一条合成消息，不发送曲目信息')
      ctx.eq(readFileSync(file, 'utf8'), beforeProbe, '探针不会保存草稿')
      llm.setHandler(() => ({ status: 401, raw: key }))
      const denied = await post(testPath, {})
      ctx.check(denied.status === 502 && denied.json?.error.includes('401') && !denied.text.includes(key), '探针只用安全文案报告 HTTP 401')
      llm.setHandler(() => ({ raw: key }))
      const invalid = await post(testPath, {})
      ctx.check(invalid.status === 502 && invalid.json?.error.includes('JSON') && !invalid.text.includes(key), '探针拒绝非法响应且不回显')
      llm.setHandler(() => ({ status: 307, location: `${llm.base}/redirected` }))
      const requestCount = llm.requests.length
      const redirect = await post(testPath, {})
      ctx.check(redirect.status === 502 && redirect.json?.error.includes('重定向'), '探针拒绝重定向')
      ctx.eq(llm.requests.length, requestCount + 1, '不把携带凭证的探针转发至重定向目标')
      llm.setHandler(() => ({ delayMs: 150, content: 'OK' }))
      const timeout = await post(testPath, { provider: { ...b, timeoutMs: 30 } })
      ctx.check(timeout.status === 502 && timeout.json?.error.includes('超时'), '探针给出不泄密的超时提示')

      seedAccounts(ctx.emu)
      ctx.sessions()
      ctx.emu.state.soda.favorites = [llmTrack('1101', 'Jealous', '原专辑')]
      ctx.emu.state.netease.catalog = [llmTrack('2201', 'Jealous', '原专辑'), llmTrack('2202', 'Jealous', '合集')]
      ctx.emu.faults.searchIgnoreQuery = true
      llm.setHandler(() => ({ content: verdictContent('2201', `echo ${key}`) }))
      const args = ['preview', 'soda', 'netease', '--json']
      const cli = await ctx.cli(args)
      ctx.eq(cli.json?.counts?.ready, 1, 'CLI 使用控制台保存的 Provider 选曲成功')
      ctx.check(!cli.stdout.includes(key), '选曲输出不回显模型复述的 API Key')
      ctx.eq(llm.calls.at(-1)?.model, 'first-model', 'CLI 命中首个生效 Provider')
      ctx.eq((await post(configPath, { ...input, activeId: b.id, providers: [{ ...a, apiKey: '' }, b] })).status, 200, '在同一控制台进程中切换生效项')
      const webPreview = (webPort: number) => httpJson(webPort, { path: '/api/preview', method: 'POST', body: { from: 'soda', to: 'netease' } })
      for (const [mode, env, webPort] of [['完整', fullEnv, port], ['部分', partialEnv, partialPort]] as const) {
        ctx.eq((await webPreview(webPort)).json?.plan?.counts?.ready, 1, `常驻 Web 有${mode}环境变量时无需重启就使用新本地配置`)
        ctx.eq(llm.calls.at(-1)?.model, 'second-model', '网页预览命中新本地 Provider')
        ctx.eq(llm.requests.at(-1)?.authorization, undefined, '无密钥本地 Provider 不发送 Authorization')
        ctx.eq((await ctx.cli(args, env)).json?.counts?.ready, 1, `CLI 有${mode}环境变量时仍使用本地配置`)
        ctx.eq(llm.calls.at(-1)?.model, 'second-model', 'CLI 命中新本地 Provider')
        ctx.eq(llm.requests.at(-1)?.authorization, undefined, 'CLI 不混用环境变量密钥')
      }
      const disk = readFileSync(file, 'utf8')
      for (const activeId of [null, 'missing']) {
        writeFileSync(file, JSON.stringify({ ...JSON.parse(disk), activeId }))
        ctx.eq((await webPreview(port)).json?.plan?.counts?.ready, 1, '本地无有效生效项时 Web 回退环境变量')
        ctx.eq(llm.calls.at(-1)?.model, 'env-model', '无有效本地生效项时命中环境变量模型')
      }
      rmSync(file)
      ctx.eq((await ctx.cli(args, fullEnv)).json?.counts?.ready, 1, '没有配置文件时 CLI 回退环境变量')
      ctx.eq(llm.calls.at(-1)?.model, 'env-model', '没有本地配置文件时命中环境变量模型')
      writeFileSync(file, disk)
      ctx.eq((await post(configPath, { ...input, enabled: false, activeId: b.id, providers: [b] })).status, 200, '保留生效项但删除另一个 Provider 并停用')
      ctx.eq((await get(configPath)).json?.config?.providers?.map((p: Json) => p.id).join(','), b.id, '删除后只剩第二套 Provider')
      ctx.eq((await webPreview(port)).json?.plan?.counts?.ready, 1, '停用后常驻 Web 回退完整环境变量')
      ctx.eq(llm.calls.at(-1)?.model, 'env-model', '停用后网页预览命中环境变量模型')
      ctx.eq(llm.requests.at(-1)?.authorization, 'Bearer selftest-key', '回退时使用环境变量密钥')
      ctx.eq((await ctx.cli(args, fullEnv)).json?.counts?.ready, 1, '停用后 CLI 回退完整环境变量')
      ctx.eq(llm.calls.at(-1)?.model, 'env-model', '停用后 CLI 命中环境变量模型')
      const count = llm.calls.length
      ctx.eq((await webPreview(partialPort)).json?.plan?.counts?.uncertain, 1, '停用后常驻 Web 只有部分环境变量时保持存疑')
      ctx.eq((await ctx.cli(args, partialEnv)).json?.counts?.uncertain, 1, '停用后 CLI 只有部分环境变量时保持存疑')
      ctx.eq((await ctx.cli(args)).json?.counts?.uncertain, 1, '停用后 CLI 无环境变量时保持存疑')
      ctx.eq(llm.calls.length, count, '无完整配置时不调用模型')
      ctx.eq(ctx.stats().writes, 0, '所有配置、探针和预览均不写收藏')
      writeFileSync(file, `{broken ${key}`)
      const corrupt = await get(configPath)
      ctx.check(corrupt.status === 400 && !corrupt.text.includes(key), '损坏配置报告错误但不回显文件内容')
      ctx.eq((await ctx.cli(args)).json?.counts?.uncertain, 1, '损坏配置不会中断 CLI 预览')
      ctx.eq((await ctx.cli(args, fullEnv)).json?.counts?.ready, 1, '本地配置损坏时回退完整环境变量')
    } finally {
      await Promise.all([completeWeb.close(), partialWeb.close(), llm.close()])
    }
  },
}

// ───────────────────────── 场景：LLM 多候选选曲与安全降级 ─────────────────────────
const llmMatcher: Scenario = {
  name: 'llm-matcher',
  title: 'LLM 候选选曲：多候选选中原专辑版；无匹配 / 鉴权失败 / 超时 / 幻觉 ID / 非严格 JSON 一律 uncertain 零写入',
  async run(ctx) {
    const { emu } = ctx
    const llm = await startFakeLlm()
    const sourceId = '1101'
    const setup = (candidates: EmuTrack[]): void => {
      ctx.fresh()
      seedAccounts(emu)
      ctx.sessions()
      emu.state.soda.favorites = [{ id: sourceId, title: 'Jealous', artist: 'Labrinth', ms: 215_000, album: 'Jealous 原专辑' }]
      emu.state.netease.favorites = []
      emu.state.netease.catalog = candidates
      emu.state.qq.favorites = []
      emu.faults.searchIgnoreQuery = true
      ctx.resetStats()
    }
    const itemOf = (run: Run): Json => ((run.json?.plan?.items ?? []) as Json[]).find((item) => item.source?.id === sourceId)
    try {
      // 1) 三个同名同艺人、时长相近的候选：确定性判据无法裁决，LLM 必须选中原专辑正式版。
      setup([
        llmTrack('2201', 'Jealous', 'Jealous 原专辑', 215_000),
        llmTrack('2202', 'Jealous', 'Greatest Hits 合集', 216_000),
        llmTrack('2203', 'Jealous', 'Live Session 现场', 214_000),
      ])
      llm.setHandler(() => ({ content: verdictContent('2201', '优先原专辑正式版') }))
      const picked = await ctx.cli(['sync', 'soda', 'netease', '--yes', '--json'], llmEnv(llm.base))
      ctx.eq(picked.code, 0, `LLM 选曲后同步应成功（stderr：${picked.stderr.trim()}）`)
      ctx.eq(ctx.now().writes, 1, 'LLM 选中后只应写入 1 首')
      ctx.eq(ctx.now().writeIds.join(','), '2201', '写入的必须是 LLM 选中的原专辑版本')
      ctx.check(Array.isArray(picked.json?.written) && picked.json.written.includes(sourceId), '报告必须包含写入的源曲目')
      ctx.eq(llm.calls.length, 1, `LLM 只应被调用 1 次（实际 ${llm.calls.length}）`)
      const facts = JSON.parse(String((llm.calls[0] as Json)?.messages?.[1]?.content ?? '{}')) as Json
      ctx.eq(
        ((facts?.candidates ?? []) as Json[]).map((item) => item.id).join(','),
        '2201,2202,2203',
        '交给模型的候选必须正是搜索真实返回的候选',
      )
      ctx.eq(facts?.source?.title, 'Jealous', '必须把源曲目事实交给模型')
      ctx.eq(itemOf(picked)?.state, 'ready', 'LLM 选中的曲目应判为可新增')
      ctx.check(String(itemOf(picked)?.reason ?? '').includes('LLM 选曲'), `计划理由必须标明来自 LLM 选曲（实际 ${String(itemOf(picked)?.reason)}）`)

      // 2) 只有伴奏 / 纯音乐版本：LLM 判「无合适匹配」→ uncertain，零写入。
      setup([llmTrack('2301', 'Jealous (伴奏)', 'Karaoke 伴奏专辑', 180_000), llmTrack('2302', 'Jealous (Instrumental)', 'Instrumental 专辑', 181_000)])
      llm.setHandler(() => ({ content: verdictContent(null, '候选全是伴奏/纯音乐版本') }))
      const none = await ctx.cli(['sync', 'soda', 'netease', '--yes', '--json'], llmEnv(llm.base))
      ctx.eq(none.code, 0, `LLM 判无匹配时同步应正常结束（stderr：${none.stderr.trim()}）`)
      ctx.eq(ctx.now().writes, 0, 'LLM 判无匹配必须零写入')
      ctx.eq(ctx.now().writeAttempts, 0, 'LLM 判无匹配不得发出写入请求')
      ctx.eq(itemOf(none)?.state, 'uncertain', 'LLM 判无匹配必须记为存疑')
      ctx.check(String(itemOf(none)?.reason ?? '').includes('LLM 判定没有合适匹配'), `必须说明原因（实际 ${String(itemOf(none)?.reason)}）`)

      // 3) LLM 鉴权失败（401）：降级为 uncertain，零写入。
      setup([llmTrack('2401', 'Jealous', 'Jealous 原专辑'), llmTrack('2402', 'Jealous', '合集', 216_000)])
      llm.setHandler(() => ({ status: 401, raw: JSON.stringify({ error: { message: 'invalid api key' } }) }))
      const unauthorized = await ctx.cli(['sync', 'soda', 'netease', '--yes', '--json'], llmEnv(llm.base))
      ctx.eq(unauthorized.code, 0, `LLM 401 时同步应正常结束（stderr：${unauthorized.stderr.trim()}）`)
      ctx.eq(ctx.now().writes, 0, 'LLM 401 必须零写入')
      ctx.eq(itemOf(unauthorized)?.state, 'uncertain', 'LLM 401 必须记为存疑')
      ctx.check(String(itemOf(unauthorized)?.reason ?? '').includes('LLM 选曲不可用'), `必须说明 LLM 不可用（实际 ${String(itemOf(unauthorized)?.reason)}）`)

      // 4) LLM 超时：降级为 uncertain，零写入。
      setup([llmTrack('2401', 'Jealous', 'Jealous 原专辑'), llmTrack('2402', 'Jealous', '合集', 216_000)])
      llm.setHandler(() => ({ delayMs: 1_500, content: verdictContent('2401', '超时用例') }))
      const timeout = await ctx.cli(['sync', 'soda', 'netease', '--yes', '--json'], llmEnv(llm.base, { MUSICPILOT_LLM_TIMEOUT_MS: '200' }))
      ctx.eq(timeout.code, 0, `LLM 超时时同步应正常结束（stderr：${timeout.stderr.trim()}）`)
      ctx.eq(ctx.now().writes, 0, 'LLM 超时必须零写入')
      ctx.eq(itemOf(timeout)?.state, 'uncertain', 'LLM 超时必须记为存疑')

      // 5) LLM 幻觉：返回候选列表里不存在的 ID，必须被拒绝，零写入。
      setup([llmTrack('2501', 'Jealous', 'Jealous 原专辑'), llmTrack('2502', 'Jealous', '合集', 216_000)])
      llm.setHandler(() => ({ content: verdictContent('999999', '我编的 ID') }))
      const hallucinated = await ctx.cli(['sync', 'soda', 'netease', '--yes', '--json'], llmEnv(llm.base))
      ctx.eq(hallucinated.code, 0, `LLM 幻觉时同步应正常结束（stderr：${hallucinated.stderr.trim()}）`)
      ctx.eq(ctx.now().writes, 0, '幻觉 ID 必须零写入')
      ctx.eq(ctx.now().writeAttempts, 0, '幻觉 ID 不得发出写入请求')
      ctx.eq(itemOf(hallucinated)?.state, 'uncertain', '幻觉 ID 必须记为存疑')
      ctx.check(String(itemOf(hallucinated)?.reason ?? '').includes('不存在的 ID'), `必须说明幻觉被拒绝（实际 ${String(itemOf(hallucinated)?.reason)}）`)

      // 6) 严格 JSON 校验：只接受「整段恰好是一个 JSON 对象」（允许首尾空白，或整段被单个 ```json 围栏包住）。
      //    夹带垃圾文本、多个 JSON、顶层数组/null/字符串/数字 一律拒绝 → uncertain，零写入。
      const strictCases: Array<{ label: string; content: string }> = [
        { label: '前置垃圾文本', content: `好的，我的判断是：${verdictContent('2601', '前置垃圾')}` },
        { label: '后置垃圾文本', content: `${verdictContent('2601', '后置垃圾')}（以上）` },
        { label: '围栏后还有文本', content: `\`\`\`json\n${verdictContent('2601', '围栏后有文本')}\n\`\`\`\n补充说明` },
        { label: '两个围栏', content: `\`\`\`json\n${verdictContent('2601', '第一个')}\n\`\`\`\n\`\`\`json\n${verdictContent('2601', '第二个')}\n\`\`\`` },
        { label: '顶层数组', content: JSON.stringify([{ selectedId: '2601', reason: '数组' }]) },
        { label: '顶层 null', content: 'null' },
        { label: '顶层字符串', content: JSON.stringify(verdictContent('2601', '字符串')) },
        { label: '顶层数字', content: '42' },
      ]
      for (const item of strictCases) {
        setup([llmTrack('2601', 'Jealous', 'Jealous 原专辑', 215_000), llmTrack('2602', 'Jealous', 'Greatest Hits 合集', 216_000)])
        llm.setHandler(() => ({ content: item.content }))
        const rejected = await ctx.cli(['sync', 'soda', 'netease', '--yes', '--json'], llmEnv(llm.base))
        ctx.eq(rejected.code, 0, `${item.label}：同步应正常结束（stderr：${rejected.stderr.trim()}）`)
        ctx.eq(ctx.now().writes, 0, `${item.label}：必须零写入`)
        ctx.eq(ctx.now().writeAttempts, 0, `${item.label}：不得发出写入请求`)
        ctx.eq(itemOf(rejected)?.state, 'uncertain', `${item.label}：必须记为存疑`)
      }
      // 7) 唯一允许的宽松形式：整段恰好被单个 ```json 围栏包住（可带首尾空白）→ 正常选曲。
      setup([llmTrack('2701', 'Jealous', 'Jealous 原专辑', 215_000), llmTrack('2702', 'Jealous', 'Greatest Hits 合集', 216_000)])
      llm.setHandler(() => ({ content: `\n  \`\`\`json\n${verdictContent('2701', '围栏包裹的原专辑版')}\n\`\`\`  \n` }))
      const fenced = await ctx.cli(['sync', 'soda', 'netease', '--yes', '--json'], llmEnv(llm.base))
      ctx.eq(fenced.code, 0, `单个围栏应被接受（stderr：${fenced.stderr.trim()}）`)
      ctx.eq(ctx.now().writes, 1, '单个围栏包裹的合法 JSON 必须正常写入 1 首')
      ctx.eq(ctx.now().writeIds.join(','), '2701', '写入的必须是 LLM 选中的原专辑版本')
      ctx.eq(itemOf(fenced)?.state, 'ready', '单个围栏包裹的合法 JSON 应判为可新增')

      assertNoDestructive(ctx, 'LLM 选曲')
      ctx.note('LLM 选中原专辑版写入 1 首；无匹配 / 401 / 超时 / 幻觉 ID / 非严格 JSON 一律零写入')
    } finally {
      await llm.close()
    }
  },
}

// ───────────────────────── 场景：checking 过渡态（缓存延迟不误判抑制） ─────────────────────────
const checkingLifecycle: Scenario = {
  name: 'checking-lifecycle',
  title: '已写入曲目在目标列表查无：先 checking；独立回读或再次见到即恢复 confirmed；连续两次可靠缺失才 suppressed',
  async run(ctx) {
    const { emu } = ctx
    const noWindow = { MUSICPILOT_CHECKING_WINDOW_MS: '0' }
    seedAccounts(emu)
    ctx.sessions()
    setFavs(emu, 'soda', ['A'])
    setFavs(emu, 'netease', [])
    setCatalog(emu, 'netease', ['A'])
    setFavs(emu, 'qq', [])
    const sodaA = idFor('soda', 'A')
    const neteaseA = idFor('netease', 'A')
    const first = await ctx.cli(['sync', 'soda', 'netease', '--yes', '--json'])
    ctx.eq(first.code, 0, `首次同步应成功（stderr：${first.stderr.trim()}）`)
    ctx.eq(ctx.stats().writes, 1, '首次同步写入 1 首')
    ctx.eq(ctx.entry(sodaA)?.state, 'confirmed', '写入后应为 confirmed')

    // 1) 平台缓存延迟：目标列表第一次读不到（写入后列表未刷新）→ 只能进入 checking，绝不能直接抑制。
    //    「目标列表」= /likelist + 「喜欢的音乐」歌单：两处都要隐藏才是真的查无。
    emu.faults.neteaseLikelistStaleIds = [neteaseA]
    emu.faults.neteaseLikelistStaleTimes = 1
    emu.faults.neteasePlaylistStaleIds = [neteaseA]
    emu.faults.neteasePlaylistStaleTimes = 1
    ctx.resetStats()
    const stale = await ctx.cli(['sync', 'soda', 'netease', '--yes', '--json'], noWindow)
    ctx.eq(stale.code, 0, `缓存延迟时同步应成功（stderr：${stale.stderr.trim()}）`)
    ctx.eq(ctx.now().writes, 0, 'checking 期间不得补写')
    ctx.eq(ctx.now().writeAttempts, 0, 'checking 期间不得发出写入请求')
    ctx.eq(ctx.entry(sodaA)?.state, 'checking', '一次查无只能进入 checking')
    ctx.eq(ctx.entry(sodaA)?.misses, 1, '首次查无必须把累计缺失落盘为 1')
    ctx.check(Array.isArray(stale.json?.checking) && stale.json.checking.includes(sodaA), '报告必须列出待复核条目')
    ctx.eq(stale.json?.suppressed?.length ?? 0, 0, '一次查无不得抑制')

    // 2) 列表仍陈旧，但按 ID 独立回读能读到 → 恢复 confirmed（缓存延迟，不是用户移出）。
    emu.faults.neteaseLikelistStaleIds = [neteaseA]
    emu.faults.neteaseLikelistStaleTimes = 1
    emu.faults.neteasePlaylistStaleIds = [neteaseA]
    emu.faults.neteasePlaylistStaleTimes = 1
    ctx.resetStats()
    const readback = await ctx.cli(['sync', 'soda', 'netease', '--yes', '--json'], noWindow)
    ctx.eq(readback.code, 0, `独立回读确认时同步应成功（stderr：${readback.stderr.trim()}）`)
    ctx.eq(ctx.entry(sodaA)?.state, 'confirmed', '独立回读确认在库后必须恢复 confirmed')
    ctx.check(
      Array.isArray(readback.json?.confirmedByReadback) && readback.json.confirmedByReadback.includes(sodaA),
      `报告必须包含回读确认（实际 ${JSON.stringify(readback.json?.confirmedByReadback)}）`,
    )
    ctx.eq(ctx.now().writes, 0, '恢复确认不得补写')

    // 3) 列表再次见到 → 保持 confirmed，零写入。
    ctx.resetStats()
    const seen = await ctx.cli(['sync', 'soda', 'netease', '--yes', '--json'], noWindow)
    ctx.eq(seen.code, 0, `再次见到时同步应成功（stderr：${seen.stderr.trim()}）`)
    ctx.eq(ctx.entry(sodaA)?.state, 'confirmed', '目标列表再次见到必须保持 confirmed')
    ctx.eq(ctx.now().writes, 0, '已确认的曲目不得重复写入')

    // 4) 用户真的把目标曲目移出：第一次可靠缺失 → checking；观察窗口内不得累计第二次缺失。
    emu.state.netease.favorites = []
    ctx.resetStats()
    const removed = await ctx.cli(['sync', 'soda', 'netease', '--yes', '--json'], noWindow)
    ctx.eq(removed.code, 0, `目标被移出后同步应成功（stderr：${removed.stderr.trim()}）`)
    ctx.eq(ctx.entry(sodaA)?.state, 'checking', '第一次查无必须先进入 checking')
    ctx.eq(ctx.entry(sodaA)?.misses, 1, '第一次查无累计缺失必须落盘为 1')
    ctx.eq(ctx.now().writes, 0, 'checking 期间不得补写')
    ctx.resetStats()
    const inWindow = await ctx.cli(['sync', 'soda', 'netease', '--yes', '--json'])
    ctx.eq(inWindow.code, 0, `观察窗口内同步应成功（stderr：${inWindow.stderr.trim()}）`)
    ctx.eq(ctx.entry(sodaA)?.state, 'checking', '观察窗口内必须保持 checking')
    ctx.eq(inWindow.json?.suppressed?.length ?? 0, 0, '观察窗口内不得抑制')
    ctx.eq(ctx.entry(sodaA)?.misses, 1, '观察窗口内不得累计第二次缺失（misses 必须保持 1）')
    ctx.eq(ctx.now().writes, 0, '观察窗口内不得补写')

    // 5) 第二次可靠缺失（窗口已过 + 独立回读仍不在库）→ suppressed，不再补写。
    ctx.resetStats()
    const suppressed = await ctx.cli(['sync', 'soda', 'netease', '--yes', '--json'], noWindow)
    ctx.eq(suppressed.code, 0, `第二次缺失时同步应成功（stderr：${suppressed.stderr.trim()}）`)
    ctx.eq(ctx.entry(sodaA)?.state, 'suppressed', '连续两次可靠缺失后必须转为 suppressed')
    ctx.check(Array.isArray(suppressed.json?.suppressed) && suppressed.json.suppressed.includes(sodaA), '报告必须包含被抑制的条目')
    ctx.eq(ctx.entry(sodaA)?.misses, 2, '落盘 misses 必须是 2（misses+1 与转 suppressed 单次原子落盘）')
    ctx.check(
      !ctx.entries().some(({ entry }) => entry.state === 'checking' && Number(entry.misses ?? 1) >= 2),
      '磁盘上不得出现 checking 且 misses >= CHECKING_MISS_LIMIT 的非法中间态（I3）',
    )
    ctx.check(
      String(ctx.entry(sodaA)?.reason ?? '').includes('连续 2 次可靠缺失'),
      `抑制理由必须与落盘 misses 完全一致（实际 ${String(ctx.entry(sodaA)?.reason)}）`,
    )
    ctx.eq(ctx.now().writes, 0, '抑制后不得补写')
    ctx.check(!emu.state.netease.favorites.some((track) => track.id === neteaseA), '目标仍不得被写回')
    assertNoDestructive(ctx, 'checking 过渡态')
    ctx.note('一次查无只进 checking；回读/再次见到恢复 confirmed；连续两次可靠缺失才 suppressed')
  },
}

// ───────────────────────── 场景：--only 精准同步 ─────────────────────────
const onlyFlag: Scenario = {
  name: 'only-flag',
  title: '--only：只处理指定的源曲目（可逗号分隔 / 重复传参），搜索上限不误写下一首；未知 ID 报错零写入',
  async run(ctx) {
    const { emu } = ctx
    seedAccounts(emu)
    ctx.sessions()
    setFavs(emu, 'soda', ['A', 'B', 'C'])
    setFavs(emu, 'netease', [])
    setCatalog(emu, 'netease', ['A', 'B', 'C'])
    setFavs(emu, 'qq', [])
    const sodaA = idFor('soda', 'A')
    const sodaB = idFor('soda', 'B')
    const sodaC = idFor('soda', 'C')
    const neteaseB = idFor('netease', 'B')
    // 预览：只应包含指定的 1 首。
    ctx.resetStats()
    const preview = await ctx.cli(['preview', 'soda', 'netease', '--only', sodaB, '--json'])
    ctx.eq(preview.code, 0, `预览应成功（stderr：${preview.stderr.trim()}）`)
    ctx.eq((preview.json?.items ?? []).length, 1, '预览只应包含 --only 指定的 1 首')
    ctx.eq(preview.json?.counts?.ready, 1, '指定的曲目应判为可新增')
    ctx.eq(ctx.now().writes, 0, '预览不得写入')
    // 同步：搜索上限 1 也不得顺延到下一首。
    ctx.resetStats()
    const syncB = await ctx.cli(['sync', 'soda', 'netease', '--yes', '--only', sodaB, '--search-limit', '1', '--json'])
    ctx.eq(syncB.code, 0, `同步应成功（stderr：${syncB.stderr.trim()}）`)
    ctx.eq(ctx.now().writes, 1, '只应写入 1 首')
    ctx.eq(ctx.now().writeIds.join(','), neteaseB, '写入的必须是 --only 指定的曲目')
    ctx.eq(ctx.entry(sodaB)?.state, 'confirmed', '指定曲目应落账为 confirmed')
    ctx.eq(ctx.entry(sodaA), undefined, '未指定的曲目不得产生账本记录')
    ctx.eq(ctx.entry(sodaC), undefined, '未指定的曲目不得产生账本记录')
    // 逗号分隔。
    ctx.resetStats()
    const two = await ctx.cli(['sync', 'soda', 'netease', '--yes', '--only', `${sodaA},${sodaC}`, '--json'])
    ctx.eq(two.code, 0, `逗号分隔应成功（stderr：${two.stderr.trim()}）`)
    ctx.eq(ctx.now().writes, 2, '逗号分隔的两个 ID 都应写入')
    // 重复传参。
    ctx.resetStats()
    const repeated = await ctx.cli(['preview', 'soda', 'netease', '--only', sodaA, '--only', sodaC, '--json'])
    ctx.eq(repeated.code, 0, `重复传参预览应成功（stderr：${repeated.stderr.trim()}）`)
    ctx.eq((repeated.json?.items ?? []).length, 2, '重复传参应合并为 2 首')
    // 未知 ID：直接报错，零写入。
    ctx.resetStats()
    const unknown = await ctx.cli(['sync', 'soda', 'netease', '--yes', '--only', '999999', '--json'])
    ctx.eq(unknown.code, 1, `未知 ID 必须报错（实际退出码 ${unknown.code}）`)
    ctx.check(unknown.stderr.includes('不在源「我喜欢」里'), `必须说明 ID 不在源列表里（stderr：${unknown.stderr.trim()}）`)
    ctx.eq(ctx.now().writes, 0, '未知 ID 必须零写入')
    ctx.eq(ctx.now().writeAttempts, 0, '未知 ID 不得发出写入请求')
    // --only 缺值：直接报错。
    const missing = await ctx.cli(['sync', 'soda', 'netease', '--yes', '--only', '--json'])
    ctx.eq(missing.code, 1, '--only 缺值必须报错')
    ctx.check(missing.stderr.includes('--only 需要源曲目 ID'), `必须提示 --only 用法（stderr：${missing.stderr.trim()}）`)
    assertNoDestructive(ctx, '--only')
    ctx.note('--only 只处理指定源曲目：搜索上限不误写下一首；未知 ID 报错零写入')
  },
}

// ───────────────────────── 场景：目标搜索限流退避 ─────────────────────────
const searchThrottle: Scenario = {
  name: 'search-throttle',
  title: '目标搜索限流：405/429 指数退避重试后继续；重试用尽必须报错并零写入（不得当成空结果）',
  async run(ctx) {
    const { emu } = ctx
    const arrange = (): void => {
      ctx.fresh()
      seedAccounts(emu)
      ctx.sessions()
      setFavs(emu, 'soda', ['A', 'B'])
      setFavs(emu, 'netease', [])
      setCatalog(emu, 'netease', ['A', 'B'])
      setFavs(emu, 'qq', [])
      ctx.resetStats()
    }
    const searchRequests = (): number => ctx.now().paths.filter((path) => /search/i.test(path)).length
    // 1) 前两次搜索被 405「操作频繁」：退避重试后成功，两首都应写入。
    arrange()
    emu.faults.searchRateLimitStatus = 405
    emu.faults.searchRateLimitTimes = 2
    emu.faults.searchRateLimitRetryAfter = false
    const retried = await ctx.cli(['sync', 'soda', 'netease', '--yes', '--json'], { MUSICPILOT_SEARCH_RETRY_LIMIT: '3' })
    ctx.eq(retried.code, 0, `退避重试后应成功（stderr：${retried.stderr.trim()}）`)
    ctx.eq(ctx.now().writes, 2, '限流退避后两首都应写入')
    ctx.eq(searchRequests(), 4, `2 次限流 + 2 次成功 = 4 次搜索请求（实际 ${searchRequests()}）`)
    ctx.eq(retried.json?.plan?.searchRetries, 2, '报告必须记录 2 次限流退避重试')
    // 2) 持续 429 且服务端要求 Retry-After：重试用尽必须报错、零写入，绝不当作「搜不到」。
    arrange()
    emu.faults.searchRateLimitStatus = 429
    emu.faults.searchRateLimitTimes = 10
    emu.faults.searchRateLimitRetryAfter = true
    const exhausted = await ctx.cli(['sync', 'soda', 'netease', '--yes', '--json'], { MUSICPILOT_SEARCH_RETRY_LIMIT: '1' })
    ctx.eq(exhausted.code, 1, `限流耗尽必须报错（实际退出码 ${exhausted.code}）`)
    ctx.check(exhausted.stderr.includes('限流'), `必须说明限流原因（stderr：${exhausted.stderr.trim()}）`)
    ctx.check(exhausted.stderr.includes('零写入'), `必须说明本轮零写入（stderr：${exhausted.stderr.trim()}）`)
    ctx.eq(exhausted.json, null, '失败时不得输出报告 JSON')
    ctx.eq(ctx.now().writes, 0, '限流耗尽必须零写入')
    ctx.eq(ctx.now().writeAttempts, 0, '限流耗尽不得发出写入请求')
    ctx.eq(ctx.entry(idFor('soda', 'A')), undefined, '限流耗尽不得产生账本记录')
    assertNoDestructive(ctx, '搜索限流')
    ctx.note('405/429 退避重试后继续；限流耗尽报错零写入，不当成空结果')
  },
}

/** 用独立进程占住作用域文件锁（真实跨进程边界），直到 release() 被调用。 */
let scopeLockHolderSeq = 0
async function holdScopeLock(dir: string, scope: string): Promise<{ release: () => Promise<void> }> {
  // 每次占锁用独立的放锁文件名：同一目录里多轮占锁时，上一轮的放锁文件不得让新一轮占锁进程立刻退出。
  scopeLockHolderSeq += 1
  const releaseFile = join(dir, `release-scope-lock-${scopeLockHolderSeq}`)
  const probe = join(dir, 'lock-holder.mjs')
  writeFileSync(
    probe,
    [
      `process.env.MUSICPILOT_STATE = ${JSON.stringify(dir)}`,
      `const { acquireLock } = await import(${JSON.stringify(join(ROOT, 'src/core/store.ts'))})`,
      `const { existsSync } = await import('node:fs')`,
      `const handle = await acquireLock(${JSON.stringify(scope)}, { timeoutMs: 10_000 })`,
      `console.log('ACQUIRED')`,
      `while (!existsSync(${JSON.stringify(releaseFile)})) await new Promise((resolve) => setTimeout(resolve, 25))`,
      `handle.release()`,
      `console.log('RELEASED')`,
      '',
    ].join('\n'),
  )
  const child = spawn(process.execPath, [probe], { cwd: ROOT, env: { ...process.env, MUSICPILOT_STATE: dir }, stdio: ['ignore', 'pipe', 'pipe'] })
  let out = ''
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`占锁进程 10s 内未取得锁：${out}`)), 10_000)
    child.stdout.on('data', (chunk) => {
      out += String(chunk)
      if (out.includes('ACQUIRED')) {
        clearTimeout(timer)
        resolve()
      }
    })
    child.stderr.on('data', (chunk) => {
      out += String(chunk)
    })
    child.on('exit', (code) => {
      clearTimeout(timer)
      reject(new Error(`占锁进程提前退出（code ${code}）：${out}`))
    })
  })
  return {
    release: async () => {
      writeFileSync(releaseFile, 'go')
      // 占锁进程可能已经自行退出：此时不能再等一个永远不会触发的 exit 事件。
      if (child.exitCode !== null || child.signalCode !== null) return
      await new Promise<void>((resolve) => child.on('exit', () => resolve()))
    },
  }
}

// ───────────────────────── 场景：过期抑制计划不得误杀（锁内复核） ─────────────────────────
const staleSuppressionPlan: Scenario = {
  name: 'stale-suppression-plan',
  title: '计划快照过期：等锁期间条目已恢复 confirmed 时，锁内复核必须放弃抑制（不累计缺失、零写入）',
  async run(ctx) {
    const { emu } = ctx
    const noWindow = { MUSICPILOT_CHECKING_WINDOW_MS: '0' }
    seedAccounts(emu)
    ctx.sessions()
    setFavs(emu, 'soda', ['A'])
    setFavs(emu, 'netease', [])
    setCatalog(emu, 'netease', ['A'])
    setFavs(emu, 'qq', [])
    const sodaA = idFor('soda', 'A')
    const first = await ctx.cli(['sync', 'soda', 'netease', '--yes', '--json'])
    ctx.eq(first.code, 0, `首次同步应成功（stderr：${first.stderr.trim()}）`)
    ctx.eq(ctx.entry(sodaA)?.state, 'confirmed', '写入后应为 confirmed')

    // 目标列表第一次查无 → checking（misses = 1）。
    emu.state.netease.favorites = []
    ctx.resetStats()
    const toChecking = await ctx.cli(['sync', 'soda', 'netease', '--yes', '--json'], noWindow)
    ctx.eq(toChecking.code, 0, `进入 checking 应成功（stderr：${toChecking.stderr.trim()}）`)
    ctx.eq(ctx.entry(sodaA)?.state, 'checking', '第一次查无必须先进入 checking')
    ctx.eq(ctx.entry(sodaA)?.misses, 1, '第一次查无累计缺失必须落盘为 1')
    ctx.eq(ctx.now().writes, 0, 'checking 期间不得补写')

    // 另一个进程占住作用域锁：CLI 先完成计划阶段（checking + 窗口已过 + 回读仍不在库 → 计划抑制），
    // 然后阻塞在文件锁上；此时模拟「并发进程已把条目恢复为 confirmed」。
    const scope = ctx.ledgers()[0]?.scope ?? ''
    ctx.check(scope.length > 0, '必须能拿到作用域名')
    const holder = await holdScopeLock(ctx.dir, scope)
    ctx.resetStats()
    const pending = ctx.cli(['sync', 'soda', 'netease', '--yes', '--json'], noWindow)
    // 计划阶段对网易云的 /likelist 至少两次（列表快照 + 按 ID 独立回读）：说明账本已被读成快照。
    const deadline = Date.now() + 20_000
    while (ctx.now().paths.filter((path) => path.includes('/likelist')).length < 2) {
      if (Date.now() > deadline) {
        await holder.release()
        throw new Error('20s 内未观察到计划阶段的两次 /likelist 请求')
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 25))
    }
    const patched = patchEntry(ctx.dir, sodaA, (entry) => ({
      ...entry,
      state: 'confirmed',
      misses: undefined,
      checkingSince: undefined,
      reason: '模拟并发恢复为 confirmed',
      updatedAt: Date.now(),
    }))
    ctx.check(patched, '必须能改写账本以模拟并发恢复')
    await holder.release()
    const run = await pending
    ctx.eq(run.code, 0, `放锁后同步应正常结束（stderr：${run.stderr.trim()}）`)
    ctx.eq(ctx.entry(sodaA)?.state, 'confirmed', '锁内复核发现已恢复 confirmed：绝不能抑制')
    ctx.eq(ctx.entry(sodaA)?.misses, undefined, '过期计划不得累计缺失（misses 必须保持未累计）')
    ctx.eq((run.json?.suppressed ?? []).length, 0, '报告不得把过期计划报成抑制')
    ctx.eq(ctx.now().writes, 0, '本轮必须零写入')
    ctx.eq(ctx.now().writeAttempts, 0, '本轮不得发出写入请求')
    const staleItem = ((run.json?.skipped ?? []) as Json[]).find((item) => item.sourceId === sodaA)
    ctx.check(Boolean(staleItem), `报告必须如实记录这条过期计划（实际 ${JSON.stringify(run.json?.skipped)}）`)
    ctx.check(String(staleItem?.reason ?? '').includes('计划快照已过期'), `必须说明计划快照已过期（实际 ${String(staleItem?.reason)}）`)
    assertNoDestructive(ctx, '过期抑制计划')
    ctx.note('锁内复核：等锁期间已恢复 confirmed 的条目不被抑制、不累计缺失、零写入')
  },
}

// ───────────────────────── 场景：--only 显式传入但无有效 ID ─────────────────────────
const onlyFlagEmpty: Scenario = {
  name: 'only-flag-empty',
  title: '--only 显式传入却解析不出任何有效 ID（空串 / 只有分隔符 / 重复传参）：必须报错退出且零写入，绝不放宽成全量',
  async run(ctx) {
    const { emu } = ctx
    seedAccounts(emu)
    ctx.sessions()
    setFavs(emu, 'soda', ['A', 'B', 'C'])
    setFavs(emu, 'netease', [])
    setCatalog(emu, 'netease', ['A', 'B', 'C'])
    setFavs(emu, 'qq', [])
    const sodaB = idFor('soda', 'B')
    const neteaseB = idFor('netease', 'B')
    const invalid: string[][] = [
      ['--only', ''],
      ['--only', ' , '],
      ['--only', ','],
      ['--only', '  '],
      ['--only', '', '--only', ' , '],
    ]
    for (const args of invalid) {
      for (const command of [
        ['sync', 'soda', 'netease', '--yes', ...args, '--json'],
        ['preview', 'soda', 'netease', ...args, '--json'],
      ]) {
        ctx.resetStats()
        const run = await ctx.cli(command)
        ctx.eq(run.code, 1, `${command.join(' ')}：必须报错退出（实际退出码 ${run.code}）`)
        ctx.check(run.stderr.includes('--only'), `${command.join(' ')}：必须说明 --only 有误（stderr：${run.stderr.trim()}）`)
        ctx.eq(run.json, null, `${command.join(' ')}：不得输出报告 JSON`)
        ctx.eq(ctx.now().writes, 0, `${command.join(' ')}：必须零写入`)
        ctx.eq(ctx.now().writeAttempts, 0, `${command.join(' ')}：不得发出写入请求`)
        ctx.eq(ctx.entries().length, 0, `${command.join(' ')}：不得产生任何账本记录（绝不能放宽成全量同步）`)
      }
    }
    // 正常路径不得被一起禁掉：合法 --only 仍然只写指定的那一首。
    ctx.resetStats()
    const ok = await ctx.cli(['sync', 'soda', 'netease', '--yes', '--only', sodaB, '--json'])
    ctx.eq(ok.code, 0, `合法 --only 应成功（stderr：${ok.stderr.trim()}）`)
    ctx.eq(ctx.now().writes, 1, '合法 --only 仍应写入 1 首')
    ctx.eq(ctx.now().writeIds.join(','), neteaseB, '写入的必须是 --only 指定的曲目')
    assertNoDestructive(ctx, '--only 无有效 ID')
    ctx.note('显式 --only 无有效 ID：报错退出、零写入、零账本记录；合法 --only 不受影响')
  },
}

/**
 * 用独立进程验证账本层「misses+1 与转 suppressed 单次原子落盘」：
 * 父进程不加载被测模块（否则 ledgerSaveStats 会被父进程自己的落盘污染计数）。
 */
async function probeLedgerAtomic(dir: string, scope: string, sourceId: string): Promise<{ ok: boolean; out: string; json: Json }> {
  const probe = join(dir, 'ledger-atomic-probe.mjs')
  writeFileSync(
    probe,
    [
      `process.env.MUSICPILOT_STATE = ${JSON.stringify(dir)}`,
      `const { readFileSync } = await import('node:fs')`,
      `const { openLedger, markChecking, bumpCheckingMiss, ledgerSaveStats, CHECKING_MISS_LIMIT } = await import(${JSON.stringify(join(ROOT, 'src/core/ledger.ts'))})`,
      `const { ledgerFile } = await import(${JSON.stringify(join(ROOT, 'src/core/store.ts'))})`,
      `const file = ledgerFile(${JSON.stringify(scope)})`,
      `const readDisk = () => JSON.parse(readFileSync(file, 'utf8'))`,
      `const illegal = (ledger) => Object.values(ledger.entries ?? {}).filter((entry) => entry.state === 'checking' && (entry.misses ?? 1) >= CHECKING_MISS_LIMIT).length`,
      `const ledger = openLedger(${JSON.stringify(scope)})`,
      `const before = ledger.entries[${JSON.stringify(sourceId)}]`,
      `if (!before || before.state !== 'confirmed') { console.log(JSON.stringify({ error: 'entry not confirmed', state: before?.state ?? null })); process.exit(1) }`,
      `const now = Date.now()`,
      `markChecking(ledger, ${JSON.stringify(sourceId)}, '探针：首次查无', now)`,
      `const afterChecking = readDisk()`,
      `const illegalBefore = illegal(afterChecking)`,
      `ledgerSaveStats.saves = 0`,
      `const bumped = bumpCheckingMiss(ledger, ${JSON.stringify(sourceId)}, '探针：第二次可靠缺失', '探针：连续 2 次可靠缺失（阈值 2 次）且按 ID 独立回读确认仍不在库：转为抑制，不再补写', now + 1)`,
      `const saves = ledgerSaveStats.saves`,
      `const disk = readDisk()`,
      `const diskEntry = disk.entries[${JSON.stringify(sourceId)}]`,
      `console.log(JSON.stringify({ checkingState: afterChecking.entries[${JSON.stringify(sourceId)}].state, checkingMisses: afterChecking.entries[${JSON.stringify(sourceId)}].misses ?? null, illegalBefore, saves, state: bumped.state, misses: bumped.misses ?? null, checkingSince: bumped.checkingSince ?? null, diskState: diskEntry.state, diskMisses: diskEntry.misses ?? null, diskCheckingSince: diskEntry.checkingSince ?? null, illegalOnDisk: illegal(disk) }))`,
      '',
    ].join('\n'),
  )
  const child = spawn(process.execPath, [probe], { cwd: ROOT, env: { ...process.env, MUSICPILOT_STATE: dir }, stdio: ['ignore', 'pipe', 'pipe'] })
  let out = ''
  child.stdout.on('data', (chunk) => {
    out += String(chunk)
  })
  child.stderr.on('data', (chunk) => {
    out += String(chunk)
  })
  const code = await new Promise<number>((resolve) => child.on('exit', (value) => resolve(value ?? 1)))
  const line = out
    .split('\n')
    .map((item) => item.trim())
    .filter((item) => item.startsWith('{'))
    .pop()
  let json: Json = null
  try {
    json = line ? (JSON.parse(line) as Json) : null
  } catch {
    json = null
  }
  return { ok: code === 0 && json !== null && json.error === undefined, out: out.trim(), json }
}

// ───────────────────────── 场景：ABA 跨轮 checkingSince + 单次原子落盘 ─────────────────────────
const checkingAbaAtomic: Scenario = {
  name: 'checking-aba-atomic',
  title: 'ABA 防护与单次原子落盘：锁内复核必须核对 checkingSince（跨轮不抑制）；misses+1 与转 suppressed 只落盘一次，磁盘绝不出现 checking 且 misses>=2',
  async run(ctx) {
    const { emu } = ctx
    const noWindow = { MUSICPILOT_CHECKING_WINDOW_MS: '0' }
    const sodaA = idFor('soda', 'A')
    const arrange = (): void => {
      ctx.fresh()
      seedAccounts(emu)
      ctx.sessions()
      setFavs(emu, 'soda', ['A'])
      setFavs(emu, 'netease', [])
      setCatalog(emu, 'netease', ['A'])
      setFavs(emu, 'qq', [])
    }
    /** 写入一次再让目标列表查无，返回该轮 checking 的 checkingSince。 */
    const enterChecking = async (): Promise<number> => {
      const write = await ctx.cli(['sync', 'soda', 'netease', '--yes', '--json'])
      ctx.eq(write.code, 0, `首次同步应成功（stderr：${write.stderr.trim()}）`)
      ctx.eq(ctx.entry(sodaA)?.state, 'confirmed', '写入后应为 confirmed')
      emu.state.netease.favorites = []
      ctx.resetStats()
      const toChecking = await ctx.cli(['sync', 'soda', 'netease', '--yes', '--json'], noWindow)
      ctx.eq(toChecking.code, 0, `进入 checking 应成功（stderr：${toChecking.stderr.trim()}）`)
      ctx.eq(ctx.entry(sodaA)?.state, 'checking', '第一次查无必须先进入 checking')
      ctx.eq(ctx.entry(sodaA)?.misses, 1, '第一次查无累计缺失必须落盘为 1')
      ctx.eq(ctx.now().writes, 0, 'checking 期间不得补写')
      const since = Number(ctx.entry(sodaA)?.checkingSince ?? 0)
      ctx.check(since > 0, 'checking 条目必须落盘 checkingSince')
      return since
    }
    /** 占锁启动一轮 sync，等计划阶段完成（两次 /likelist）后改写账本，再放锁等它结束。 */
    const runWithPatchedLedger = async (env: Record<string, string>, patch: (entry: Json) => Json): Promise<Run> => {
      const scope = ctx.ledgers()[0]?.scope ?? ''
      ctx.check(scope.length > 0, '必须能拿到作用域名')
      const holder = await holdScopeLock(ctx.dir, scope)
      ctx.resetStats()
      const pending = ctx.cli(['sync', 'soda', 'netease', '--yes', '--json'], env)
      const deadline = Date.now() + 20_000
      while (ctx.now().paths.filter((path) => path.includes('/likelist')).length < 2) {
        if (Date.now() > deadline) {
          await holder.release()
          throw new Error('20s 内未观察到计划阶段的两次 /likelist 请求')
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 25))
      }
      const patched = patchEntry(ctx.dir, sodaA, patch)
      ctx.check(patched, '必须能改写账本以模拟并发进入新一轮 checking')
      await holder.release()
      return pending
    }

    // 1) 账本层：misses+1 与转 suppressed 必须是单次原子更新 + 单次落盘（磁盘永不出现 checking 且 misses>=2）。
    arrange()
    const write = await ctx.cli(['sync', 'soda', 'netease', '--yes', '--json'])
    ctx.eq(write.code, 0, `首次同步应成功（stderr：${write.stderr.trim()}）`)
    ctx.eq(ctx.entry(sodaA)?.state, 'confirmed', '写入后应为 confirmed')
    const scope = ctx.ledgers()[0]?.scope ?? ''
    ctx.check(scope.length > 0, '必须能拿到作用域名')
    const probe = await probeLedgerAtomic(ctx.dir, scope, sodaA)
    ctx.check(probe.ok, `账本原子性探针必须成功（${probe.out}）`)
    ctx.eq(probe.json?.checkingState, 'checking', '探针：首次查无后磁盘必须是 checking')
    ctx.eq(probe.json?.checkingMisses, 1, '探针：首次查无后磁盘 misses 必须是 1')
    ctx.eq(probe.json?.illegalBefore, 0, '探针：checking 且 misses=1 是合法态（I3）')
    ctx.eq(probe.json?.saves, 1, '探针：misses+1 与转 suppressed 只能落盘一次（单次 saveLedger rename）')
    ctx.eq(probe.json?.state, 'suppressed', '探针：达到阈值必须转 suppressed')
    ctx.eq(probe.json?.misses, 2, '探针：返回的 misses 必须是 2')
    ctx.eq(probe.json?.checkingSince, null, '探针：转抑制后不得残留 checkingSince')
    ctx.eq(probe.json?.diskState, 'suppressed', '探针：磁盘必须已经是 suppressed（不得先落盘 checking 且 misses=2）')
    ctx.eq(probe.json?.diskMisses, 2, '探针：磁盘 misses 必须是 2')
    ctx.eq(probe.json?.diskCheckingSince, null, '探针：磁盘不得残留 checkingSince')
    ctx.eq(probe.json?.illegalOnDisk, 0, '探针：磁盘上不得出现 checking 且 misses >= CHECKING_MISS_LIMIT 的非法中间态')
    ctx.eq(ctx.entry(sodaA)?.state, 'suppressed', '探针落盘后父进程读到的状态必须是 suppressed')
    ctx.eq(ctx.entry(sodaA)?.misses, 2, '探针落盘后父进程读到的 misses 必须是 2')

    // 2) ABA：等锁期间条目已恢复并进入新一轮 checking（checkingSince 与计划不一致）→ 必须放弃抑制。
    arrange()
    const originalSince = await enterChecking()
    const aba = await runWithPatchedLedger(noWindow, (entry) => ({
      ...entry,
      state: 'checking',
      misses: 1,
      checkingSince: originalSince - 60_000,
      reason: '模拟并发恢复后进入新一轮 checking',
      updatedAt: Date.now(),
    }))
    ctx.eq(aba.code, 0, `放锁后同步应正常结束（stderr：${aba.stderr.trim()}）`)
    ctx.eq(ctx.entry(sodaA)?.state, 'checking', '跨轮 checkingSince 不一致：绝不能抑制')
    ctx.eq(ctx.entry(sodaA)?.misses, 1, '跨轮 checkingSince 不一致：不得累计第二次缺失')
    ctx.eq(Number(ctx.entry(sodaA)?.checkingSince ?? 0), originalSince - 60_000, '不得改写新一轮 checking 的 checkingSince')
    ctx.eq((aba.json?.suppressed ?? []).length, 0, '报告不得把跨轮计划报成抑制')
    ctx.eq(ctx.now().writes, 0, '本轮必须零写入')
    ctx.eq(ctx.now().writeAttempts, 0, '本轮不得发出写入请求')
    const abaItem = ((aba.json?.skipped ?? []) as Json[]).find((item) => item.sourceId === sodaA)
    ctx.check(Boolean(abaItem), `报告必须如实记录这条过期计划（实际 ${JSON.stringify(aba.json?.skipped)}）`)
    ctx.check(String(abaItem?.reason ?? '').includes('计划快照已过期'), `必须说明计划快照已过期（实际 ${String(abaItem?.reason)}）`)
    ctx.check(Array.isArray(aba.json?.checking) && aba.json.checking.includes(sodaA), '报告必须把它列为待复核（仍在 checking）')

    // 3) ABA：等锁期间进入新一轮 checking 且观察窗口未过 → 同样必须放弃抑制。
    arrange()
    await enterChecking()
    const aged = patchEntry(ctx.dir, sodaA, (entry) => ({ ...entry, checkingSince: Date.now() - 300_000, updatedAt: Date.now() }))
    ctx.check(aged, '必须能把 checkingSince 推到观察窗口之外')
    const freshSince = Date.now()
    const newRound = await runWithPatchedLedger({}, (entry) => ({
      ...entry,
      state: 'checking',
      misses: 1,
      checkingSince: freshSince,
      reason: '模拟并发恢复后进入新一轮 checking',
      updatedAt: freshSince,
    }))
    ctx.eq(newRound.code, 0, `放锁后同步应正常结束（stderr：${newRound.stderr.trim()}）`)
    ctx.eq(ctx.entry(sodaA)?.state, 'checking', '新一轮 checking 仍在观察窗口内：绝不能抑制')
    ctx.eq(ctx.entry(sodaA)?.misses, 1, '不得累计第二次缺失')
    ctx.eq(Number(ctx.entry(sodaA)?.checkingSince ?? 0), freshSince, '不得改写新一轮 checking 的 checkingSince')
    ctx.eq((newRound.json?.suppressed ?? []).length, 0, '报告不得报成抑制')
    ctx.eq(ctx.now().writes, 0, '本轮必须零写入')
    ctx.eq(ctx.now().writeAttempts, 0, '本轮不得发出写入请求')
    const newRoundItem = ((newRound.json?.skipped ?? []) as Json[]).find((item) => item.sourceId === sodaA)
    ctx.check(Boolean(newRoundItem), `报告必须如实记录这条过期计划（实际 ${JSON.stringify(newRound.json?.skipped)}）`)
    ctx.check(String(newRoundItem?.reason ?? '').includes('计划快照已过期'), `必须说明计划快照已过期（实际 ${String(newRoundItem?.reason)}）`)
    assertNoDestructive(ctx, 'ABA 跨轮 checking')
    ctx.note('锁内复核必须核对 checkingSince 与观察窗口：跨轮或窗口未过一律不累计、不抑制、零写入；misses+1 与转 suppressed 单次原子落盘')
  },
}

// ───────────────────────── 场景：watch --once 自动多向增量同步（不重复写） ─────────────────────────
const watchAutoSync: Scenario = {
  name: 'watch-auto-sync',
  title: 'watch --once 自动多向增量同步；无新增喜欢时零写入、零写入请求',
  async run(ctx) {
    const { emu } = ctx
    seedAccounts(emu)
    ctx.sessions()
    setFavs(emu, 'soda', ['A', 'B'])
    setFavs(emu, 'netease', ['C'])
    setFavs(emu, 'qq', ['D'])
    for (const platform of PLATFORM_LIST) setCatalog(emu, platform, ['A', 'B', 'C', 'D'])

    // 第一轮：三个平台都是首次入库，全部算新增喜欢 → 六个方向都要增量同步。
    ctx.resetStats()
    const first = await ctx.cli(['watch', '--once', '--backfill', '--json'])
    ctx.eq(first.code, 0, `首轮巡检应成功（stderr：${first.stderr.trim()}）`)
    const round = first.json?.rounds?.[0]
    ctx.check(round !== undefined && round !== null, '必须返回一轮巡检结果')
    ctx.eq(round?.directions?.length, 6, '必须巡检全部 6 个方向')
    for (const item of round?.platforms ?? []) {
      ctx.check(item.logged === true && item.paused === false, `${item.label} 首轮必须正常监听（实际 ${item.message}）`)
    }
    const written = (from: PlatformName, to: PlatformName): Json =>
      (round?.directions ?? []).find((item: Json) => item.from === from && item.to === to)
    // 方向之间有先后依赖（后一个方向会看到前一个方向刚写进去的曲目），
    // 所以只断言「六个方向全部真的同步了」与「合计写入次数」，不假设每首落在哪个方向。
    for (const [from, to] of [
      ['soda', 'netease'],
      ['soda', 'qq'],
      ['netease', 'soda'],
      ['netease', 'qq'],
      ['qq', 'soda'],
      ['qq', 'netease'],
    ] as const) {
      ctx.eq(written(from, to)?.status, 'synced', `${from} → ${to} 必须同步`)
    }
    const totalWritten = (round?.directions ?? []).reduce((sum: number, item: Json) => sum + Number(item.written ?? 0), 0)
    ctx.eq(totalWritten, 8, '六个方向合计应写入 8 首（4 首曲目 × 其余 2 个平台）')
    ctx.eq(ctx.now().writes, 8, '首轮合计应写入 8 次')
    for (const platform of PLATFORM_LIST) {
      ctx.eq(emu.state[platform].favorites.length, 4, `${platform} 首轮后应有 4 首喜欢`)
      const ids = emu.state[platform].favorites.map((track) => track.id)
      ctx.eq(new Set(ids).size, ids.length, `${platform} 不得出现重复收藏`)
    }

    // 第二轮：没有任何新增喜欢 → 不得写入，也不得发出任何写入请求。
    ctx.resetStats()
    const second = await ctx.cli(['watch', '--once', '--backfill', '--json'])
    ctx.eq(second.code, 0, `第二轮巡检应成功（stderr：${second.stderr.trim()}）`)
    ctx.eq(ctx.now().writes, 0, '无新增喜欢时不得写入')
    ctx.eq(ctx.now().writeAttempts, 0, '无新增喜欢时不得发出任何写入请求')
    for (const item of second.json?.rounds?.[0]?.directions ?? []) {
      ctx.eq(item.status, 'skipped', `${item.from} → ${item.to} 无新增喜欢时必须跳过（实际 ${item.message}）`)
    }
    for (const item of second.json?.rounds?.[0]?.platforms ?? []) {
      ctx.eq(item.newLikes, 0, `${item.label} 第二轮不得把已有曲目再算成新增`)
    }

    // 第三轮：只有汽水新增一首 → 只同步汽水出发的两个方向，且每首只写一次。
    ctx.resetStats()
    for (const platform of PLATFORM_LIST) setCatalog(emu, platform, ['A', 'B', 'C', 'D', 'P1'])
    emu.state.soda.favorites = [...emu.state.soda.favorites, emuTrack('soda', 'P1')]
    const third = await ctx.cli(['watch', '--once', '--backfill', '--json'])
    ctx.eq(third.code, 0, `第三轮巡检应成功（stderr：${third.stderr.trim()}）`)
    const thirdRound = third.json?.rounds?.[0]
    ctx.eq(thirdRound?.platforms?.find((item: Json) => item.platform === 'soda')?.newLikes, 1, '汽水应识别出 1 首新增')
    ctx.eq(thirdRound?.platforms?.find((item: Json) => item.platform === 'netease')?.newLikes, 0, '网易云不得把旧曲目算成新增')
    ctx.eq(thirdRound?.platforms?.find((item: Json) => item.platform === 'qq')?.newLikes, 0, 'QQ 不得把旧曲目算成新增')
    ctx.eq(thirdRound?.directions?.find((item: Json) => item.from === 'soda' && item.to === 'netease')?.status, 'synced', '汽水 → 网易云 必须同步')
    ctx.eq(thirdRound?.directions?.find((item: Json) => item.from === 'soda' && item.to === 'qq')?.status, 'synced', '汽水 → QQ 必须同步')
    for (const item of thirdRound?.directions ?? []) {
      if (item.from !== 'soda') ctx.eq(item.status, 'skipped', `${item.from} → ${item.to} 源无新增时必须跳过`)
    }
    ctx.eq(ctx.now().writes, 2, '只有汽水新增时只应写 2 次')
    ctx.eq(
      emu.state.netease.favorites.filter((track) => track.id === idFor('netease', 'P1')).length,
      1,
      '网易云里新增曲目只能有一份（不重复写）',
    )
    ctx.eq(
      emu.state.qq.favorites.filter((track) => track.id === idFor('qq', 'P1')).length,
      1,
      'QQ 里新增曲目只能有一份（不重复写）',
    )
    assertNoDestructive(ctx, 'watch 自动同步')
    ctx.note('watch --once：首轮六向增量同步 8 次写入；无新增时零写入零请求；单平台新增只同步该平台出发的方向')
  },
}

// ───────────────────────── 场景：统一本地喜欢库 state/library.json ─────────────────────────
const libraryLedger: Scenario = {
  name: 'library-ledger',
  title: '统一本地喜欢库 state/library.json：0600 原子落盘、跨平台映射、重复同步不重复记账',
  async run(ctx) {
    const { emu } = ctx
    seedAccounts(emu)
    ctx.sessions()
    setFavs(emu, 'soda', ['A'])
    setFavs(emu, 'netease', [])
    setFavs(emu, 'qq', [])
    for (const platform of PLATFORM_LIST) setCatalog(emu, platform, ['A'])

    const first = await ctx.cli(['sync', 'soda', 'netease', '--yes', '--json'])
    ctx.eq(first.code, 0, `汽水 → 网易云 同步应成功（stderr：${first.stderr.trim()}）`)
    const second = await ctx.cli(['sync', 'soda', 'qq', '--yes', '--json'])
    ctx.eq(second.code, 0, `汽水 → QQ 同步应成功（stderr：${second.stderr.trim()}）`)

    const file = join(ctx.dir, 'library.json')
    ctx.check(existsSync(file), 'state/library.json 必须在同步后落盘')
    ctx.eq(statSync(file).mode & 0o777, 0o600, 'library.json 权限必须是 0600')
    const leftovers = readdirSync(ctx.dir).filter((name) => name.startsWith('library.json.'))
    ctx.eq(leftovers.length, 0, `原子落盘后不得残留临时文件（实际 ${JSON.stringify(leftovers)}）`)
    const library = JSON.parse(readFileSync(file, 'utf8')) as Json
    ctx.eq(library.version, 1, '库版本必须是 1')
    ctx.check(typeof library.updatedAt === 'number' && library.updatedAt > 0, '必须记录 updatedAt')
    const entry = (library.tracks as Json[]).find((item) => item.title === SONGS.A.title)
    ctx.check(entry !== undefined, '库里必须有这首曲目')
    ctx.check(typeof entry?.key === 'string' && entry.key.length > 0, '必须记录规范键')
    ctx.check(typeof entry?.firstSeenAt === 'number' && entry.firstSeenAt > 0, '必须记录首次发现时间')
    ctx.check(Array.isArray(entry?.sources) && entry.sources.includes('soda'), '来源平台必须包含汽水')
    ctx.eq(entry?.platforms?.soda?.trackId, idFor('soda', 'A'), '汽水映射必须记平台曲目 ID')
    ctx.eq(entry?.platforms?.soda?.status, 'present', '源平台记录必须是 present')
    ctx.eq(entry?.platforms?.netease?.trackId, idFor('netease', 'A'), '网易云映射必须记平台曲目 ID')
    ctx.eq(entry?.platforms?.netease?.status, 'synced', '已写入的目标必须是 synced')
    ctx.eq(entry?.platforms?.qq?.trackId, idFor('qq', 'A'), 'QQ 映射必须记平台曲目 ID')
    ctx.eq(entry?.platforms?.qq?.status, 'synced', '已写入的目标必须是 synced')
    ctx.eq(entry?.platforms?.netease?.title, SONGS.A.title, '映射记录必须带标题')
    ctx.eq(entry?.platforms?.netease?.artist, SONGS.A.artist, '映射记录必须带艺人')
    ctx.eq(entry?.platforms?.netease?.ms, SONGS.A.ms, '映射记录必须带时长')

    // CLI 只读查看。
    const view = await ctx.cli(['library', '--json'])
    ctx.eq(view.code, 0, `library --json 应成功（stderr：${view.stderr.trim()}）`)
    ctx.eq(view.json?.summary?.tracks, 1, '库里应只有 1 首曲目')
    ctx.eq(view.json?.summary?.multiPlatform, 1, '这首应算多平台已铺开')
    ctx.eq(view.json?.summary?.byPlatform?.soda, 1, '汽水计数应为 1')
    ctx.eq(view.json?.summary?.byPlatform?.netease, 1, '网易云计数应为 1')
    ctx.eq(view.json?.summary?.byPlatform?.qq, 1, 'QQ 计数应为 1')
    ctx.eq(view.json?.summary?.byStatus?.present, 1, 'present 计数应为 1')
    ctx.eq(view.json?.summary?.byStatus?.synced, 2, 'synced 计数应为 2')
    ctx.eq(view.json?.tracks?.length, 1, '曲目列表长度应为 1')

    // 重复同步：不得产生重复曲目，也不得重复写入。
    ctx.resetStats()
    const third = await ctx.cli(['sync', 'soda', 'netease', '--yes', '--json'])
    ctx.eq(third.code, 0, `重复同步应成功（stderr：${third.stderr.trim()}）`)
    ctx.eq(ctx.now().writes, 0, '重复同步不得再次写入')
    const again = JSON.parse(readFileSync(file, 'utf8')) as Json
    ctx.eq((again.tracks as Json[]).length, 1, '重复同步不得产生重复曲目')
    ctx.eq(again.tracks[0]?.platforms?.netease?.status, 'synced', '重复同步后映射状态必须保持 synced')
    assertNoDestructive(ctx, '本地喜欢库场景')
    ctx.note('library.json：0600 原子落盘无残留临时文件；一首曲目记三平台映射；重复同步不重复记账')
  },
}

// ───────────────────────── 场景：网易云 /login/refresh 会话保活 ─────────────────────────
const neteaseKeepalive: Scenario = {
  name: 'netease-keepalive-refresh',
  title: '网易云 /login/refresh 保活：新 Cookie 原子落盘 + 账号复核 + 按间隔节流；QQ/汽水只读探活',
  async run(ctx) {
    const { emu } = ctx
    seedAccounts(emu)
    ctx.sessions()
    setFavs(emu, 'soda', ['A'])
    setFavs(emu, 'netease', [])
    setFavs(emu, 'qq', [])
    for (const platform of PLATFORM_LIST) setCatalog(emu, platform, ['A'])
    const sessionFile = (platform: PlatformName): string => join(ctx.dir, 'sessions', `${platform}.json`)
    const readSession = (platform: PlatformName): Json => JSON.parse(readFileSync(sessionFile(platform), 'utf8')) as Json

    const first = await ctx.cli(['watch', '--once', '--backfill', '--json'])
    ctx.eq(first.code, 0, `首轮巡检应成功（stderr：${first.stderr.trim()}）`)
    ctx.eq(emu.stats.refreshes, 1, '首轮必须调用一次网易云 /login/refresh')
    ctx.check(emu.stats.paths.includes('GET /login/refresh'), '必须真的请求了 /login/refresh')
    const netease = readSession('netease')
    ctx.check(String(netease.cookie).includes('emu-refresh-1'), `网易云 Cookie 必须是刷新后的新值（实际 ${String(netease.cookie)}）`)
    ctx.check(typeof netease.lastRefreshedAt === 'number' && netease.lastRefreshedAt > 0, '必须记录 lastRefreshedAt')
    ctx.check(typeof netease.lastVerifiedAt === 'number' && netease.lastVerifiedAt > 0, '必须记录 lastVerifiedAt')
    ctx.check(netease.expired !== true, '保活成功后不得标记过期')
    ctx.eq(netease.accountId, '2001', '刷新后账号复核必须仍是同一账号')
    ctx.eq(statSync(sessionFile('netease')).mode & 0o777, 0o600, '会话文件权限必须是 0600')
    const keepalive = first.json?.rounds?.[0]?.keepalive ?? []
    ctx.eq(keepalive.find((item: Json) => item.platform === 'netease')?.action, 'refresh', '网易云保活动作必须是 refresh')
    ctx.eq(keepalive.find((item: Json) => item.platform === 'netease')?.ok, true, '网易云保活必须成功')
    ctx.eq(keepalive.find((item: Json) => item.platform === 'netease')?.changed, true, '网易云保活必须落盘新 Cookie')
    ctx.eq(keepalive.find((item: Json) => item.platform === 'qq')?.action, 'probe', 'QQ 只能只读探活（桥无续期端点）')
    ctx.eq(keepalive.find((item: Json) => item.platform === 'soda')?.action, 'probe', '汽水只能低频探活')
    for (const platform of ['qq', 'soda'] as const) {
      const session = readSession(platform)
      ctx.check(typeof session.lastVerifiedAt === 'number' && session.lastVerifiedAt > 0, `${platform} 必须记录 lastVerifiedAt`)
      ctx.check(session.lastRefreshedAt === undefined, `${platform} 不得伪造刷新时间`)
      ctx.check(String(session.cookie).startsWith('selftest-'), `${platform} 探活不得改写 Cookie`)
      ctx.check(session.expired !== true, `${platform} 探活通过后不得标记过期`)
    }

    // 第二轮：未到保活间隔 → 不得重复刷新（默认 6 小时）。
    const second = await ctx.cli(['watch', '--once', '--backfill', '--json'])
    ctx.eq(second.code, 0, `第二轮巡检应成功（stderr：${second.stderr.trim()}）`)
    ctx.eq(emu.stats.refreshes, 1, '未到保活间隔不得重复刷新')
    ctx.eq(
      second.json?.rounds?.[0]?.keepalive?.find((item: Json) => item.platform === 'netease')?.action,
      'skip',
      '未到间隔时保活必须跳过',
    )

    // 间隔设为 0：立即再次刷新，Cookie 再次更新。
    const third = await ctx.cli(['watch', '--once', '--backfill', '--json'], { MUSICPILOT_KEEPALIVE_INTERVAL_MS: '0' })
    ctx.eq(third.code, 0, `第三轮巡检应成功（stderr：${third.stderr.trim()}）`)
    ctx.eq(emu.stats.refreshes, 2, '间隔为 0 时必须再次刷新')
    ctx.check(String(readSession('netease').cookie).includes('emu-refresh-2'), '再次刷新后 Cookie 必须更新为新值')
    assertNoDestructive(ctx, '保活场景')
    ctx.note('网易云 /login/refresh：新 Cookie 落盘 + 账号复核 + 6 小时间隔节流；QQ/汽水只读探活只记 lastVerifiedAt')
  },
}

// ───────────────────────── 场景：单平台 401 失效不阻塞其他平台 ─────────────────────────
const platformAuthIsolation: Scenario = {
  name: 'platform-auth-isolation',
  title: '单平台 401 失效只暂停该平台：其余已登录平台继续监听与同步，绝不把失效当成空列表',
  async run(ctx) {
    const { emu } = ctx
    seedAccounts(emu)
    ctx.sessions()
    setFavs(emu, 'soda', ['A'])
    setFavs(emu, 'netease', ['B'])
    setFavs(emu, 'qq', ['C'])
    for (const platform of PLATFORM_LIST) setCatalog(emu, platform, ['A', 'B', 'C'])
    // 网易云整站 401：保活刷新、读列表、搜索、写入全部被拒。
    emu.faults.unauthorizedPaths = ['/login/refresh', '/user/account', '/likelist', '/song/detail', '/cloudsearch', '/like']

    ctx.resetStats()
    const run = await ctx.cli(['watch', '--once', '--backfill', '--json'])
    ctx.eq(run.code, 0, `单平台失效不得让整轮巡检失败退出（stderr：${run.stderr.trim()}）`)
    const round = run.json?.rounds?.[0]
    ctx.check(round !== undefined && round !== null, '必须返回一轮巡检结果')
    const netease = round?.platforms?.find((item: Json) => item.platform === 'netease')
    ctx.check(netease?.paused === true, '网易云必须被暂停')
    ctx.check(String(netease?.message).includes('重登'), `网易云必须提示需重新登录（实际 ${String(netease?.message)}）`)
    ctx.eq(round?.keepalive?.find((item: Json) => item.platform === 'netease')?.expired, true, '保活必须判定网易云已过期')
    ctx.check(
      (round?.alerts ?? []).some((alert: string) => alert.includes('网易云')),
      `必须产生网易云告警（实际 ${JSON.stringify(round?.alerts)}）`,
    )
    for (const platform of ['soda', 'qq'] as const) {
      const item = round?.platforms?.find((entry: Json) => entry.platform === platform)
      ctx.check(item?.logged === true && item?.paused === false, `${platform} 必须继续监听（实际 ${String(item?.message)}）`)
    }
    // 只有不涉及网易云的方向继续同步。
    ctx.eq(round?.directions?.find((item: Json) => item.from === 'soda' && item.to === 'qq')?.status, 'synced', '汽水 → QQ 必须照常同步')
    ctx.eq(round?.directions?.find((item: Json) => item.from === 'qq' && item.to === 'soda')?.status, 'synced', 'QQ → 汽水 必须照常同步')
    for (const item of round?.directions ?? []) {
      if (item.from === 'netease' || item.to === 'netease') {
        ctx.eq(item.status, 'skipped', `${item.from} → ${item.to} 涉及失效平台必须跳过（实际 ${item.message}）`)
      }
    }
    ctx.eq(ctx.now().writes, 2, '只应写入汽水 ↔ QQ 两个方向各 1 首')
    ctx.check(emu.state.netease.favorites.length === 1, '网易云侧不得被写入，也不得被清空')
    // 会话文件必须留下「已过期需重登」的痕迹。
    const session = JSON.parse(readFileSync(join(ctx.dir, 'sessions', 'netease.json'), 'utf8')) as Json
    ctx.eq(session.expired, true, '网易云会话必须标记为已过期')
    ctx.check(typeof session.expiredReason === 'string' && session.expiredReason.length > 0, '必须记录过期原因')
    // 绝不把鉴权失效当成空列表：本地喜欢库里不得出现网易云的任何记录。
    ctx.eq(round?.library?.byPlatform?.netease, 0, '鉴权失效绝不能被当成空列表入库')
    ctx.check((round?.library?.byPlatform?.soda ?? 0) >= 1, '汽水快照必须正常入库')
    ctx.check((round?.library?.byPlatform?.qq ?? 0) >= 1, 'QQ 快照必须正常入库')
    // doctor 也要看得到。
    const doctor = await ctx.cli(['doctor', '--json'])
    ctx.eq(
      doctor.json?.sessions?.find((item: Json) => item.platform === 'netease')?.expired,
      true,
      'doctor 必须展示网易云已过期需重登',
    )
    assertNoDestructive(ctx, '单平台失效场景')
    ctx.note('网易云整站 401：只暂停并标记过期，汽水↔QQ 照常同步；失效绝不被当成空列表')
  },
}

/** 取某一轮里某个有向对的结果（没有则 null）。 */
function directionOf(round: Json, from: PlatformName, to: PlatformName): Json {
  const list = (round?.directions ?? []) as Json[]
  return list.find((item: Json) => item.from === from && item.to === to) ?? null
}
/** 读某个平台的本地会话文件。 */
function readSessionFile(dir: string, platform: PlatformName): Json {
  return JSON.parse(readFileSync(join(dir, 'sessions', `${platform}.json`), 'utf8')) as Json
}

// ───────────────────────── 场景：目标平台首轮 503，恢复后必须补齐 ─────────────────────────
const watchOutageRecovery: Scenario = {
  name: 'watch-outage-recovery',
  title: 'watch：目标平台首轮 503 临时不可用只跳过该方向，下一轮恢复必须补齐此前没同步到该目标的曲目',
  async run(ctx) {
    const { emu } = ctx
    seedAccounts(emu)
    ctx.sessions()
    setFavs(emu, 'soda', ['A'])
    setFavs(emu, 'netease', [])
    setFavs(emu, 'qq', [])
    for (const platform of PLATFORM_LIST) setCatalog(emu, platform, ['A'])
    // 首轮：网易云读列表/详情/搜索/写入全部 503（账号查询与保活刷新仍可用）。
    emu.faults.unavailablePaths = ['/likelist', '/song/detail', '/cloudsearch', '/like']

    ctx.resetStats()
    const first = await ctx.cli(['watch', '--once', '--backfill', '--json'])
    ctx.eq(first.code, 0, `首轮巡检不得整体失败（stderr：${first.stderr.trim()}）`)
    const firstRound = first.json?.rounds?.[0]
    ctx.check(firstRound !== undefined && firstRound !== null, '必须返回一轮巡检结果')
    const netease = firstRound?.platforms?.find((item: Json) => item.platform === 'netease')
    ctx.check(netease?.paused === true, '网易云读取 503 时必须只暂停它自己')
    ctx.check(
      !String(netease?.message ?? '').includes('重登'),
      `503 是临时故障，不得当成鉴权失效（实际 ${String(netease?.message)}）`,
    )
    ctx.eq(directionOf(firstRound, 'soda', 'qq')?.status, 'synced', '汽水 → QQ 必须照常同步')
    ctx.eq(
      directionOf(firstRound, 'qq', 'soda')?.status,
      'skipped',
      'QQ 源端本轮没有喜欢（缺口为空）必须跳过，且不得因为它被跳过而影响其它健康方向',
    )
    for (const item of (firstRound?.directions ?? []) as Json[]) {
      if (item.from === 'netease' || item.to === 'netease') {
        ctx.eq(item.status, 'skipped', `${String(item.from)} → ${String(item.to)} 涉及 503 平台必须跳过（实际 ${String(item.message)}）`)
      }
    }
    ctx.eq(ctx.now().writes, 1, '首轮只应写入汽水 → QQ 这一首')
    ctx.eq(emu.state.netease.favorites.length, 0, '首轮不得写入网易云')
    ctx.check(readSessionFile(ctx.dir, 'netease').expired !== true, '503 不得把网易云会话标成过期')

    // 第二轮：网易云恢复。汽水本轮并无新增喜欢，旧实现会因为「源端已见」而永久漏同步。
    emu.faults.unavailablePaths = []
    ctx.resetStats()
    const second = await ctx.cli(['watch', '--once', '--backfill', '--json'])
    ctx.eq(second.code, 0, `第二轮巡检应成功（stderr：${second.stderr.trim()}）`)
    const secondRound = second.json?.rounds?.[0]
    ctx.eq(
      secondRound?.platforms?.find((item: Json) => item.platform === 'soda')?.newLikes,
      0,
      '汽水本轮没有新增喜欢（正是这个场景要覆盖的漏同步根因）',
    )
    ctx.eq(directionOf(secondRound, 'soda', 'netease')?.status, 'synced', '恢复后汽水 → 网易云 必须补齐')
    ctx.check(
      emu.state.netease.favorites.some((track) => track.id === idFor('netease', 'A')),
      '恢复后网易云必须补上此前漏掉的曲目',
    )
    ctx.eq(
      emu.state.netease.favorites.filter((track) => track.id === idFor('netease', 'A')).length,
      1,
      '补齐不得重复写',
    )
    ctx.eq(ctx.now().writes, 1, '恢复后只应补写这一首')

    // 第三轮：全部覆盖后零写入、零写入请求。
    ctx.resetStats()
    const third = await ctx.cli(['watch', '--once', '--backfill', '--json'])
    ctx.eq(third.code, 0, `第三轮巡检应成功（stderr：${third.stderr.trim()}）`)
    ctx.eq(ctx.now().writes, 0, '补齐后不得再写')
    ctx.eq(ctx.now().writeAttempts, 0, '补齐后不得再发写入请求')
    for (const item of (third.json?.rounds?.[0]?.directions ?? []) as Json[]) {
      ctx.eq(item.status, 'skipped', `${String(item.from)} → ${String(item.to)} 已覆盖后必须跳过（实际 ${String(item.message)}）`)
    }
    assertNoDestructive(ctx, 'watch 503 恢复补齐')
    ctx.note('watch：目标 503 只跳过该方向且不推进游标；恢复后即使源无新增也补齐漏掉的曲目；补齐后零写入零请求')
  },
}

// ───────────────────────── 场景：--dry-run 不得污染后续正式执行 ─────────────────────────
const watchDryRunNoPollution: Scenario = {
  name: 'watch-dry-run-no-pollution',
  title: 'watch --dry-run：只读预览，绝不写入、绝不推进「已见」与方向游标；随后正式执行必须照常写入',
  async run(ctx) {
    const { emu } = ctx
    seedAccounts(emu)
    ctx.sessions()
    setFavs(emu, 'soda', ['A'])
    setFavs(emu, 'netease', [])
    setFavs(emu, 'qq', [])
    for (const platform of PLATFORM_LIST) setCatalog(emu, platform, ['A'])
    const libraryFile = join(ctx.dir, 'library.json')
    const cursorFile = join(ctx.dir, 'watch-cursors.json')

    ctx.resetStats()
    const dry = await ctx.cli(['watch', '--once', '--backfill', '--dry-run', '--json'])
    ctx.eq(dry.code, 0, `预览轮不得失败（stderr：${dry.stderr.trim()}）`)
    const round = dry.json?.rounds?.[0]
    ctx.eq(round?.dryRun, true, '必须标记为预览轮')
    ctx.eq(ctx.now().writes, 0, '预览不得写入')
    ctx.eq(ctx.now().writeAttempts, 0, '预览不得发出任何写入请求')
    ctx.check(!existsSync(libraryFile), '预览不得创建或改写 state/library.json（不得推进「已见」游标）')
    ctx.check(!existsSync(cursorFile), '预览不得推进方向游标文件')
    ctx.eq(round?.platforms?.find((item: Json) => item.platform === 'soda')?.newLikes, 1, '预览必须如实报告汽水有 1 首新增')
    ctx.eq(directionOf(round, 'soda', 'netease')?.status, 'planned', '预览必须列出汽水 → 网易云 的待同步缺口')
    ctx.eq(directionOf(round, 'soda', 'qq')?.status, 'planned', '预览必须列出汽水 → QQ 的待同步缺口')
    ctx.eq(emu.state.netease.favorites.length, 0, '预览后网易云不得被写入')
    ctx.eq(emu.state.qq.favorites.length, 0, '预览后 QQ 不得被写入')

    // 正式执行：必须真的写入（旧实现会因为预览已记「已见」而两端零写入）。
    ctx.resetStats()
    const real = await ctx.cli(['watch', '--once', '--backfill', '--json'])
    ctx.eq(real.code, 0, `正式轮应成功（stderr：${real.stderr.trim()}）`)
    const realRound = real.json?.rounds?.[0]
    ctx.eq(realRound?.dryRun, false, '正式轮不得标记为预览')
    ctx.eq(directionOf(realRound, 'soda', 'netease')?.status, 'synced', '预览之后正式执行必须真的同步')
    ctx.eq(directionOf(realRound, 'soda', 'qq')?.status, 'synced', '预览之后正式执行必须真的同步')
    ctx.check(emu.state.netease.favorites.some((track) => track.id === idFor('netease', 'A')), '正式执行必须写入网易云')
    ctx.check(emu.state.qq.favorites.some((track) => track.id === idFor('qq', 'A')), '正式执行必须写入 QQ')
    ctx.eq(ctx.now().writes, 2, '正式执行应写入 2 首（网易云 + QQ 各 1 首）')
    ctx.check(existsSync(libraryFile), '正式执行后 library.json 必须落盘')

    // 第二次预览：不得写入，也不得改写已落盘的库。
    const before = readFileSync(libraryFile, 'utf8')
    ctx.resetStats()
    const dryAgain = await ctx.cli(['watch', '--once', '--backfill', '--dry-run', '--json'])
    ctx.eq(dryAgain.code, 0, `第二次预览不得失败（stderr：${dryAgain.stderr.trim()}）`)
    ctx.eq(ctx.now().writes, 0, '第二次预览不得写入')
    ctx.eq(ctx.now().writeAttempts, 0, '第二次预览不得发出写入请求')
    ctx.eq(readFileSync(libraryFile, 'utf8'), before, '预览不得改写 library.json')
    assertNoDestructive(ctx, 'watch --dry-run')
    ctx.note('watch --dry-run：零写入零请求、不落库不推游标；随后正式执行照常写入 2 首；再次预览不改库')
  },
}

// ───────────────────────── 场景：只有搜索接口 401 时精准隔离 ─────────────────────────
const watchSearchAuthIsolation: Scenario = {
  name: 'watch-search-auth-isolation',
  title: 'watch：只有网易云 /cloudsearch 返回 401 时，只标记并暂停网易云，汽水 ↔ QQ 照常完成',
  async run(ctx) {
    const { emu } = ctx
    seedAccounts(emu)
    ctx.sessions()
    setFavs(emu, 'soda', ['A'])
    setFavs(emu, 'netease', [])
    setFavs(emu, 'qq', [])
    for (const platform of PLATFORM_LIST) setCatalog(emu, platform, ['A'])
    // 网易云只有搜索接口 401：账号查询、读列表都正常。
    emu.faults.unauthorizedPaths = ['/cloudsearch']

    ctx.resetStats()
    const run = await ctx.cli(['watch', '--once', '--backfill', '--json'])
    ctx.eq(run.code, 0, `单接口 401 不得让整轮巡检失败退出（stderr：${run.stderr.trim()}）`)
    const round = run.json?.rounds?.[0]
    ctx.check(round !== undefined && round !== null, '必须返回一轮巡检结果')
    ctx.eq(directionOf(round, 'soda', 'netease')?.status, 'auth-expired', '汽水 → 网易云 必须判为鉴权失效（不得当成普通失败）')
    ctx.eq(directionOf(round, 'soda', 'qq')?.status, 'synced', '汽水 → QQ 必须照常同步（绝不连坐）')
    for (const item of (round?.directions ?? []) as Json[]) {
      if (item.from === 'netease' || item.to === 'netease') {
        ctx.check(item.status !== 'synced', `${String(item.from)} → ${String(item.to)} 涉及失效平台不得同步（实际 ${String(item.status)}）`)
      }
    }
    ctx.eq(ctx.now().writes, 1, '只应写入汽水 → QQ 这一首')
    ctx.eq(emu.state.netease.favorites.length, 0, '网易云侧不得被写入')
    const session = readSessionFile(ctx.dir, 'netease')
    ctx.eq(session.expired, true, '网易云会话必须标记为已过期')
    ctx.check(typeof session.expiredReason === 'string' && session.expiredReason.length > 0, '必须记录过期原因')
    const doctor = await ctx.cli(['doctor', '--json'])
    ctx.eq(
      doctor.json?.sessions?.find((item: Json) => item.platform === 'netease')?.expired,
      true,
      'doctor 必须展示网易云已过期需重登',
    )
    assertNoDestructive(ctx, '搜索接口 401 隔离')
    ctx.note('只有 /cloudsearch 401：精准定位到网易云并标 expired，汽水 → QQ 照常同步，零连坐')
  },
}

// ───────────────────────── 场景：只有写入接口 401 时精准隔离 ─────────────────────────
const watchWriteAuthIsolation: Scenario = {
  name: 'watch-write-auth-isolation',
  title: 'watch：只有网易云 /like 返回 401 时，只标记并暂停网易云，汽水 ↔ QQ 照常完成且不重发',
  async run(ctx) {
    const { emu } = ctx
    seedAccounts(emu)
    ctx.sessions()
    setFavs(emu, 'soda', ['A'])
    setFavs(emu, 'netease', [])
    setFavs(emu, 'qq', [])
    for (const platform of PLATFORM_LIST) setCatalog(emu, platform, ['A'])
    // 网易云只有写入接口 401：读列表、搜索都正常。
    emu.faults.unauthorizedPaths = ['/like']

    ctx.resetStats()
    const run = await ctx.cli(['watch', '--once', '--backfill', '--json'])
    ctx.eq(run.code, 0, `单接口 401 不得让整轮巡检失败退出（stderr：${run.stderr.trim()}）`)
    const round = run.json?.rounds?.[0]
    ctx.check(round !== undefined && round !== null, '必须返回一轮巡检结果')
    ctx.eq(directionOf(round, 'soda', 'netease')?.status, 'auth-expired', '汽水 → 网易云 必须判为鉴权失效')
    ctx.eq(directionOf(round, 'soda', 'qq')?.status, 'synced', '汽水 → QQ 必须照常同步（绝不连坐）')
    for (const item of (round?.directions ?? []) as Json[]) {
      if (item.from === 'netease' || item.to === 'netease') {
        ctx.check(item.status !== 'synced', `${String(item.from)} → ${String(item.to)} 涉及失效平台不得同步（实际 ${String(item.status)}）`)
      }
    }
    ctx.eq(ctx.now().writes, 1, '只应写入汽水 → QQ 这一首')
    ctx.eq(emu.state.netease.favorites.length, 0, '网易云侧不得被写入')
    ctx.eq(
      ctx.now().paths.filter((path) => path === 'POST /like').length,
      1,
      '被拒的写入不得重发（只应发出 1 次 /like）',
    )
    const session = readSessionFile(ctx.dir, 'netease')
    ctx.eq(session.expired, true, '网易云会话必须标记为已过期')
    ctx.check(typeof session.expiredReason === 'string' && session.expiredReason.length > 0, '必须记录过期原因')
    assertNoDestructive(ctx, '写入接口 401 隔离')
    ctx.note('只有 /like 401：精准定位到网易云并标 expired，被拒写入不重发，汽水 → QQ 照常同步')
  },
}

// ───────────────────────── 场景：保活刷新后账号不匹配不得覆盖原 Cookie ─────────────────────────
const keepaliveAccountMismatch: Scenario = {
  name: 'keepalive-account-mismatch',
  title: '网易云保活：刷新后的新 Cookie 必须先在内存验号；账号不匹配时绝不覆盖原 Cookie、绝不推进 lastRefreshedAt',
  async run(ctx) {
    const { emu } = ctx
    seedAccounts(emu)
    ctx.sessions()
    setFavs(emu, 'soda', ['A'])
    setFavs(emu, 'netease', [])
    setFavs(emu, 'qq', [])
    for (const platform of PLATFORM_LIST) setCatalog(emu, platform, ['A'])
    // /login/refresh 之后，/user/account 返回另一个账号（模拟刷到了别人的 Cookie）。
    emu.faults.neteaseAccountAfterRefresh = '9999'
    const before = readSessionFile(ctx.dir, 'netease')

    ctx.resetStats()
    const run = await ctx.cli(['watch', '--once', '--backfill', '--json'])
    ctx.eq(run.code, 0, `账号不匹配不得让整轮巡检失败退出（stderr：${run.stderr.trim()}）`)
    ctx.eq(emu.stats.refreshes, 1, '必须真的尝试过一次刷新')
    const after = readSessionFile(ctx.dir, 'netease')
    ctx.eq(after.cookie, before.cookie, '账号不匹配时绝不覆盖原 Cookie')
    ctx.check(
      after.lastRefreshedAt === undefined || after.lastRefreshedAt === null,
      `绝不推进 lastRefreshedAt（实际 ${JSON.stringify(after.lastRefreshedAt)}）`,
    )
    ctx.eq(after.expired, true, '必须标记会话异常/过期')
    ctx.check(typeof after.expiredReason === 'string' && after.expiredReason.length > 0, '必须记录过期原因')
    const keepalive = (run.json?.rounds?.[0]?.keepalive ?? []).find((item: Json) => item.platform === 'netease')
    ctx.eq(keepalive?.ok, false, '保活必须判定失败')
    ctx.eq(keepalive?.expired, true, '保活必须判定已过期')
    ctx.eq(keepalive?.changed, false, '不得声称落盘了新 Cookie')
    ctx.eq(emu.state.netease.favorites.length, 0, '失效会话不得被写入')
    // 其余平台不受影响。
    for (const platform of ['soda', 'qq'] as const) {
      const session = readSessionFile(ctx.dir, platform)
      ctx.check(session.expired !== true, `${platform} 不得被连坐标记过期`)
    }
    ctx.eq(directionOf(run.json?.rounds?.[0], 'soda', 'qq')?.status, 'synced', '汽水 → QQ 必须照常同步')
    assertNoDestructive(ctx, '保活账号不匹配')
    ctx.note('保活先验号后落盘：账号不匹配时原 Cookie 与 lastRefreshedAt 均不变，只标记过期；其余平台照常')
  },
}

// ───────────────────────── 场景：网页触发同步同样更新 state/library.json ─────────────────────────
const webSyncUpdatesLibrary: Scenario = {
  name: 'web-sync-updates-library',
  title: '网页控制台手动触发 sync 成功后，必须与 CLI 一致地原子更新 state/library.json',
  async run(ctx) {
    const { emu } = ctx
    seedAccounts(emu)
    ctx.sessions()
    setFavs(emu, 'soda', ['A'])
    setFavs(emu, 'netease', [])
    setFavs(emu, 'qq', [])
    for (const platform of PLATFORM_LIST) setCatalog(emu, platform, ['A'])
    const libraryFile = join(ctx.dir, 'library.json')

    let port = 0
    let child: ReturnType<typeof spawn> | null = null
    for (let attempt = 0; attempt < 5 && port === 0; attempt += 1) {
      const candidate = 20000 + Math.floor(Math.random() * 2000)
      const proc = spawn(process.execPath, [join(ROOT, 'src/cli.ts'), 'serve', '--port', String(candidate)], {
        cwd: ROOT,
        env: {
          ...process.env,
          MUSICPILOT_STATE: ctx.dir,
          MUSICPILOT_SODA_BASE: ctx.base,
          MUSICPILOT_SODA_SEARCH_BASE: ctx.base,
          MUSICPILOT_NETEASE_BASE: ctx.base,
          MUSICPILOT_QQ_BASE: ctx.base,
          QISHUI_SIGNER_URL: `${ctx.base}/sign`,
          MUSICPILOT_SODA_REQUIRE_SIGNER: '1',
          MUSICPILOT_SODA_DURATION_UNIT: 'ms',
          MUSICPILOT_TRUST_BRIDGE: 'off',
          MUSICPILOT_SEARCH_DELAY_MS: '0',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let out = ''
      proc.stdout.on('data', (chunk) => {
        out += String(chunk)
      })
      const ready = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), 8000)
        const poll = setInterval(() => {
          if (/http:\/\/127\.0\.0\.1:(\d+)\//.test(out)) {
            clearInterval(poll)
            clearTimeout(timer)
            resolve(true)
          }
        }, 100)
        proc.on('exit', () => {
          clearInterval(poll)
          clearTimeout(timer)
          resolve(false)
        })
      })
      if (ready) {
        port = candidate
        child = proc
      } else {
        proc.kill('SIGKILL')
      }
    }
    ctx.check(port !== 0, '本地网页应能启动')
    if (port === 0 || !child) return

    try {
      ctx.check(!existsSync(libraryFile), '同步前不得存在 library.json')
      const synced = await httpJson(port, { method: 'POST', path: '/api/sync', body: { from: 'soda', to: 'netease', confirm: true } })
      ctx.eq(synced.status, 200, `确认后同步应成功（${JSON.stringify(synced.json?.error ?? '')}）`)
      ctx.eq(synced.json?.report?.written?.length, 1, '应新增 1 首')
      ctx.check(existsSync(libraryFile), '网页触发同步后必须落盘 state/library.json')
      ctx.eq(statSync(libraryFile).mode & 0o777, 0o600, 'library.json 权限必须是 0600')
      const library = JSON.parse(readFileSync(libraryFile, 'utf8')) as Json
      const entry = (library.tracks as Json[]).find((item) => item.title === SONGS.A.title)
      ctx.check(entry !== undefined, '库里必须有这首曲目')
      ctx.eq(entry?.platforms?.soda?.status, 'present', '源平台记录必须是 present')
      ctx.eq(entry?.platforms?.netease?.status, 'synced', '网页写入的目标必须记为 synced')
      ctx.eq(entry?.platforms?.netease?.trackId, idFor('netease', 'A'), '必须记目标平台曲目 ID')
      ctx.eq(synced.json?.library?.byPlatform?.netease, 1, '响应里必须带库摘要（与 CLI 行为一致）')
      // CLI 只读查看必须看到同一份库。
      const view = await ctx.cli(['library', '--json'])
      ctx.eq(view.json?.summary?.tracks, 1, 'CLI 看到的库必须与网页写入的一致')
      // 再次触发：不得重复记账。
      const again = await httpJson(port, { method: 'POST', path: '/api/sync', body: { from: 'soda', to: 'netease', confirm: true } })
      ctx.eq(again.status, 200, '重复触发应成功')
      ctx.eq(again.json?.report?.written?.length, 0, '重复触发不得再次写入')
      const libraryAgain = JSON.parse(readFileSync(libraryFile, 'utf8')) as Json
      ctx.eq((libraryAgain.tracks as Json[]).length, 1, '重复触发不得产生重复曲目')
      assertNoDestructive(ctx, '网页同步入库')
      ctx.note('网页 /api/sync 成功后原子更新 state/library.json（0600），与 CLI 一致；重复触发不重复记账')
    } finally {
      child.kill('SIGKILL')
    }
  },
}

// ───────────────────────── 场景：保活刷新期间并发新登录（会话 CAS） ─────────────────────────
const keepaliveConcurrentLoginCas: Scenario = {
  name: 'keepalive-concurrent-login-cas',
  title: '网易云保活刷新期间并发新登录：会话更新走文件锁 + 落盘前重读比对（CAS），绝不把旧 Cookie 写回新会话、绝不推进刷新时间',
  async run(ctx) {
    const { emu } = ctx
    seedAccounts(emu)
    ctx.sessions()
    setFavs(emu, 'soda', ['A'])
    setFavs(emu, 'netease', [])
    setFavs(emu, 'qq', [])
    for (const platform of PLATFORM_LIST) setCatalog(emu, platform, ['A'])
    const sessionFile = join(ctx.dir, 'sessions', 'netease.json')
    const newCookie = 'selftest-netease-newlogin-cookie; __csrf=newlogin'
    // 阻塞验号（/user/account）期间，用户重新扫码登录了另一个账号 9299：
    // 会话文件被整体换掉；平台侧账号也在随后的第一次请求起按新账号应答（与新会话保持一致）。
    let fired = false
    let switched = false
    emu.onRequest = (info) => {
      if (!fired) {
        if (info.path !== '/user/account') return
        fired = true
        writeFileSync(
          sessionFile,
          JSON.stringify({
            platform: 'netease',
            cookie: newCookie,
            accountId: '9299',
            nickname: '网易新号',
            savedAt: Date.now() + 1_000,
            source: 'qr',
          }),
          { mode: 0o600 },
        )
        return
      }
      if (!switched) {
        switched = true
        emu.state.netease.accountId = '9299'
      }
    }
    try {
      ctx.resetStats()
      const run = await ctx.cli(['watch', '--once', '--backfill', '--json'])
      ctx.eq(run.code, 0, `并发新登录不得让整轮巡检失败退出（stderr：${run.stderr.trim()}）`)
      ctx.check(fired, '必须真的在验号期间注入了并发新登录')
      ctx.eq(emu.stats.refreshes, 1, '必须真的尝试过一次刷新')
      const session = readSessionFile(ctx.dir, 'netease')
      ctx.eq(session.accountId, '9299', '并发新登录的账号不得被旧刷新覆盖')
      ctx.eq(session.cookie, newCookie, '并发新登录的 Cookie 不得被旧刷新结果覆盖')
      ctx.check(
        session.lastRefreshedAt === undefined || session.lastRefreshedAt === null,
        `绝不把旧刷新时间写到新会话上（实际 ${JSON.stringify(session.lastRefreshedAt)}）`,
      )
      ctx.check(
        session.lastVerifiedAt === undefined || session.lastVerifiedAt === null,
        `绝不把旧验号时间写到新会话上（实际 ${JSON.stringify(session.lastVerifiedAt)}）`,
      )
      ctx.check(session.expired !== true, '放弃写入不得把新会话标成过期')
      const keepalive = (run.json?.rounds?.[0]?.keepalive ?? []).find((item: Json) => item.platform === 'netease')
      ctx.eq(keepalive?.ok, true, '保活本身不得判失败')
      ctx.eq(keepalive?.persisted, false, '必须如实报告未落盘')
      ctx.check(
        typeof keepalive?.message === 'string' && keepalive.message.includes('并发'),
        `必须说明放弃原因（实际 ${String(keepalive?.message)}）`,
      )
      assertNoDestructive(ctx, '并发新登录')
      ctx.note('保活刷新验号期间并发换号：CAS 比对失败后放弃写入，新会话的 Cookie / 账号 / 刷新时间均未被覆盖')
    } finally {
      emu.onRequest = null
    }
  },
}

// ───────────────────────── 场景：watch --dry-run 严格只读 ─────────────────────────
const watchDryRunReadOnly: Scenario = {
  name: 'watch-dry-run-readonly',
  title: 'watch --dry-run 严格 100% 只读：不刷新会话、不改写任何会话文件、遇到 401 也不落盘过期标记；正式执行才落盘',
  async run(ctx) {
    const { emu } = ctx
    seedAccounts(emu)
    ctx.sessions()
    setFavs(emu, 'soda', ['A'])
    setFavs(emu, 'netease', [])
    setFavs(emu, 'qq', [])
    for (const platform of PLATFORM_LIST) setCatalog(emu, platform, ['A'])
    // 网易云只有搜索接口 401：预览必须如实报告，但绝不能把 expired 落盘。
    emu.faults.unauthorizedPaths = ['/cloudsearch']
    const files = PLATFORM_LIST.map((platform) => join(ctx.dir, 'sessions', `${platform}.json`))
    const before = files.map((file) => readFileSync(file, 'utf8'))

    ctx.resetStats()
    const dry = await ctx.cli(['watch', '--once', '--backfill', '--dry-run', '--json'])
    ctx.eq(dry.code, 0, `预览轮不得失败（stderr：${dry.stderr.trim()}）`)
    ctx.eq(emu.stats.refreshes, 0, '预览不得调用网易云 /login/refresh')
    ctx.check(!hasPath(ctx.now().paths, '/login/refresh'), '预览不得请求刷新端点')
    for (const [index, file] of files.entries()) {
      ctx.eq(readFileSync(file, 'utf8'), before[index], `预览不得改写 ${PLATFORM_LIST[index]} 会话文件`)
    }
    const round = dry.json?.rounds?.[0]
    ctx.eq(round?.dryRun, true, '必须标记为预览轮')
    ctx.eq(directionOf(round, 'soda', 'netease')?.status, 'auth-expired', '预览必须如实报告网易云鉴权失效')
    ctx.check(
      (round?.alerts ?? []).some((alert: string) => alert.includes('只读预览')),
      `预览必须提示未落盘过期标记（alerts：${JSON.stringify(round?.alerts ?? [])}）`,
    )
    ctx.check(!existsSync(join(ctx.dir, 'library.json')), '预览不得创建或改写 state/library.json')
    ctx.eq(ctx.now().writes, 0, '预览不得写入')
    ctx.eq(ctx.now().writeAttempts, 0, '预览不得发出任何写入请求')

    // 正式执行：才允许刷新会话并落盘过期标记。
    ctx.resetStats()
    const real = await ctx.cli(['watch', '--once', '--backfill', '--json'])
    ctx.eq(real.code, 0, `正式轮应成功（stderr：${real.stderr.trim()}）`)
    ctx.eq(emu.stats.refreshes, 1, '正式执行才允许刷新会话')
    ctx.eq(readSessionFile(ctx.dir, 'netease').expired, true, '正式执行必须落盘过期标记')
    ctx.check(readSessionFile(ctx.dir, 'soda').expired !== true, '不得连坐汽水')
    ctx.check(readSessionFile(ctx.dir, 'qq').expired !== true, '不得连坐 QQ')
    assertNoDestructive(ctx, 'watch --dry-run 只读')
    ctx.note('--dry-run：零刷新、零会话文件改写、401 不落盘 expired；正式执行才刷新并落盘过期标记')
  },
}

// ───────────────────────── 场景：换目标账号必须补齐 ─────────────────────────
const watchTargetAccountSwitch: Scenario = {
  name: 'watch-target-account-switch',
  title: '换目标账号必须补齐：library.json 按（平台 + 账号）维度判断覆盖，旧账号的记录不算新账号已覆盖',
  async run(ctx) {
    const { emu } = ctx
    seedAccounts(emu)
    // 只登录汽水与网易云：把方向收敛成一条，避免其他方向干扰计数。
    ctx.session('soda', '1001')
    ctx.session('netease', '2001')
    setFavs(emu, 'soda', ['A'])
    setFavs(emu, 'netease', [])
    setFavs(emu, 'qq', [])
    setCatalog(emu, 'soda', ['A'])
    setCatalog(emu, 'netease', ['A'])
    const libraryFile = join(ctx.dir, 'library.json')
    const neteaseA = idFor('netease', 'A')

    const first = await ctx.cli(['watch', '--once', '--backfill', '--json'])
    ctx.eq(first.code, 0, `首轮巡检应成功（stderr：${first.stderr.trim()}）`)
    ctx.eq(directionOf(first.json?.rounds?.[0], 'soda', 'netease')?.status, 'synced', '首轮必须同步到账号 2001')
    ctx.check(emu.state.netease.favorites.some((track) => track.id === neteaseA), '首轮必须写入网易云')
    const lib1 = JSON.parse(readFileSync(libraryFile, 'utf8')) as Json
    ctx.eq(lib1.tracks?.[0]?.platforms?.netease?.accountId, '2001', '库必须记录目标账号维度')

    // 换目标账号：网易云换成空账号 9299（本地会话同步换号）。
    seedAccounts(emu, { netease: '9299' })
    setFavs(emu, 'netease', [])
    ctx.session('netease', '9299')
    ctx.resetStats()
    const second = await ctx.cli(['watch', '--once', '--backfill', '--json'])
    ctx.eq(second.code, 0, `换号后巡检应成功（stderr：${second.stderr.trim()}）`)
    ctx.eq(
      directionOf(second.json?.rounds?.[0], 'soda', 'netease')?.status,
      'synced',
      '换号后必须补齐（不得因旧账号记录被判已覆盖）',
    )
    ctx.check(ctx.now().writes >= 1, `换号后必须真的写入（实际 ${ctx.now().writes}）`)
    ctx.check(emu.state.netease.favorites.some((track) => track.id === neteaseA), '新账号必须被写入')
    ctx.check(hasPath(ctx.now().paths, '/cloudsearch'), '换号后必须真的搜索（不得零搜索零写入）')
    const lib2 = JSON.parse(readFileSync(libraryFile, 'utf8')) as Json
    ctx.eq(lib2.tracks?.[0]?.platforms?.netease?.accountId, '9299', '库必须更新为新账号维度')
    assertNoDestructive(ctx, '换目标账号')
    ctx.note('library.json 按（平台 + 账号）判断覆盖：换到空账号 9299 后自动补齐，搜索与写入都真的发生')
  },
}

// ───────────────────────── 场景：/like 401 明确拒写不得留 pending 阻塞重登 ─────────────────────────
const watchRejectedNoPendingBlock: Scenario = {
  name: 'watch-rejected-no-pending-block',
  title: '/like 401（明确拒写、未生效）只记 rejected：库里不得留 pending 阻塞，重登后必须先回读再用同一凭据补齐',
  async run(ctx) {
    const { emu } = ctx
    seedAccounts(emu)
    ctx.session('soda', '1001')
    ctx.session('netease', '2001')
    setFavs(emu, 'soda', ['A'])
    setFavs(emu, 'netease', [])
    setFavs(emu, 'qq', [])
    setCatalog(emu, 'soda', ['A'])
    setCatalog(emu, 'netease', ['A'])
    const libraryFile = join(ctx.dir, 'library.json')
    const sodaA = idFor('soda', 'A')
    const neteaseA = idFor('netease', 'A')
    emu.faults.unauthorizedPaths = ['/like']

    ctx.resetStats()
    const first = await ctx.cli(['watch', '--once', '--backfill', '--json'])
    ctx.eq(first.code, 0, `单接口 401 不得让整轮巡检失败退出（stderr：${first.stderr.trim()}）`)
    ctx.eq(ctx.now().writes, 0, '被拒的写入不得生效')
    ctx.eq(directionOf(first.json?.rounds?.[0], 'soda', 'netease')?.status, 'auth-expired', '必须判为鉴权失效')
    ctx.eq(ctx.entry(sodaA)?.lastOutcome, 'rejected', '账本必须记「明确被拒（确定未落库）」')
    ctx.eq(readSessionFile(ctx.dir, 'netease').expired, true, '必须标记网易云过期')
    const lib1 = JSON.parse(readFileSync(libraryFile, 'utf8')) as Json
    const track1 = (lib1.tracks as Json[]).find((item) => item.title === SONGS.A.title)
    ctx.check(track1 !== undefined, '库里必须有这首曲目')
    ctx.check(
      track1?.platforms?.netease === undefined,
      `明确拒绝的条目不得在目标端留 pending 记录（实际 ${JSON.stringify(track1?.platforms?.netease ?? null)}）`,
    )

    // 重登后：不得被遗留 pending 阻塞，必须先回读再用同一凭据补写。
    emu.faults.unauthorizedPaths = []
    ctx.session('netease', '2001')
    ctx.resetStats()
    const second = await ctx.cli(['watch', '--once', '--backfill', '--json'])
    ctx.eq(second.code, 0, `重登后巡检应成功（stderr：${second.stderr.trim()}）`)
    ctx.eq(
      directionOf(second.json?.rounds?.[0], 'soda', 'netease')?.status,
      'synced',
      '重登后必须补齐（不得被遗留 pending 阻塞）',
    )
    ctx.eq(ctx.now().writes, 1, '重登后必须写入 1 首')
    ctx.check(emu.state.netease.favorites.some((track) => track.id === neteaseA), '必须真的写入网易云')
    const readIndex = ctx.now().paths.findIndex((path) => path.includes('GET /likelist'))
    const likeIndex = ctx.now().paths.findIndex((path) => path.includes('POST /like'))
    ctx.check(readIndex >= 0 && likeIndex > readIndex, `必须先回读再重发（paths：${ctx.now().paths.join(' | ')}）`)
    assertNoDestructive(ctx, '明确拒绝不阻塞')
    ctx.note('/like 401 记 rejected 且库里不留目标端 pending；重登后先回读再用同一凭据补写 1 首')
  },
}

// ───────────────────────── 场景：并发同步合并 state/library.json ─────────────────────────
const libraryConcurrentMerge: Scenario = {
  name: 'library-concurrent-merge',
  title: '并发同步更新 state/library.json：文件锁内重读合并（read-modify-write），后写者不得覆盖先写者的记录',
  async run(ctx) {
    const { emu } = ctx
    seedAccounts(emu)
    ctx.sessions()
    setFavs(emu, 'soda', ['A', 'B'])
    setFavs(emu, 'netease', [])
    setFavs(emu, 'qq', [])
    for (const platform of PLATFORM_LIST) setCatalog(emu, platform, ['A', 'B'])
    const libraryFile = join(ctx.dir, 'library.json')

    ctx.resetStats()
    const [toNetease, toQq] = await Promise.all([
      ctx.cli(['sync', 'soda', 'netease', '--yes', '--json']),
      ctx.cli(['sync', 'soda', 'qq', '--yes', '--json']),
    ])
    ctx.eq(toNetease.code, 0, `汽水 → 网易云 应成功（stderr：${toNetease.stderr.trim()}）`)
    ctx.eq(toQq.code, 0, `汽水 → QQ 应成功（stderr：${toQq.stderr.trim()}）`)
    ctx.check(existsSync(libraryFile), '并发同步后 library.json 必须落盘')
    const library = JSON.parse(readFileSync(libraryFile, 'utf8')) as Json
    ctx.eq((library.tracks as Json[]).length, 2, '两首曲目都必须在库里（不得互相覆盖丢失）')
    for (const key of ['A', 'B'] as const) {
      const track = (library.tracks as Json[]).find((item) => item.title === SONGS[key].title)
      ctx.check(track !== undefined, `${SONGS[key].title} 必须在库里`)
      ctx.eq(track?.platforms?.netease?.status, 'synced', `${SONGS[key].title} 的网易云映射不得被并发写入覆盖丢失`)
      ctx.eq(track?.platforms?.qq?.status, 'synced', `${SONGS[key].title} 的 QQ 映射不得被并发写入覆盖丢失`)
    }
    ctx.eq(ctx.stats().writes, 4, '两个方向各写 2 首，共 4 次写入')
    const leftovers = readdirSync(ctx.dir).filter((name) => name.startsWith('library.json.'))
    ctx.eq(leftovers.length, 0, `原子落盘后不得残留临时文件（实际 ${JSON.stringify(leftovers)}）`)
    ctx.eq(statSync(libraryFile).mode & 0o777, 0o600, 'library.json 权限必须是 0600')
    assertNoDestructive(ctx, '并发入库')
    ctx.note('两个并发同步各自在文件锁内重读合并 library.json：2 首曲目的网易云与 QQ 映射都保留，零丢失')
  },
}

// ───────────────────────── 场景：写前 / 写后验号 401 保留平台归属 ─────────────────────────
const authPlatformAttribution: Scenario = {
  name: 'auth-platform-attribution',
  title: '写前 / 写后验号 /user/account 返回 401：错误必须保留平台归属（账本语义不变：rejected / unknown），Watch 精准标记该平台 expired',
  async run(ctx) {
    const { emu } = ctx
    seedAccounts(emu)
    ctx.session('soda', '1001')
    ctx.session('netease', '2001')
    setFavs(emu, 'soda', ['A'])
    setFavs(emu, 'netease', [])
    setFavs(emu, 'qq', [])
    setCatalog(emu, 'soda', ['A'])
    setCatalog(emu, 'netease', ['A'])
    const sodaA = idFor('soda', 'A')
    const sodaB = idFor('soda', 'B')

    // 写前：账本登记了写请求（attempts ≥ 1）之后的第一次 /user/account 就是写入前的最后一次验号。
    let armed = false
    emu.onRequest = (info) => {
      if (armed || info.path !== '/user/account') return
      if (!allEntries(ctx.dir).some((item) => Number(item.entry.attempts ?? 0) >= 1)) return
      armed = true
      emu.faults.unauthorizedPaths = ['/user/account']
    }
    let before: Run
    try {
      ctx.resetStats()
      before = await ctx.cli(['sync', 'soda', 'netease', '--yes', '--json'])
    } finally {
      emu.onRequest = null
      emu.faults.unauthorizedPaths = []
    }
    ctx.check(armed, '必须真的在写入前验号时注入了 401')
    ctx.eq(before.code, 3, `写前验号 401 必须中止并返回 3（stderr：${before.stderr.trim()}）`)
    ctx.eq(ctx.stats().writes, 0, '写前验号失败必须零写入')
    ctx.eq(before.json?.authFailure?.platform, 'netease', '错误必须保留平台归属（网易云）')
    ctx.check(
      (before.json?.rejected ?? []).includes(sodaA),
      `明确未落库必须记 rejected（实际 ${JSON.stringify(before.json?.rejected)}）`,
    )
    ctx.eq(ctx.entry(sodaA)?.lastOutcome, 'rejected', '账本必须记「明确被拒（确定未落库）」')
    ctx.eq(
      ctx.now().paths.filter((path) => path === 'POST /like').length,
      0,
      `写前验号失败不得发出任何写入请求（paths：${ctx.now().paths.join(' | ')}）`,
    )

    // 写后：写入已生效，随后账号查询一律 401 → 结果未知（绝不 rejected、绝不重发），但平台归属必须保留。
    setFavs(emu, 'soda', ['B'])
    setFavs(emu, 'netease', [])
    setCatalog(emu, 'soda', ['B'])
    setCatalog(emu, 'netease', ['B'])
    emu.faults.accountUnauthorizedAfterWrite = true
    ctx.resetStats()
    const after = await ctx.cli(['sync', 'soda', 'netease', '--yes', '--json'])
    emu.faults.accountUnauthorizedAfterWrite = false
    ctx.eq(after.code, 3, `写后验号 401 必须中止并返回 3（stderr：${after.stderr.trim()}）`)
    ctx.eq(ctx.now().writes, 1, '写入已生效（结果未知，不得当成未落库）')
    ctx.eq(after.json?.authFailure?.platform, 'netease', '写后验号 401 也必须保留平台归属（网易云）')
    ctx.eq(ctx.entry(sodaB)?.lastOutcome, 'unknown', '账本语义不变：结果未知，绝不能记成 rejected')
    ctx.eq(
      ctx.now().paths.filter((path) => path === 'POST /like').length,
      1,
      `结果未知不得重发（paths：${ctx.now().paths.join(' | ')}）`,
    )

    // Watch：写后验号 401 必须精准标记网易云 expired，且不连坐其他平台。
    setFavs(emu, 'soda', ['C'])
    setFavs(emu, 'netease', [])
    setCatalog(emu, 'soda', ['C'])
    setCatalog(emu, 'netease', ['C'])
    emu.faults.accountUnauthorizedAfterWrite = true
    ctx.resetStats()
    const watch = await ctx.cli(['watch', '--once', '--backfill', '--json'])
    emu.faults.accountUnauthorizedAfterWrite = false
    ctx.eq(watch.code, 0, `写后验号 401 不得让整轮巡检失败退出（stderr：${watch.stderr.trim()}）`)
    ctx.eq(directionOf(watch.json?.rounds?.[0], 'soda', 'netease')?.status, 'auth-expired', '必须判为鉴权失效')
    ctx.eq(readSessionFile(ctx.dir, 'netease').expired, true, '必须精准标记网易云过期')
    ctx.check(readSessionFile(ctx.dir, 'soda').expired !== true, '不得连坐汽水')
    ctx.eq(ctx.entry(idFor('soda', 'C'))?.lastOutcome, 'unknown', '写后验号 401 必须记结果未知')
    assertNoDestructive(ctx, '验号 401 平台归属')
    ctx.note('写前验号 401：零写入 + rejected + 平台归属；写后验号 401：unknown 不重发 + 平台归属；Watch 精准标记网易云 expired')
  },
}

// ───────────────────────── 场景：写后未知不得跨来源重发 ─────────────────────────
const crossSourceUnknownNoResend: Scenario = {
  name: 'cross-source-unknown-no-resend',
  title: '同一目标曲目的写后未知必须跨来源拦截：汽水→网易云结果未知后，QQ→网易云不得对同一目标再发一次写入',
  async run(ctx) {
    const { emu } = ctx
    seedAccounts(emu)
    ctx.sessions()
    // 汽水与 QQ 同时喜欢同一首歌，网易云还没有：两个来源都会盯上同一个目标曲目。
    setFavs(emu, 'soda', ['A'])
    setFavs(emu, 'qq', ['A'])
    setFavs(emu, 'netease', [])
    for (const platform of PLATFORM_LIST) setCatalog(emu, platform, ['A'])
    const sodaA = idFor('soda', 'A')
    const qqA = idFor('qq', 'A')
    const neteaseA = idFor('netease', 'A')
    const cursorFile = join(ctx.dir, 'watch-cursors.json')
    const cursorsOf = (): Record<string, string[]> => {
      if (!existsSync(cursorFile)) return {}
      const parsed = JSON.parse(readFileSync(cursorFile, 'utf8')) as Json
      return (parsed.cursors ?? {}) as Record<string, string[]>
    }
    let armed = false
    emu.onRequest = (info) => {
      // 汽水→网易云的首次 /like：写入已生效但只回 200 {}（结果未知），
      // 同时让接下来几次目标列表读不到这首（模拟列表缓存延迟），逼出 QQ→网易云的搜索与候选。
      // 目标列表 = /likelist + 「喜欢的音乐」歌单：两处都隐藏才算真的查无。
      if (armed || info.platform !== 'netease' || info.method !== 'POST' || !info.path.includes('/like')) return
      armed = true
      emu.faults.writeAckEmptyObject = true
      emu.faults.neteaseLikelistStaleIds = [neteaseA]
      emu.faults.neteaseLikelistStaleTimes = 3
      emu.faults.neteasePlaylistStaleIds = [neteaseA]
      emu.faults.neteasePlaylistStaleTimes = 10
    }
    try {
      ctx.resetStats()
      const first = await ctx.cli(['watch', '--once', '--backfill', '--json'])
      ctx.eq(first.code, 0, `首轮巡检应成功（stderr：${first.stderr.trim()}）`)
      const round = first.json?.rounds?.[0]
      ctx.eq(ctx.now().writeAttempts, 1, `整轮只能发出 1 次写入请求（实际 ${ctx.now().writeAttempts}）`)
      ctx.eq(ctx.now().writes, 1, '只有汽水→网易云那一次写入生效')
      ctx.eq(
        emu.state.netease.favorites.filter((track) => track.id === neteaseA).length,
        1,
        '网易云里该曲只能有 1 份（不得跨来源重复添加）',
      )
      ctx.eq(directionOf(round, 'soda', 'netease')?.status, 'failed', '汽水→网易云结果未知必须中止')
      const qqDir = directionOf(round, 'qq', 'netease')
      ctx.eq(qqDir?.written, 0, 'QQ→网易云不得写入')
      ctx.check(
        typeof qqDir?.message === 'string' && qqDir.message.includes('跨源拦截'),
        `QQ→网易云必须被跨来源拦截（实际 ${String(qqDir?.message)}）`,
      )
      const qqEntry = ctx.entry(qqA)
      ctx.check(
        qqEntry === undefined || Number(qqEntry.attempts ?? 0) === 0,
        `QQ 源不得留下任何写入尝试记录（实际 ${JSON.stringify(qqEntry)}）`,
      )
      ctx.eq(ctx.entry(sodaA)?.state, 'pending', '汽水源必须留 pending（写入结果未知）')
      const alerts = (round?.alerts ?? []) as string[]
      ctx.check(
        alerts.some((item) => item.includes('未完成决策')),
        `必须告警未完成决策（实际 ${JSON.stringify(alerts)}）`,
      )
      const cursors = cursorsOf()
      ctx.check(
        !(cursors['soda:1001->netease:2001'] ?? []).includes(sodaA),
        `中止的方向不得推进游标（实际 ${JSON.stringify(cursors['soda:1001->netease:2001'])}）`,
      )
      ctx.check(
        !(cursors['qq:3001->netease:2001'] ?? []).includes(qqA),
        `被跨源拦截的曲目不得记入游标（实际 ${JSON.stringify(cursors['qq:3001->netease:2001'])}）`,
      )
    } finally {
      emu.onRequest = null
      emu.faults.writeAckEmptyObject = false
      emu.faults.neteaseLikelistStaleIds = []
      emu.faults.neteaseLikelistStaleTimes = 0
      emu.faults.neteasePlaylistStaleIds = []
      emu.faults.neteasePlaylistStaleTimes = 0
    }
    // 第二轮：故障已清除、列表也已刷新，仍然不得再发任何写入（既不跨来源重发，也不重复添加）。
    ctx.resetStats()
    const second = await ctx.cli(['watch', '--once', '--backfill', '--json'])
    ctx.eq(second.code, 0, `第二轮巡检应成功（stderr：${second.stderr.trim()}）`)
    ctx.eq(ctx.now().writeAttempts, 0, `第二轮不得再发任何写入请求（实际 ${ctx.now().writeAttempts}）`)
    ctx.eq(ctx.now().writes, 0, '第二轮零写入')
    ctx.eq(
      emu.state.netease.favorites.filter((track) => track.id === neteaseA).length,
      1,
      '两轮之后网易云里该曲仍然只有 1 份',
    )
    assertNoDestructive(ctx, '跨来源未知拦截')
    ctx.note('汽水→网易云写入已生效但回 200 {}（结果未知）后，同轮 QQ→网易云对同一目标曲目被跨来源拦截：整轮只有 1 次写入请求')
  },
}
// ───────────────────────── 场景：跨来源未结 pending 时，本来源的「明确未落库」重发也必须被拦截 ─────────────────────────
const crossSourceResendBlocked: Scenario = {
  name: 'cross-source-resend-blocked',
  title: '另一来源对同一目标曲目还有未结 pending（结果未知）时，本来源即使自己那次是「明确未落库」也不得重发',
  async run(ctx) {
    const { emu } = ctx
    seedAccounts(emu)
    ctx.sessions()
    setFavs(emu, 'soda', ['A'])
    setFavs(emu, 'qq', [])
    setFavs(emu, 'netease', [])
    setCatalog(emu, 'netease', ['A'])
    const sodaA = idFor('soda', 'A')
    const qqA = idFor('qq', 'A')
    const neteaseA = idFor('netease', 'A')

    // 第一轮：本来源的写入被平台明确拒绝（确定未落库）→ 账本 pending + rejected，下一轮本来源本有权重发一次。
    emu.faults.writeEnvelopeError = true
    const first = await ctx.cli(['sync', 'soda', 'netease', '--yes', '--json'])
    ctx.eq(first.code, 3, `明确拒绝时应中止并返回 3（stderr：${first.stderr.trim()}）`)
    ctx.eq(ctx.entry(sodaA)?.state, 'pending', '账本必须保持 pending')
    ctx.eq(ctx.entry(sodaA)?.lastOutcome, 'rejected', '首轮结局必须记为「明确被拒（确定未落库）」')
    ctx.eq(ctx.entry(sodaA)?.attempts, 1, '首轮必须登记 1 次尝试')

    // 另一来源（QQ→网易云）对同一目标曲目的写入结果未知：按真实账本形状落盘一本 QQ 作用域的账本。
    // QQ 那一次可能已经生效、只是没人知道——这正是绝不能再发第二次写的原因。
    const sodaLedger = ctx.ledgers().find((item) => ((item.ledger.entries ?? {}) as Record<string, Json>)[sodaA] !== undefined)
    ctx.check(sodaLedger !== undefined, '必须已有汽水→网易云账本')
    const seeded = JSON.parse(JSON.stringify(sodaLedger!.ledger)) as Json
    const entries = seeded.entries as Record<string, Json>
    const template = entries[sodaA]!
    delete entries[sodaA]
    entries[qqA] = {
      ...template,
      sourceId: qqA,
      state: 'pending',
      attempts: 1,
      lastOutcome: 'unknown',
      reason: '另一来源的写入已发出但结果未知（测试种子）',
    }
    seeded.scope = 'qq:3001->netease:2001'
    seeded.source = { platform: 'qq', accountId: '3001' }
    writeFileSync(join(ctx.dir, 'ledgers', 'qq:3001->netease:2001.json'), `${JSON.stringify(seeded, null, 2)}\n`, { mode: 0o600 })

    // 第二轮：本来源走「回读 → 同凭据重发」路径，跨来源门禁必须先把它拦下：零写入。
    ctx.resetStats()
    emu.faults.writeEnvelopeError = false
    const second = await ctx.cli(['sync', 'soda', 'netease', '--yes', '--json'])
    ctx.eq(second.code, 0, `被跨来源拦截时不得中止（stderr：${second.stderr.trim()}）`)
    ctx.eq(ctx.now().writeAttempts, 0, `跨来源未结 pending 时，重发路径不得发出任何写入请求（实际 ${ctx.now().writeAttempts}）`)
    ctx.eq(ctx.now().writes, 0, '零写入')
    ctx.check(!emu.state.netease.favorites.some((track) => track.id === neteaseA), '目标确实未被写入')
    ctx.check(hasPath(ctx.now().paths, 'GET /likelist'), '必须先回读目标平台')
    ctx.check(!hasPath(ctx.now().paths, 'POST /like'), `不得发出写入请求（paths：${ctx.now().paths.join(' | ')}）`)
    ctx.eq(ctx.entry(sodaA)?.state, 'pending', '本来源账本必须保持 pending')
    ctx.eq(ctx.entry(sodaA)?.attempts, 1, '不得登记新的尝试')
    ctx.eq(ctx.entry(sodaA)?.lastOutcome, 'rejected', '既有结局不得被改写')
    const skipped = (second.json?.skipped ?? []) as Json[]
    ctx.check(
      skipped.some((item) => item.sourceId === sodaA && String(item.reason).includes('跨来源一律拦截')),
      `必须说明被跨来源拦截（实际 ${JSON.stringify(skipped)}）`,
    )
    assertNoDestructive(ctx, '跨来源重发拦截')
    ctx.note('另一来源对同一目标曲目还有未结 pending 时，本来源的「明确未落库」重发同样零写入（对齐 formal/Sync.tla 的 I6）')
  },
}
// ───────────────────────── 场景：跨来源并发写（目标级锁） ─────────────────────────
const crossSourceConcurrentWrite: Scenario = {
  name: 'cross-source-concurrent-write',
  title: '两个来源并发写同一目标曲目：目标级锁 + 锁内跨源复核（未结 pending 与本轮新增 confirmed）让整轮只发 1 次写入',
  async run(ctx) {
    const { emu } = ctx
    seedAccounts(emu)
    ctx.sessions()
    const sodaA = idFor('soda', 'A')
    const qqA = idFor('qq', 'A')
    const neteaseA = idFor('netease', 'A')

    // 目标级锁的锁键与 engine.ts 一致：只按「目标平台 + 目标账号」算，不含来源。
    const { scopeOf } = await import('../src/core/store.ts')
    const targetLock = scopeOf(['target-write', 'netease', '2001'])
    const locksDir = join(ctx.dir, 'locks')
    const ledgersDir = join(ctx.dir, 'ledgers')
    const pausedFile = join(ctx.dir, 'barrier-paused')
    const goFile = join(ctx.dir, 'barrier-go')

    // 两种结局都要覆盖：A 停在 pending（结果未知）与 A 正常写入并确认（confirmed）。
    // 第二种结局里，B 的旧 ready 计划进锁后必须看到「本轮期间新增的 confirmed」，而不是只查 peer pending。
    const cases: Array<{ label: string; ackEmptyObject: boolean }> = [
      { label: 'A 的写入结果未知（200 空对象，停在 pending）', ackEmptyObject: true },
      { label: 'A 正常写入并确认（confirmed）', ackEmptyObject: false },
    ]

    for (const item of cases) {
      // 每个用例都从干净状态开始：账本、锁文件、目标收藏与统计全部清零。
      for (const folder of [ledgersDir, locksDir]) {
        if (!existsSync(folder)) continue
        for (const name of readdirSync(folder)) rmSync(join(folder, name), { force: true })
      }
      rmSync(pausedFile, { force: true })
      rmSync(goFile, { force: true })
      setFavs(emu, 'soda', ['A'])
      setFavs(emu, 'qq', ['A'])
      setFavs(emu, 'netease', [])
      for (const platform of PLATFORM_LIST) setCatalog(emu, platform, ['A'])
      ctx.resetStats()
      emu.faults.writeAckEmptyObject = item.ackEmptyObject
      try {
        // A：走到「跨源账本已扫过、自己的 pending 尚未发布」那一刻被屏障停住（此时已持目标锁）。
        const first = ctx.cli(['sync', 'soda', 'netease', '--yes', '--json'], {
          MUSICPILOT_BARRIER_LOCK: targetLock,
          MUSICPILOT_BARRIER_TIMEOUT_MS: '20000',
          NODE_OPTIONS: [process.env.NODE_OPTIONS ?? '', '--import=./tests/selftest-barrier.mjs'].filter((part) => part.length > 0).join(' '),
        })
        const pausedDeadline = Date.now() + 15_000
        while (!existsSync(pausedFile) && Date.now() < pausedDeadline) {
          await new Promise<void>((resolve) => setTimeout(resolve, 50))
        }
        ctx.check(existsSync(pausedFile), `${item.label}：A 必须停在账本落盘前（屏障未生效，场景无法判定竞态）`)

        // B：并发跑另一来源。先等 B 完成计划并进入自己的作用域锁（出现新的锁文件即证明计划已生成），
        // 这样放行 A 时 B 的计划一定早于 A 的写入，锁内复核才是在判定「本轮期间新增的确认」。
        // 依据：buildPlan 全程只读、不加任何锁，B 的第一个锁文件就是它自己的作用域锁。
        const locksBefore = new Set(existsSync(locksDir) ? readdirSync(locksDir) : [])
        const second = ctx.cli(['sync', 'qq', 'netease', '--yes', '--json'])
        const plannedDeadline = Date.now() + 15_000
        let planned = false
        while (Date.now() < plannedDeadline) {
          const names = existsSync(locksDir) ? readdirSync(locksDir) : []
          if (names.some((name) => !locksBefore.has(name))) {
            planned = true
            break
          }
          await new Promise<void>((resolve) => setTimeout(resolve, 50))
        }
        ctx.check(planned, `${item.label}：B 必须完成计划并进入写阶段临界区（时序不可判定，场景无法判定竞态）`)

        // A 持目标锁期间 B 必须被挡在门外——零写入、不发布自己的 pending。
        // 给 B 留 5 秒窗口：没有目标锁时它足够走完「扫描 → 发布 → 写」，一旦发出写请求就是缺陷。
        const windowDeadline = Date.now() + 5_000
        while (ctx.now().writeAttempts === 0 && Date.now() < windowDeadline) {
          await new Promise<void>((resolve) => setTimeout(resolve, 100))
        }
        ctx.eq(ctx.now().writeAttempts, 0, `${item.label}：A 持目标锁期间，B 不得发出任何写入请求（实际 ${ctx.now().writeAttempts}）`)
        ctx.check(!hasPath(ctx.now().paths, 'POST /like'), `${item.label}：A 持目标锁期间不得有写入请求（paths：${ctx.now().paths.join(' | ')}）`)

        // 放行 A，两个方向各自跑完。
        writeFileSync(goFile, '')
        const [a, b] = await Promise.all([first, second])

        ctx.eq(ctx.now().writeAttempts, 1, `${item.label}：两个来源合计只能发出 1 次写入请求（实际 ${ctx.now().writeAttempts}）`)
        ctx.eq(ctx.now().writes, 1, `${item.label}：目标平台只能被写入 1 次（实际 ${ctx.now().writes}）`)
        ctx.eq(emu.state.netease.favorites.filter((track) => track.id === neteaseA).length, 1, `${item.label}：网易云里该曲目只能有 1 份`)

        // 写入的必须是 A；B 自己不留任何账本条目，也不得中止。
        ctx.eq(ctx.entry(qqA), undefined, `${item.label}：B 不得为本来源留下任何账本条目`)
        ctx.eq(b.code, 0, `${item.label}：B 被拦截时不得中止（stderr：${b.stderr.trim()}）`)
        const skipped = (b.json?.skipped ?? []) as Json[]
        if (item.ackEmptyObject) {
          // A 停在 pending：跨来源 pending 门禁拦截（第一道）。
          ctx.eq(ctx.entry(sodaA)?.state, 'pending', `${item.label}：A 的账本必须停在 pending（结果未知）`)
          ctx.eq(ctx.entry(sodaA)?.attempts, 1, `${item.label}：A 只登记 1 次尝试`)
          ctx.eq(ctx.entry(sodaA)?.lastOutcome, 'unknown', `${item.label}：A 的结局必须是「结果未知」`)
          ctx.check(
            skipped.some((hit) => hit.sourceId === qqA && String(hit.reason).includes('跨来源一律拦截')),
            `${item.label}：B 必须说明被跨来源拦截（实际 ${JSON.stringify(skipped)}）`,
          )
          ctx.check(a.code !== 0, `${item.label}：A 的写入结果未知时应中止并返回非 0（实际 ${a.code}）`)
        } else {
          // A 已确认：锁内第二道复核必须看到「本轮期间新增的 confirmed」，直接跳过发包（零写入）。
          ctx.eq(ctx.entry(sodaA)?.state, 'confirmed', `${item.label}：A 的账本必须是 confirmed`)
          ctx.eq(ctx.entry(sodaA)?.attempts, 1, `${item.label}：A 只登记 1 次尝试`)
          ctx.check(
            skipped.some((hit) => hit.sourceId === qqA && hit.state === 'present' && String(hit.reason).includes('本轮期间')),
            `${item.label}：B 必须说明目标已由另一来源在本轮期间写入并确认（实际 ${JSON.stringify(skipped)}）`,
          )
          ctx.eq(a.code, 0, `${item.label}：A 正常写入时不得中止（stderr：${a.stderr.trim()}）`)
        }
        assertNoDestructive(ctx, `跨来源并发写（${item.label}）`)
      } finally {
        emu.faults.writeAckEmptyObject = false
        rmSync(pausedFile, { force: true })
        rmSync(goFile, { force: true })
      }
    }
    ctx.note('目标级锁把「跨源扫描 + 发布 pending + 写 + 结账」压成原子，锁内再复核跨源 pending 与本轮新增的 confirmed：两种结局下并发都只发 1 次写入（对齐 formal/Sync.tla 的 I6 与三条动作断言）')
  },
}
// ───────────────────────── 场景：跨来源快照时间界线（双屏障） ─────────────────────────
const crossSourceSnapshotGap: Scenario = {
  name: 'cross-source-snapshot-gap',
  title: '第二路在「读完空目标快照、正要开自己账本」时停住：第一路随后写入并确认，第二路锁内必须按快照起点判定为本轮新增（零写入）',
  async run(ctx) {
    const { emu } = ctx
    seedAccounts(emu)
    ctx.sessions()
    const sodaA = idFor('soda', 'A')
    const qqA = idFor('qq', 'A')
    const neteaseA = idFor('netease', 'A')

    // 目标级锁的锁键与 engine.ts 一致：只按「目标平台 + 目标账号」算，不含来源。
    const { scopeOf } = await import('../src/core/store.ts')
    const targetLock = scopeOf(['target-write', 'netease', '2001'])
    const ledgersDir = join(ctx.dir, 'ledgers')
    const locksDir = join(ctx.dir, 'locks')
    const aPaused = join(ctx.dir, 'barrier-a-paused')
    const aGo = join(ctx.dir, 'barrier-a-go')
    const bPaused = join(ctx.dir, 'barrier-b-paused')
    const bGo = join(ctx.dir, 'barrier-b-go')
    const barrierFiles = [aPaused, aGo, bPaused, bGo]

    for (const folder of [ledgersDir, locksDir]) {
      if (!existsSync(folder)) continue
      for (const name of readdirSync(folder)) rmSync(join(folder, name), { force: true })
    }
    for (const file of barrierFiles) rmSync(file, { force: true })
    setFavs(emu, 'soda', ['A'])
    setFavs(emu, 'qq', ['A'])
    setFavs(emu, 'netease', [])
    for (const platform of PLATFORM_LIST) setCatalog(emu, platform, ['A'])
    ctx.resetStats()

    const waitFor = async (file: string, label: string): Promise<void> => {
      const deadline = Date.now() + 15_000
      while (!existsSync(file) && Date.now() < deadline) {
        await new Promise<void>((resolve) => setTimeout(resolve, 50))
      }
      ctx.check(existsSync(file), `${label}（屏障未生效，场景无法判定竞态）`)
    }

    try {
      // A：停在「账本落盘」那一刻——已持目标锁、跨源账本已扫过、自己的 pending 尚未发布。
      const first = ctx.cli(['sync', 'soda', 'netease', '--yes', '--json'], {
        MUSICPILOT_BARRIER_FN: 'rename',
        MUSICPILOT_BARRIER_LOCK: targetLock,
        MUSICPILOT_BARRIER_PAUSED: aPaused,
        MUSICPILOT_BARRIER_GO: aGo,
        MUSICPILOT_BARRIER_TIMEOUT_MS: '20000',
        NODE_OPTIONS: [process.env.NODE_OPTIONS ?? '', '--import=./tests/selftest-barrier.mjs'].filter((part) => part.length > 0).join(' '),
      })
      await waitFor(aPaused, 'A 必须停在账本落盘前')

      // B：停在「刚读完空目标快照、正要打开自己的账本」那一刻（计划阶段，尚未取 plan.now、尚未加锁）。
      // 这正是时间界线的窗口：此后第一路完成的写入与确认，必须仍算「本轮新增」。
      const second = ctx.cli(['sync', 'qq', 'netease', '--yes', '--json'], {
        MUSICPILOT_BARRIER_FN: 'exists',
        MUSICPILOT_BARRIER_PAUSED: bPaused,
        MUSICPILOT_BARRIER_GO: bGo,
        MUSICPILOT_BARRIER_TIMEOUT_MS: '20000',
        NODE_OPTIONS: [process.env.NODE_OPTIONS ?? '', '--import=./tests/selftest-barrier.mjs'].filter((part) => part.length > 0).join(' '),
      })
      await waitFor(bPaused, 'B 必须停在打开自己账本之前')

      // 两个屏障都停住时不得有任何写入请求。
      ctx.eq(ctx.now().writeAttempts, 0, `两个屏障停住期间不得有写入请求（实际 ${ctx.now().writeAttempts}）`)

      // 放行 A：它发布 pending、写入并确认（此时 B 的计划还停在「读完空快照」之后）。
      writeFileSync(aGo, '')
      const a = await first
      ctx.eq(ctx.now().writeAttempts, 1, `放行 A 后只能有 A 的 1 次写入请求（实际 ${ctx.now().writeAttempts}）`)
      ctx.eq(ctx.entry(sodaA)?.state, 'confirmed', 'A 的账本必须是 confirmed')
      ctx.eq(a.code, 0, `A 正常写入时不得中止（stderr：${a.stderr.trim()}）`)

      // 放行 B：它此时才取 plan.now，但时间界线必须是「发起目标快照读取之前」。
      writeFileSync(bGo, '')
      const b = await second

      ctx.eq(ctx.now().writeAttempts, 1, `整轮只能发出 1 次写入请求（实际 ${ctx.now().writeAttempts}）`)
      ctx.eq(ctx.now().writes, 1, `目标平台只能被写入 1 次（实际 ${ctx.now().writes}）`)
      ctx.eq(emu.state.netease.favorites.filter((track) => track.id === neteaseA).length, 1, '网易云里该曲目只能有 1 份')
      ctx.eq(ctx.entry(qqA), undefined, 'B 不得为本来源留下任何账本条目')
      ctx.eq(b.code, 0, `B 被拦截时不得中止（stderr：${b.stderr.trim()}）`)
      const skipped = (b.json?.skipped ?? []) as Json[]
      ctx.check(
        skipped.some((hit) => hit.sourceId === qqA && hit.state === 'present' && String(hit.reason).includes('本轮期间')),
        `B 必须说明目标已由另一来源在本轮期间写入并确认（实际 ${JSON.stringify(skipped)}）`,
      )
      assertNoDestructive(ctx, '跨来源快照时间界线')
    } finally {
      for (const file of barrierFiles) rmSync(file, { force: true })
    }
    ctx.note('锁内跨源 confirmed 复核的时间界线取「发起目标快照读取之前」：读完空快照之后才由并发来源完成的确认一律算本轮新增，第二路零写入（堵住 plan.now 晚于快照读取的窗口）')
  },
}
// ───────────────────────── 场景：游标并发合并写 ─────────────────────────
const watchCursorConcurrentMerge: Scenario = {
  name: 'watch-cursor-concurrent-merge',
  title: '两路并发更新不同方向的游标：锁内重读合并 + 0600 原子写，state/watch-cursors.json 零丢失',
  async run(ctx) {
    const { advanceCursor, cursorFile, cursorKey, initializeBaseline, openCursors, saveCursors } = await import('../src/watch/watch-cursor.ts')
    rmSync(cursorFile(), { force: true })

    // 两路各自拿着「只有自己方向」的内存游标并发落盘：整本覆写的旧实现里，后写者会抹掉先写者的方向。
    const sodaToNetease = cursorKey('soda', '1001', 'netease', '2001')
    const qqToNetease = cursorKey('qq', '3001', 'netease', '2001')
    const sodaA = idFor('soda', 'A')
    const qqA = idFor('qq', 'A')
    const first = openCursors()
    advanceCursor(first, sodaToNetease, [sodaA], true)
    const second = openCursors()
    advanceCursor(second, qqToNetease, [qqA], true)
    await Promise.all([saveCursors(first), saveCursors(second)])

    const merged = openCursors()
    ctx.check((merged.cursors[sodaToNetease] ?? []).includes(sodaA), `汽水→网易云游标必须保留（实际 ${JSON.stringify(merged.cursors)}）`)
    ctx.check((merged.cursors[qqToNetease] ?? []).includes(qqA), `QQ→网易云游标必须保留（实际 ${JSON.stringify(merged.cursors)}）`)
    ctx.eq(statSync(cursorFile()).mode & 0o777, 0o600, '游标文件权限必须是 0600')

    // 同一方向再次落盘：并集去重，不回退已有游标，也不碰另一方向。
    const again = openCursors()
    advanceCursor(again, sodaToNetease, [sodaA, idFor('soda', 'B')], true)
    await saveCursors(again)
    const final = openCursors()
    ctx.eq((final.cursors[sodaToNetease] ?? []).length, 2, '同方向重复游标必须去重')
    ctx.check((final.cursors[qqToNetease] ?? []).includes(qqA), '另一方向游标不得被覆盖')

    const established = await Promise.all([
      initializeBaseline(sodaToNetease, [], Date.now()),
      initializeBaseline(sodaToNetease, [sodaA], Date.now()),
      initializeBaseline(qqToNetease, [], Date.now()),
    ])
    ctx.eq(established.filter(Boolean).length, 2, '同方向并发只接受最先建立的空基线，其他方向独立')
    ctx.eq(openCursors().baselines?.[sodaToNetease]?.length, 0, '不得将后到快照的新曲并入基线')
    const incrementalA = { version: 1 as const, updatedAt: 0, cursors: {} }
    const incrementalB = { version: 1 as const, updatedAt: 0, cursors: {} }
    advanceCursor(incrementalA, sodaToNetease, [sodaA], false)
    advanceCursor(incrementalB, qqToNetease, [qqA], false)
    await Promise.all([saveCursors(incrementalA), saveCursors(incrementalB)])
    const baselines = openCursors().baselines
    ctx.eq(baselines?.[sodaToNetease]?.[0], sodaA, '增量游标合并保留汽水方向')
    ctx.eq(baselines?.[qqToNetease]?.[0], qqA, '增量游标合并保留 QQ 方向')

    rmSync(cursorFile(), { force: true })
    ctx.note('游标落盘改为锁内重读合并 + 0600 原子写：两路并发更新不同方向零丢失')
  },
}
// ───────────────────────── 场景：网易云防缓存读（timestamp + 强制回源） ─────────────────────────
const neteaseFreshReadCacheBust: Scenario = {
  name: 'netease-fresh-read-cache-bust',
  title: '网易云「我喜欢」相关读取（/likelist、/user/playlist、/playlist/track/all）必须带 timestamp 与 x-apicache-force-fetch，绕开本地桥 2 分钟 apicache',
  async run(ctx) {
    const { emu } = ctx
    ctx.fresh()
    seedAccounts(emu)
    ctx.sessions()
    setFavs(emu, 'soda', ['A', 'B'])
    setFavs(emu, 'netease', [])
    for (const platform of PLATFORM_LIST) setCatalog(emu, platform, ['A', 'B'])
    const tracked = ['/likelist', '/user/playlist', '/playlist/track/all']
    const reads: Array<{ path: string; search: string; headers: unknown }> = []
    emu.onRequest = (info) => {
      if (info.platform !== 'netease' || !tracked.includes(info.path)) return
      reads.push({ path: info.path, search: info.search, headers: info.headers })
    }
    try {
      ctx.resetStats()
      const run = await ctx.cli(['sync', 'soda', 'netease', '--yes', '--json'])
      ctx.eq(run.code, 0, `同步应成功（stderr：${run.stderr.trim()}）`)
      ctx.eq(ctx.now().writes, 2, `两首应各写入一次（实际 ${ctx.now().writes}）`)
    } finally {
      emu.onRequest = null
    }
    for (const path of tracked) {
      ctx.check(
        reads.some((item) => item.path === path),
        `必须真的读过 ${path}（实际 ${JSON.stringify(reads.map((item) => item.path))}）`,
      )
    }
    for (const item of reads) {
      const timestamp = new URLSearchParams(item.search).get('timestamp')
      ctx.check(
        timestamp !== null && /^\d{10,}$/.test(timestamp),
        `${item.path} 必须带毫秒级 timestamp 防缓存参数（实际 ${item.search}）`,
      )
      const headers = item.headers as Record<string, unknown>
      ctx.eq(
        String(headers['x-apicache-force-fetch']).toLowerCase(),
        'true',
        `${item.path} 必须带 x-apicache-force-fetch: true 头`,
      )
    }
    assertNoDestructive(ctx, '防缓存读')
    ctx.note(`网易云 ${reads.length} 次列表读取全部带 timestamp 与 x-apicache-force-fetch；不靠缓存键碰运气`)
  },
}

// ───────────────────────── 场景：/likelist 滞后而歌单已可见时不得误入 checking（异常 A） ─────────────────────────
const neteaseLikelistStaleCrosscheck: Scenario = {
  name: 'netease-likelist-stale-crosscheck',
  title: '/likelist 持续滞后但「喜欢的音乐」歌单已可见：写入后必须直接确认，后续巡检不得把已同步曲目误判为 checking / suppressed',
  async run(ctx) {
    const { emu } = ctx
    ctx.fresh()
    seedAccounts(emu)
    ctx.sessions()
    setFavs(emu, 'soda', ['A'])
    setFavs(emu, 'netease', [])
    setFavs(emu, 'qq', ['A'])
    for (const platform of PLATFORM_LIST) setCatalog(emu, platform, ['A'])
    const sodaA = idFor('soda', 'A')
    const neteaseA = idFor('netease', 'A')
    // 写入已进歌单（/playlist/track/all 可见），但 /likelist 一直查无——真机实测的滞后形态。
    emu.faults.neteaseLikelistStaleIds = [neteaseA]
    emu.faults.neteaseLikelistStaleTimes = 50
    try {
      ctx.resetStats()
      const first = await ctx.cli(['sync', 'soda', 'netease', '--yes', '--json'])
      ctx.eq(first.code, 0, `首轮同步应成功（stderr：${first.stderr.trim()}）`)
      ctx.eq(ctx.now().writes, 1, `应写入 1 次（实际 ${ctx.now().writes}）`)
      ctx.eq(ctx.entry(sodaA)?.state, 'confirmed', '写后回读必须借歌单交叉确认直接转 confirmed')
      // 第二轮：/likelist 仍然滞后，账本已是 confirmed，不得被回读判成 checking 或 suppressed。
      ctx.resetStats()
      const second = await ctx.cli(['watch', '--once', '--backfill', '--json'])
      ctx.eq(second.code, 0, `第二轮巡检应成功（stderr：${second.stderr.trim()}）`)
      ctx.eq(ctx.now().writeAttempts, 0, `不得重复发写入请求（实际 ${ctx.now().writeAttempts}）`)
      ctx.eq(ctx.now().writes, 0, '第二轮零写入')
      ctx.check(!ctx.now().writeIds.includes(neteaseA), `不得对网易云该曲重发写入（实际 ${JSON.stringify(ctx.now().writeIds)}）`)
      ctx.eq(ctx.entry(sodaA)?.state, 'confirmed', '账本必须保持 confirmed')
      ctx.eq(
        ctx.entries().filter((item) => item.entry?.state === 'checking').length,
        0,
        `不得有任何条目进入 checking（实际 ${JSON.stringify(ctx.entries().map((item) => item.entry?.state))}）`,
      )
      ctx.eq(
        ctx.entries().filter((item) => item.entry?.state === 'suppressed').length,
        0,
        `不得有任何条目被抑制（实际 ${JSON.stringify(ctx.entries().map((item) => item.entry?.state))}）`,
      )
    } finally {
      emu.faults.neteaseLikelistStaleIds = []
      emu.faults.neteaseLikelistStaleTimes = 0
    }
    assertNoDestructive(ctx, 'likelist 滞后交叉确认')
    ctx.note('/likelist 滞后 50 次而歌单可见：写入后直接 confirmed，后续巡检零写入、零 checking、零 suppressed')
  },
}

// ───────────────────────── 场景：「喜欢的音乐」歌单读取异常一律 fail-closed ─────────────────────────
const neteasePlaylistFailClosed: Scenario = {
  name: 'netease-playlist-fail-closed',
  title: '「喜欢的音乐」歌单读取异常（partial、找不到 specialType=5、缺归属字段、归属不符、空页却声明还有更多、401）一律中止且零写入，绝不当成空列表',
  async run(ctx) {
    const { emu } = ctx
    const expectDefect = async (label: string, arm: () => void, needle: string, codes: number[] = [1]) => {
      ctx.fresh()
      seedAccounts(emu)
      ctx.sessions()
      setFavs(emu, 'soda', ['A'])
      setFavs(emu, 'netease', [])
      setFavs(emu, 'qq', [])
      for (const platform of PLATFORM_LIST) setCatalog(emu, platform, ['A'])
      arm()
      ctx.resetStats()
      const run = await ctx.cli(['sync', 'soda', 'netease', '--yes', '--json'])
      ctx.check(
        codes.includes(run.code),
        `${label}：必须中止并返回 ${codes.join(' / ')}（实际 ${run.code}，stderr：${run.stderr.trim()}）`,
      )
      ctx.check(run.stderr.includes(needle), `${label}：必须给出原因「${needle}」（stderr：${run.stderr.trim()}）`)
      ctx.eq(ctx.now().writes, 0, `${label}：不得有任何写入生效`)
      ctx.eq(ctx.now().writeAttempts, 0, `${label}：不得发出任何写入请求`)
      ctx.eq(ctx.ledgers().length, 0, `${label}：不得创建账本`)
      ctx.eq(ctx.entries().length, 0, `${label}：不得留下任何账本条目`)
    }
    // a) 歌单读取带 partial：数据不完整，绝不能当成「目标没有这首」。
    await expectDefect('歌单 partial', () => { emu.faults.neteasePlaylistPartial = true }, '数据不完整')
    // b) /user/playlist 里没有 specialType=5 的「喜欢的音乐」：无法交叉确认，必须中止。
    await expectDefect('找不到喜欢的音乐', () => { emu.faults.neteaseLikedPlaylistMissing = true }, '找不到「喜欢的音乐」')
    // c) 歌单曲目读取 401：鉴权失效，必须中止（而不是当作查无）；CLI 对 AuthFailure 的退出码是 4。
    await expectDefect('歌单曲目 401', () => { emu.faults.unauthorizedPaths = ['/playlist/track/all'] }, '重新扫码登录', [1, 4])
    // d) specialType=5 的歌单既没有 userId 也没有 creator.userId：归属无法确认，绝不能跳过校验当查无处理。
    await expectDefect('歌单缺归属字段', () => { emu.faults.neteaseLikedPlaylistOwner = 'missing' }, '缺少所属账号')
    // e) 歌单 userId 属于别的账号：必须严格比对并中止。
    await expectDefect('歌单归属不符', () => { emu.faults.neteaseLikedPlaylistOwner = 'foreign' }, '不属于当前账号')
    // f) /playlist/track/all 返回 { code: 200, songs: [], more: true }：分页不前进/截断异常，不得当作读完。
    await expectDefect('空页却声明还有更多', () => { emu.faults.neteasePlaylistEmptyPageMore = true }, '空页却声明还有更多')
    // g) 只有 creator.userId 时归属校验照常通过（不得因缺 userId 误中止），目标已拥有则零写入。
    ctx.fresh()
    seedAccounts(emu)
    ctx.sessions()
    setFavs(emu, 'soda', ['A'])
    setFavs(emu, 'netease', ['A'])
    setFavs(emu, 'qq', [])
    for (const platform of PLATFORM_LIST) setCatalog(emu, platform, ['A'])
    emu.faults.neteaseLikedPlaylistOwner = 'creator'
    ctx.resetStats()
    const viaCreator = await ctx.cli(['sync', 'soda', 'netease', '--yes', '--json'])
    ctx.eq(viaCreator.code, 0, `只有 creator.userId 时不得中止（stderr：${viaCreator.stderr.trim()}）`)
    ctx.eq(ctx.now().writeAttempts, 0, `目标已拥有，不得发出写入请求（实际 ${ctx.now().writeAttempts}）`)
    ctx.eq(ctx.now().writes, 0, '零写入')
    emu.faults.neteaseLikedPlaylistOwner = 'self'
    assertNoDestructive(ctx, '歌单读取异常')
    ctx.note('歌单 partial / 找不到 / 401 / 缺归属字段 / 归属不符 / 空页却 more=true：6 个组合全部中止，写入 0 次、账本 0 个；只有 creator.userId 时照常通过')
  },
}

// ───────────────────────── 场景：服务端压小歌单页长时必须分页读完并去重 ─────────────────────────
const neteasePlaylistPaging: Scenario = {
  name: 'netease-playlist-paging',
  title: '服务端把歌单页长压小时必须分页读完并去重：歌单是唯一可信来源时也不得漏读、不得重复写入',
  async run(ctx) {
    const { emu } = ctx
    ctx.fresh()
    seedAccounts(emu)
    ctx.sessions()
    const keys: SongKey[] = ['A', 'B', 'C', 'D', 'E']
    setFavs(emu, 'soda', keys)
    setFavs(emu, 'netease', keys)
    for (const platform of PLATFORM_LIST) setCatalog(emu, platform, keys)
    // /likelist 全部查无：只靠歌单分页才能拿到完整快照；页长压到 2，漏读会被「整页无新曲目」拦下。
    emu.faults.neteaseLikelistStaleIds = keys.map((key) => idFor('netease', key))
    emu.faults.neteaseLikelistStaleTimes = 50
    emu.faults.neteasePlaylistPageSize = 2
    try {
      ctx.resetStats()
      const run = await ctx.cli(['sync', 'soda', 'netease', '--yes', '--json'])
      ctx.eq(run.code, 0, `同步应成功：分页必须读完（stderr：${run.stderr.trim()}）`)
      ctx.eq(ctx.now().writeAttempts, 0, `目标已全部拥有，不得发出写入请求（实际 ${ctx.now().writeAttempts}）`)
      ctx.eq(ctx.now().writes, 0, '零写入')
      ctx.eq(emu.state.netease.favorites.length, keys.length, '网易云收藏数不得因重复写入而变化')
      ctx.eq(new Set(emu.state.netease.favorites.map((track) => track.id)).size, keys.length, '网易云收藏不得出现重复曲目')
      // 真机实测：/user/playlist 声明的 trackCount（559）可以大于 /playlist/track/all 实际返回的条数（551），
      // 声明条数不能当完整性判据，否则真实读取会被全部中止。
      emu.faults.neteasePlaylistDeclaredExtra = 3
      ctx.resetStats()
      const declared = await ctx.cli(['sync', 'soda', 'netease', '--yes', '--json'])
      ctx.eq(declared.code, 0, `声明条数多于实际返回时不得中止（stderr：${declared.stderr.trim()}）`)
      ctx.eq(ctx.now().writeAttempts, 0, `仍不得发出写入请求（实际 ${ctx.now().writeAttempts}）`)
      ctx.eq(ctx.now().writes, 0, '仍零写入')
    } finally {
      emu.faults.neteaseLikelistStaleIds = []
      emu.faults.neteaseLikelistStaleTimes = 0
      emu.faults.neteasePlaylistPageSize = 0
      emu.faults.neteasePlaylistDeclaredExtra = 0
    }
    assertNoDestructive(ctx, '歌单分页')
    ctx.note('页长压到 2、/likelist 全查无：歌单分页读满 5 首去重后零写入，无漏读无重复；声明条数多于实到条数不中止')
  },
}

// ───────────────────────── 场景：并发读取的防缓存 timestamp 必须严格唯一 ─────────────────────────
/**
 * 独立进程里并发读 N 次网易云「我喜欢」，并把时钟冻结在同一毫秒（Date.now() 必然重复）。
 * 只有单调递增的 timestamp 才能让每个请求的缓存键都不同；返回子进程的结果与它发出的 timestamp。
 */
async function probeConcurrentFavorites(dir: string, base: string, times: number): Promise<{ code: number; out: string }> {
  const probe = join(dir, 'fresh-probe.mjs')
  writeFileSync(
    probe,
    [
      `process.env.MUSICPILOT_STATE = ${JSON.stringify(dir)}`,
      `process.env.MUSICPILOT_NETEASE_BASE = ${JSON.stringify(base)}`,
      `process.env.MUSICPILOT_TRUST_BRIDGE = 'off'`,
      `const { adapterFor } = await import(${JSON.stringify(join(ROOT, 'src/platforms/adapters.ts'))})`,
      `const adapter = adapterFor('netease', { cookie: 'MUSIC_U=emu-selftest' })`,
      `const realNow = Date.now`,
      `Date.now = () => 1767000000000`,
      `const results = await Promise.allSettled(Array.from({ length: ${times} }, () => adapter.favorites()))`,
      `Date.now = realNow`,
      `const failed = results.filter((item) => item.status === 'rejected')`,
      `console.log(JSON.stringify({ total: results.length, failed: failed.length, firstError: failed[0]?.reason?.message ?? null }))`,
      '',
    ].join('\n'),
  )
  const child = spawn(process.execPath, [probe], {
    cwd: ROOT,
    env: { ...process.env, MUSICPILOT_STATE: dir, MUSICPILOT_NETEASE_BASE: base, MUSICPILOT_TRUST_BRIDGE: 'off' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let out = ''
  child.stdout.on('data', (chunk) => {
    out += String(chunk)
  })
  child.stderr.on('data', (chunk) => {
    out += String(chunk)
  })
  const code = await new Promise<number>((resolve) => child.on('exit', (value) => resolve(value ?? 1)))
  return { code, out: out.trim() }
}

const neteaseFreshTimestampUnique: Scenario = {
  name: 'netease-fresh-timestamp-unique',
  title: '并发读取时防缓存 timestamp 必须严格唯一：同毫秒并发 64 次也不得重复（重复即命中同一份 apicache 旧 body）',
  async run(ctx) {
    const { emu } = ctx
    ctx.fresh()
    seedAccounts(emu)
    ctx.sessions()
    setFavs(emu, 'netease', ['A', 'B'])
    for (const platform of PLATFORM_LIST) setCatalog(emu, platform, ['A', 'B'])
    const timestamps: string[] = []
    emu.onRequest = (info) => {
      if (info.platform !== 'netease') return
      const value = new URLSearchParams(info.search).get('timestamp')
      if (value !== null) timestamps.push(value)
    }
    let probe: { code: number; out: string }
    try {
      ctx.resetStats()
      probe = await probeConcurrentFavorites(ctx.dir, ctx.base, 64)
    } finally {
      emu.onRequest = null
    }
    ctx.eq(probe.code, 0, `并发读取子进程应正常退出（输出：${probe.out}）`)
    ctx.check(probe.out.includes('"failed":0'), `64 次并发读取都应成功（输出：${probe.out}）`)
    ctx.check(timestamps.length >= 64 * 3, `64 次并发读取应至少发出 ${64 * 3} 个 timestamp（实际 ${timestamps.length}）`)
    ctx.eq(
      new Set(timestamps).size,
      timestamps.length,
      `并发 timestamp 必须严格唯一（${timestamps.length} 个里只有 ${new Set(timestamps).size} 个不同）`,
    )
    ctx.check(
      timestamps.every((value) => /^\d{10,}$/.test(value)),
      'timestamp 必须是毫秒级数字',
    )
    ctx.check(
      timestamps.every((value) => Number(value) >= 1767000000000),
      'timestamp 不得回退到冻结时刻之前',
    )
    ctx.eq(ctx.now().writes, 0, '只读探测不得有任何写入')
    ctx.eq(ctx.now().writeAttempts, 0, '只读探测不得发出任何写入请求')
    assertNoDestructive(ctx, '并发唯一 timestamp')
    ctx.note(`冻结时钟下并发 64 次读取：${timestamps.length} 个 timestamp 全部唯一`)
  },
}

// ───────────────────────── 场景：轮内换号不得把新账号的写入记到旧账号游标 ─────────────────────────
const watchAccountSwitchNoCursorDrift: Scenario = {
  name: 'watch-account-switch-no-cursor-drift',
  title: '轮内换号必须零写入且不推进旧账号游标：建计划前换号与写前换号都要中止，切回旧账号后必须补齐',
  async run(ctx) {
    const { emu } = ctx
    seedAccounts(emu)
    // 只登录汽水与网易云：把方向收敛成一条，避免其他方向干扰计数。
    ctx.session('soda', '1001')
    ctx.session('netease', '2001')
    setFavs(emu, 'soda', ['A'])
    setFavs(emu, 'netease', [])
    setFavs(emu, 'qq', [])
    setCatalog(emu, 'soda', ['A'])
    setCatalog(emu, 'netease', ['A'])
    const sodaA = idFor('soda', 'A')
    const neteaseA = idFor('netease', 'A')
    const libraryFile = join(ctx.dir, 'library.json')
    const cursorFile = join(ctx.dir, 'watch-cursors.json')
    const keyA = 'soda:1001->netease:2001'
    const cursorsOf = (): Record<string, string[]> => {
      if (!existsSync(cursorFile)) return {}
      const parsed = JSON.parse(readFileSync(cursorFile, 'utf8')) as Json
      return (parsed.cursors ?? {}) as Record<string, string[]>
    }
    const libraryHasNetease = (): boolean => {
      if (!existsSync(libraryFile)) return false
      const lib = JSON.parse(readFileSync(libraryFile, 'utf8')) as Json
      return ((lib.tracks ?? []) as Json[]).some((track) => track?.platforms?.netease !== undefined)
    }
    const switchToB = (): void => {
      emu.state.netease.accountId = '9299'
      writeSession(ctx.dir, 'netease', '9299')
    }
    const assertNoDrift = (round: Json, where: string): void => {
      const dir = directionOf(round, 'soda', 'netease')
      ctx.check(dir?.status !== 'synced', `${where}：换号后该方向绝不能算同步完成（实际 ${String(dir?.status)}）`)
      ctx.eq(dir?.written, 0, `${where}：不得写入`)
      ctx.eq(ctx.now().writeAttempts, 0, `${where}：不得发出任何写入请求（实际 ${ctx.now().writeAttempts}）`)
      ctx.eq(ctx.now().writes, 0, `${where}：零写入`)
      ctx.eq(emu.state.netease.favorites.length, 0, `${where}：网易云不得被写入`)
      const settled = Object.values(cursorsOf()).flat()
      ctx.check(!settled.includes(sodaA), `${where}：任何方向的游标都不得记入这首（实际 ${JSON.stringify(settled)}）`)
      ctx.check(!(cursorsOf()[keyA] ?? []).includes(sodaA), `${where}：旧账号游标不得推进`)
      ctx.check(!libraryHasNetease(), `${where}：本地库不得出现网易云记录`)
    }
    // 阶段一：计划已按快照账号 A 生成，搜索阶段换号 → 锁内写前复核会话必须拒绝写入。
    emu.onRequest = (info) => {
      if (info.platform === 'netease' && info.path.includes('/cloudsearch')) switchToB()
    }
    try {
      ctx.resetStats()
      const first = await ctx.cli(['watch', '--once', '--backfill', '--json'])
      ctx.eq(first.code, 0, `阶段一巡检应成功（stderr：${first.stderr.trim()}）`)
      const round = first.json?.rounds?.[0]
      assertNoDrift(round, '写前换号')
      const message = String(directionOf(round, 'soda', 'netease')?.message ?? '')
      ctx.check(message.includes('切换'), `阶段一必须说明换号中止（实际 ${message}）`)
    } finally {
      emu.onRequest = null
      emu.state.netease.accountId = '2001'
      ctx.session('netease', '2001')
    }
    // 阶段二：快照仍是 A，但建计划读账号时已经换成 B → 期望账号绑定必须中止该方向。
    // 网易云快照读取自带一次「读后复核」验号（/likelist 之后的第 1 次 /user/account），
    // 所以第 2 次 /user/account 才是建计划阶段读账号：在那里换号。
    let likelistSeen = false
    let accountAfterLikelist = 0
    let switched = false
    emu.onRequest = (info) => {
      if (switched || info.platform !== 'netease') return
      if (info.path.includes('/likelist')) {
        likelistSeen = true
        return
      }
      if (likelistSeen && info.path.includes('/user/account')) {
        accountAfterLikelist += 1
        if (accountAfterLikelist >= 2) {
          switched = true
          switchToB()
        }
      }
    }
    try {
      ctx.resetStats()
      const second = await ctx.cli(['watch', '--once', '--backfill', '--json'])
      ctx.eq(second.code, 0, `阶段二巡检应成功（stderr：${second.stderr.trim()}）`)
      const round = second.json?.rounds?.[0]
      assertNoDrift(round, '建计划前换号')
      const message = String(directionOf(round, 'soda', 'netease')?.message ?? '')
      ctx.check(message.includes('切换'), `阶段二必须说明换号中止（实际 ${message}）`)
    } finally {
      emu.onRequest = null
      emu.state.netease.accountId = '2001'
      ctx.session('netease', '2001')
    }
    // 阶段三：切回旧账号 A，必须真的补齐（证明前两轮没有把游标推进）。
    ctx.resetStats()
    const third = await ctx.cli(['watch', '--once', '--backfill', '--json'])
    ctx.eq(third.code, 0, `阶段三巡检应成功（stderr：${third.stderr.trim()}）`)
    const round = third.json?.rounds?.[0]
    ctx.eq(directionOf(round, 'soda', 'netease')?.status, 'synced', '切回旧账号后必须补齐')
    ctx.eq(ctx.now().writes, 1, '切回旧账号后必须真的写入 1 首')
    ctx.check(
      emu.state.netease.favorites.some((track) => track.id === neteaseA),
      '旧账号 A 必须被写入',
    )
    ctx.check((cursorsOf()[keyA] ?? []).includes(sodaA), '补齐后旧账号游标才推进')
    assertNoDestructive(ctx, '轮内换号')
    ctx.note('写前换号与建计划前换号都零写入、不推进旧游标、不入库；切回旧账号后照常补齐')
  },
}
// ───────────────────────── 场景：因 --search-limit 预算截断未搜索的曲目不得推进游标 ─────────────────────────
const watchSearchLimitCursor: Scenario = {
  name: 'watch-search-limit-cursor',
  title: '因 --search-limit 预算截断未搜索的曲目不得推进游标：首轮只写 1 首，调大上限后必须补齐剩余曲目',
  async run(ctx) {
    const { emu } = ctx
    seedAccounts(emu)
    ctx.session('soda', '1001')
    ctx.session('netease', '2001')
    setFavs(emu, 'soda', ['A', 'B'])
    setFavs(emu, 'netease', [])
    setFavs(emu, 'qq', [])
    setCatalog(emu, 'soda', ['A', 'B'])
    setCatalog(emu, 'netease', ['A', 'B'])
    const sodaA = idFor('soda', 'A')
    const sodaB = idFor('soda', 'B')
    const cursorFile = join(ctx.dir, 'watch-cursors.json')
    const key = 'soda:1001->netease:2001'
    const cursorsOf = (): Record<string, string[]> => {
      if (!existsSync(cursorFile)) return {}
      const parsed = JSON.parse(readFileSync(cursorFile, 'utf8')) as Json
      return (parsed.cursors ?? {}) as Record<string, string[]>
    }
    ctx.resetStats()
    const first = await ctx.cli(['watch', '--once', '--backfill', '--search-limit', '1', '--json'])
    ctx.eq(first.code, 0, `首轮巡检应成功（stderr：${first.stderr.trim()}）`)
    const round = first.json?.rounds?.[0]
    ctx.eq(ctx.now().writes, 1, `首轮只允许写入 1 首（实际 ${ctx.now().writes}）`)
    ctx.eq(emu.state.netease.favorites.length, 1, '网易云首轮只能有 1 首')
    ctx.eq(directionOf(round, 'soda', 'netease')?.status, 'synced', '首轮方向应正常完成')
    const settled1 = (cursorsOf()[key] ?? []).filter((id) => id === sodaA || id === sodaB)
    ctx.eq(settled1.length, 1, `首轮游标只能记 1 首已处理的源曲目（实际 ${JSON.stringify(settled1)}）`)
    const missing = settled1[0] === sodaA ? sodaB : sodaA
    ctx.check(!(cursorsOf()[key] ?? []).includes(missing), '因预算截断未搜索的那首绝不能记入游标')
    const alerts = (round?.alerts ?? []) as string[]
    ctx.check(
      alerts.some((item) => item.includes('未完成决策')),
      `必须告警未完成决策（实际 ${JSON.stringify(alerts)}）`,
    )
    // 第二轮：调大上限，必须真的搜索并补齐剩下那首。
    ctx.resetStats()
    const second = await ctx.cli(['watch', '--once', '--backfill', '--search-limit', '2', '--json'])
    ctx.eq(second.code, 0, `第二轮巡检应成功（stderr：${second.stderr.trim()}）`)
    ctx.eq(ctx.now().writes, 1, `第二轮必须补齐剩余 1 首（实际 ${ctx.now().writes}）`)
    ctx.eq(emu.state.netease.favorites.length, 2, '网易云必须两首都有')
    ctx.check(hasPath(ctx.now().paths, '/cloudsearch'), '第二轮必须真的搜索（不得零搜索零写入）')
    const settled2 = cursorsOf()[key] ?? []
    ctx.check(settled2.includes(sodaA) && settled2.includes(sodaB), `两首都必须记入游标（实际 ${JSON.stringify(settled2)}）`)
    // 第三轮：无变化，零写入零请求。
    ctx.resetStats()
    const third = await ctx.cli(['watch', '--once', '--backfill', '--search-limit', '2', '--json'])
    ctx.eq(third.code, 0, `第三轮巡检应成功（stderr：${third.stderr.trim()}）`)
    ctx.eq(ctx.now().writeAttempts, 0, `第三轮不得发出任何写入请求（实际 ${ctx.now().writeAttempts}）`)
    ctx.eq(ctx.now().writes, 0, '第三轮零写入')
    ctx.eq(directionOf(third.json?.rounds?.[0], 'soda', 'netease')?.status, 'skipped', '第三轮方向应跳过')
    assertNoDestructive(ctx, '搜索预算截断')
    ctx.note('--search-limit 1 只写 1 首且游标只记这 1 首；调大到 2 后补齐剩余 1 首；第三轮零写入')
  },
}
const watchIncrementalBaseline: Scenario = {
  name: 'watch-incremental-baseline',
  title: '默认先建基线，严格只读预览，之后只处理新增；换目标账号重新建基线，显式回填仍可补历史',
  async run(ctx) {
    const { emu } = ctx
    seedAccounts(emu)
    ctx.session('soda', '1001')
    ctx.session('netease', '2001')
    setFavs(emu, 'soda', ['A'])
    setFavs(emu, 'netease', [])
    setCatalog(emu, 'soda', ['A', 'B'])
    setCatalog(emu, 'netease', ['A', 'B'])
    const run = (extra: string[] = []) => ctx.cli(['watch', '--once', '--json', '--platforms', 'soda,netease', ...extra])
    const state = (file: string) => join(ctx.dir, `${file}.json`)
    const snapshotSessions = () => JSON.stringify([readSessionFile(ctx.dir, 'soda'), readSessionFile(ctx.dir, 'netease')])
    const before = snapshotSessions()
    const preview = await run(['--dry-run'])
    ctx.eq(preview.code, 0, preview.stderr)
    const planned = directionOf(preview.json?.rounds?.[0], 'soda', 'netease')
    ctx.eq(planned?.status, 'planned', '预览报告将建基线')
    ctx.eq(planned?.baselineInitialized, false, '预览并未建立基线')
    ctx.check(String(planned?.message).includes('将建立基线（历史 1 首），零写入'), '只读预览必须明确提示')
    ctx.eq(snapshotSessions(), before, '预览不改会话')
    ctx.check(!existsSync(state('library')) && !existsSync(state('watch-cursors')), '预览不落库、不写游标')
    ctx.eq(ctx.now().writeAttempts, 0, '预览零写入')
    ctx.check(!hasPath(ctx.now().paths, '/cloudsearch'), '预览基线零搜索')

    ctx.resetStats()
    const baseline = await run()
    ctx.eq(baseline.code, 0, baseline.stderr)
    for (const item of (baseline.json?.rounds?.[0]?.directions ?? []) as Json[]) {
      ctx.eq(item.baselineInitialized, true, '空源方向也要建基线')
      ctx.eq(item.newTrackIds?.length, 0, '首轮没有新增 ID')
      ctx.eq(item.writtenTargetIds?.length, 0, '首轮没有写入 ID')
    }
    const cursors = JSON.parse(readFileSync(state('watch-cursors'), 'utf8')) as Json
    ctx.eq(cursors.baselines?.['soda:1001->netease:2001']?.[0], idFor('soda', 'A'), '基线必须落盘历史 ID')
    ctx.eq(cursors.baselines?.['netease:2001->soda:1001']?.length, 0, '空基线键必须落盘')
    ctx.eq(baseline.json?.rounds?.[0]?.library?.tracks, 1, '历史喜欢仍进入统一喜欢库')
    ctx.eq(ctx.now().writeAttempts, 0, '首轮零写入')
    ctx.check(!hasPath(ctx.now().paths, '/cloudsearch'), '首轮零搜索')
    ctx.check(!existsSync(join(ctx.dir, 'ledgers')), '首轮不启动同步引擎')

    setFavs(emu, 'soda', ['A', 'B'])
    ctx.resetStats()
    const next = await run()
    ctx.eq(next.code, 0, next.stderr)
    const synced = directionOf(next.json?.rounds?.[0], 'soda', 'netease')
    ctx.eq(JSON.stringify(synced?.newTrackIds), JSON.stringify([idFor('soda', 'B')]), '只有 B 是新增')
    ctx.eq(JSON.stringify(synced?.writtenTargetIds), JSON.stringify([idFor('netease', 'B')]), '只确认写入目标 B')
    ctx.eq(ctx.now().paths.filter((path) => hasPath([path], '/cloudsearch')).length, 1, '只搜索新增 B，不搜索历史 A')
    ctx.eq(ctx.now().writeAttempts, 1, '只发出一次写入')
    ctx.eq(emu.state.netease.favorites.map((track) => track.id).join(','), idFor('netease', 'B'), '目标不包含历史 A')

    seedAccounts(emu, { netease: '9299' })
    ctx.session('netease', '9299')
    setFavs(emu, 'netease', [])
    ctx.resetStats()
    const switched = await run()
    ctx.eq(switched.code, 0, switched.stderr)
    ctx.check(String(directionOf(switched.json?.rounds?.[0], 'soda', 'netease')?.message).includes('已建立基线（历史 2 首）'), '新目标账号独立建基线')
    ctx.eq(ctx.now().writeAttempts, 0, '换号首轮零写入')
    ctx.check(!hasPath(ctx.now().paths, '/cloudsearch'), '换号首轮零搜索')
    const backfill = await run(['--backfill'])
    ctx.eq(backfill.code, 0, backfill.stderr)
    ctx.eq(directionOf(backfill.json?.rounds?.[0], 'soda', 'netease')?.writtenTargetIds?.length, 2, '已有基线也不能阻止显式回填历史')
    assertNoDestructive(ctx, '默认增量与回填')
  },
}

const watchIncrementalOutage: Scenario = {
  name: 'watch-incremental-outage',
  title: '默认模式首次 503 不建基线；已有基线后遇搜索 503，恢复只重试新增曲目',
  async run(ctx) {
    const { emu } = ctx
    seedAccounts(emu)
    ctx.sessions()
    setFavs(emu, 'soda', ['A'])
    setFavs(emu, 'netease', [])
    setFavs(emu, 'qq', [])
    setCatalog(emu, 'netease', ['A', 'B', 'C'])
    const run = (extra: string[] = []) => ctx.cli(['watch', '--once', '--json', ...extra])
    emu.faults.unavailablePaths = ['/likelist']
    const first = await run()
    ctx.eq(first.code, 0, first.stderr)
    const round = first.json?.rounds?.[0]
    ctx.eq(directionOf(round, 'soda', 'netease')?.baselineInitialized, false, '目标读失败不建基线')
    ctx.eq(directionOf(round, 'soda', 'qq')?.baselineInitialized, true, '健康方向照常建基线')
    ctx.eq(ctx.now().writeAttempts, 0, '首轮零写入')

    emu.faults.unavailablePaths = []
    const platforms = ['--platforms', 'soda,netease']
    const recovered = await run(platforms)
    ctx.eq(recovered.code, 0, recovered.stderr)
    ctx.eq(directionOf(recovered.json?.rounds?.[0], 'soda', 'netease')?.baselineInitialized, true, '目标恢复后只建基线')
    ctx.eq(ctx.now().writeAttempts, 0, '恢复建基线仍零写入')

    setFavs(emu, 'soda', ['A', 'B'])
    emu.faults.unavailablePaths = ['/cloudsearch']
    ctx.resetStats()
    const failed = await run(platforms)
    ctx.eq(failed.code, 0, failed.stderr)
    const failedDirection = directionOf(failed.json?.rounds?.[0], 'soda', 'netease')
    ctx.eq(failedDirection?.status, 'failed', '搜索 503 只中止该方向')
    ctx.eq(JSON.stringify(failedDirection?.newTrackIds), JSON.stringify([idFor('soda', 'B')]), '只尝试新增 B')
    ctx.eq(ctx.now().writeAttempts, 0, '搜索 503 不发写入请求')

    emu.faults.unavailablePaths = []
    ctx.resetStats()
    const retried = await run(platforms)
    ctx.eq(retried.code, 0, retried.stderr)
    ctx.eq(directionOf(retried.json?.rounds?.[0], 'soda', 'netease')?.writtenTargetIds?.join(','), idFor('netease', 'B'), '恢复准确补写新增 B')
    ctx.eq(ctx.now().paths.filter((path) => hasPath([path], '/cloudsearch')).length, 1, '恢复只搜索新增，不触碰 A')
    ctx.eq(ctx.now().writeAttempts, 1, '恢复只发一次写入')

    // 写接口返回 503 不等于明确未落库：下一轮只能回读，不能盲重发。
    setFavs(emu, 'soda', ['A', 'B', 'C'])
    emu.faults.unavailablePaths = ['/like']
    const unknown = await run(platforms)
    ctx.eq(unknown.code, 0, unknown.stderr)
    ctx.eq(directionOf(unknown.json?.rounds?.[0], 'soda', 'netease')?.status, 'failed', '写后 503 中止方向')
    emu.faults.unavailablePaths = []
    ctx.resetStats()
    const readback = await run(platforms)
    ctx.eq(readback.code, 0, readback.stderr)
    ctx.eq(directionOf(readback.json?.rounds?.[0], 'soda', 'netease')?.newTrackIds?.join(','), idFor('soda', 'C'), '待确认 C 留给后续回读')
    ctx.eq(ctx.now().writeAttempts, 0, '写后 503 恢复也不能重发')
    const cursors = JSON.parse(readFileSync(join(ctx.dir, 'watch-cursors.json'), 'utf8')) as Json
    ctx.check(!cursors.baselines?.['soda:1001->netease:2001']?.includes(idFor('soda', 'C')), '回读查无不能推进写后待确认 ID')
  },
}

const watchIncrementalBudget: Scenario = {
  name: 'watch-incremental-budget',
  title: '默认模式搜索预算 1，截断的新增曲目下轮继续处理，历史永不回填',
  async run(ctx) {
    const { emu } = ctx
    seedAccounts(emu)
    ctx.session('soda', '1001')
    ctx.session('netease', '2001')
    setFavs(emu, 'soda', ['A'])
    setFavs(emu, 'netease', [])
    setCatalog(emu, 'netease', ['A', 'B', 'C'])
    const run = () => ctx.cli(['watch', '--once', '--search-limit', '1', '--json'])
    const baseline = await run()
    ctx.eq(baseline.code, 0, baseline.stderr)
    setFavs(emu, 'soda', ['A', 'B', 'C'])
    ctx.resetStats()
    const first = await run()
    ctx.eq(first.code, 0, first.stderr)
    const partial = directionOf(first.json?.rounds?.[0], 'soda', 'netease')
    ctx.eq(partial?.newTrackIds?.length, 2, '本轮有两首新增')
    ctx.check(!partial?.newTrackIds?.includes(idFor('soda', 'A')), '历史 A 不得进入候选')
    ctx.eq(partial?.writtenTargetIds?.length, 1, '预算只允许写一首')
    ctx.eq(ctx.now().writeAttempts, 1, '本轮只发一次写入')
    const cursor = JSON.parse(readFileSync(join(ctx.dir, 'watch-cursors.json'), 'utf8')) as Json
    ctx.eq(cursor.baselines?.['soda:1001->netease:2001']?.length, 2, '游标只增加一首已决的新增曲目')

    ctx.resetStats()
    const next = await run()
    ctx.eq(next.code, 0, next.stderr)
    const remaining = directionOf(next.json?.rounds?.[0], 'soda', 'netease')
    ctx.eq(remaining?.newTrackIds?.length, 1, '下轮只处理被截断的一首')
    ctx.eq(remaining?.writtenTargetIds?.length, 1, '下轮补写一首')
    ctx.eq(ctx.now().paths.filter((path) => hasPath([path], '/cloudsearch')).length, 1, '下轮只搜索截断的新增曲')
    ctx.eq(emu.state.netease.favorites.map((track) => track.id).sort().join(','), [idFor('netease', 'B'), idFor('netease', 'C')].sort().join(','), '目标仅包含两首新增，不包含历史 A')
  },
}

const watchNoReverseEcho: Scenario = {
  name: 'watch-no-reverse-echo',
  title: '双平台：同步副本不能复活用户取消的原红心；副本识别按账号隔离',
  async run(ctx) {
    const { emu } = ctx
    seedAccounts(emu)
    ctx.session('qq', '3001')
    ctx.session('netease', '2001')
    for (const platform of ['qq', 'netease'] as const) setCatalog(emu, platform, ['B'])
    const run = () => ctx.cli(['watch', '--platforms', 'qq,netease', '--once', '--json'])
    const baseline = await run()
    ctx.eq(baseline.code, 0, baseline.stderr)
    setFavs(emu, 'qq', ['B'])
    const copied = await run()
    ctx.eq(copied.code, 0, copied.stderr)
    ctx.eq(directionOf(copied.json?.rounds?.[0], 'qq', 'netease')?.writtenTargetIds?.join(','), idFor('netease', 'B'), 'QQ 原红心同步到网易云')

    setFavs(emu, 'qq', [])
    ctx.resetStats()
    const removed = await run()
    ctx.eq(removed.code, 0, removed.stderr)
    ctx.eq(directionOf(removed.json?.rounds?.[0], 'netease', 'qq')?.newTrackIds?.length, 0, '网易云副本不是反向新增')
    ctx.eq(ctx.now().writeAttempts, 0, '用户取消的 QQ 红心不得复活')
    ctx.eq(emu.state.qq.favorites.length, 0, 'QQ 仍为空')

    seedAccounts(emu, { netease: '9299' })
    ctx.session('netease', '9299')
    setFavs(emu, 'netease', [])
    const switched = await run()
    ctx.eq(switched.code, 0, switched.stderr)
    setFavs(emu, 'netease', ['B'])
    const genuine = await run()
    ctx.eq(genuine.code, 0, genuine.stderr)
    ctx.eq(directionOf(genuine.json?.rounds?.[0], 'netease', 'qq')?.writtenTargetIds?.join(','), idFor('qq', 'B'), '旧账号副本不能拦截新账号的同 ID 真红心')
  },
}

const watchNoCrossSourceEcho: Scenario = {
  name: 'watch-no-cross-source-echo',
  title: '三平台：同步副本不能跨源复活红心，503 后由原方向独立补齐',
  async run(ctx) {
    const { emu } = ctx
    seedAccounts(emu)
    ctx.sessions()
    for (const platform of PLATFORM_LIST) setCatalog(emu, platform, ['B', 'C'])
    const run = () => ctx.cli(['watch', '--once', '--json'])
    const baseline = await run()
    ctx.eq(baseline.code, 0, baseline.stderr)
    setFavs(emu, 'qq', ['B'])
    const copied = await run()
    ctx.eq(copied.code, 0, copied.stderr)
    ctx.eq(ctx.now().writes, 2, 'QQ 新红心必须同步到两个目标')
    setFavs(emu, 'netease', [])
    ctx.resetStats()
    const removed = await run()
    ctx.eq(removed.code, 0, removed.stderr)
    ctx.eq(directionOf(removed.json?.rounds?.[0], 'soda', 'netease')?.newTrackIds?.length, 0, '汽水副本不是跨源新增')
    ctx.eq(ctx.now().writeAttempts, 0, '网易云红心不得被汽水副本复活')
    ctx.eq(emu.state.netease.favorites.length, 0, '网易云仍为空')

    setFavs(emu, 'qq', ['B', 'C'])
    emu.faults.unavailablePaths = ['/cloudsearch']
    ctx.resetStats()
    const failed = await run()
    ctx.eq(failed.code, 0, failed.stderr)
    ctx.eq(directionOf(failed.json?.rounds?.[0], 'qq', 'netease')?.status, 'failed', 'QQ → 网易云 搜索 503')
    ctx.eq(directionOf(failed.json?.rounds?.[0], 'qq', 'soda')?.writtenTargetIds?.join(','), idFor('soda', 'C'), 'QQ → 汽水 不受影响')

    emu.faults.unavailablePaths = []
    ctx.resetStats()
    const recovered = await run()
    ctx.eq(recovered.code, 0, recovered.stderr)
    ctx.eq(directionOf(recovered.json?.rounds?.[0], 'soda', 'netease')?.newTrackIds?.length, 0, '故障恢复后也不从副本转发')
    const original = directionOf(recovered.json?.rounds?.[0], 'qq', 'netease')
    ctx.eq(original?.newTrackIds?.join(','), idFor('qq', 'C'), '原方向游标保留因 503 未处理的 C')
    ctx.eq(original?.writtenTargetIds?.join(','), idFor('netease', 'C'), '仅原方向补齐 C')
    ctx.eq(ctx.now().writeAttempts, 1, '恢复后只发出一次写入，已取消的 B 不复活')
    setFavs(emu, 'netease', [])
    ctx.resetStats()
    const removedAfterRecovery = await run()
    ctx.eq(removedAfterRecovery.code, 0, removedAfterRecovery.stderr)
    ctx.eq(ctx.now().writeAttempts, 0, '分两轮同步的副本也不能复活红心')
    assertNoDestructive(ctx, '跨方向副本隔离')
  },
}

function watchLostResponseNoEcho(crossSource: boolean): Scenario {
  const pendingTarget = crossSource ? 'soda' : 'netease'
  const removedFrom = crossSource ? 'netease' : 'qq'
  return {
    name: crossSource ? 'watch-lost-response-no-cross-source-echo' : 'watch-lost-response-no-reverse-echo',
    title: crossSource ? '三平台：写入生效但丢响应，未知副本不得跨源复活红心' : '双平台：写入生效但丢响应，未知副本不得反向复活红心，原方向仍能回读结账',
    async run(ctx) {
      const { emu } = ctx
      seedAccounts(emu)
      ctx.sessions()
      for (const platform of PLATFORM_LIST) setCatalog(emu, platform, ['B'])
      const run = () => ctx.cli(['watch', '--platforms', crossSource ? 'soda,netease,qq' : 'netease,qq', '--once', '--json'])
      const pendingEntry = () => ctx.entries().find(({ entry }) => entry.targetRef?.id === idFor(pendingTarget, 'B'))?.entry
      const baseline = await run()
      ctx.eq(baseline.code, 0, baseline.stderr)
      ctx.eq(ctx.now().writeAttempts, 0, '首轮只建基线')

      emu.faults.dropResponseAfterApply = 1
      setFavs(emu, 'qq', ['B'])
      const copied = await run()
      ctx.eq(copied.code, 0, copied.stderr)
      ctx.eq(directionOf(copied.json?.rounds?.[0], 'qq', pendingTarget)?.status, 'failed', '原方向写入后丢响应')
      ctx.eq(ctx.now().writes, crossSource ? 2 : 1, '丢响应的写入实际已生效')
      ctx.eq(pendingEntry()?.state, 'pending', '回读前保持 pending')
      ctx.eq(pendingEntry()?.lastOutcome, 'unknown', '回读前保持 unknown')

      setFavs(emu, removedFrom, [])
      ctx.resetStats()
      const removed = await run()
      ctx.eq(removed.code, 0, removed.stderr)
      ctx.eq(directionOf(removed.json?.rounds?.[0], pendingTarget, removedFrom)?.newTrackIds?.length, 0, '未知副本不是其他方向的新红心')
      ctx.eq(ctx.now().writeAttempts, 0, '用户取消的红心不得复活，也不得重发未知写入')
      ctx.eq(emu.state[removedFrom].favorites.length, 0, '已取消红心的目标仍为空')

      if (!crossSource) {
        ctx.eq(pendingEntry()?.state, 'pending', '源红心已取消，本轮原方向无新增可处理')
        setFavs(emu, 'qq', ['B'])
        ctx.resetStats()
        const readback = await run()
        ctx.eq(readback.code, 0, readback.stderr)
        ctx.eq(ctx.now().writeAttempts, 0, '原方向只回读，不重发')
      }
      ctx.eq(pendingEntry()?.state, 'confirmed', '原方向仍能回读，将 pending 结为 confirmed')
      assertNoDestructive(ctx, '丢响应副本隔离')
    },
  }
}

const SCENARIOS: Scenario[] = [
  watchLostResponseNoEcho(false),
  watchLostResponseNoEcho(true),
  watchNoReverseEcho,
  watchNoCrossSourceEcho,
  watchIncrementalBaseline,
  watchIncrementalOutage,
  watchIncrementalBudget,
  sixDirections,
  sodaInterception,
  lostResponseRecovery,
  unknownOutcomeNoResend,
  definiteRejectionResend,
  zeroWriteOnDefect,
  accountIsolation,
  suppression,
  claimsAndUncertain,
  localWeb,
  cliSafety,
  pendingAliasGate,
  suppressedAliasGate,
  lostRemoveNoResend,
  concurrentSyncMutex,
  envelopeCompleteness,
  sodaProbeFatal,
  accountSwitchMidWrite,
  writeSentUnknownOutcome,
  liveLockNotStale,
  attemptsZeroContract,
  neteaseUnikeyHyphen,
  sodaRateLimitCooldown,
  sodaDeviceIdentity,
  sodaQrProtocol,
  llmMatcher,
  llmConsoleConfig,
  checkingLifecycle,
  onlyFlag,
  searchThrottle,
  staleSuppressionPlan,
  onlyFlagEmpty,
  checkingAbaAtomic,
  watchAutoSync,
  libraryLedger,
  neteaseKeepalive,
  platformAuthIsolation,
  watchOutageRecovery,
  watchDryRunNoPollution,
  watchSearchAuthIsolation,
  watchWriteAuthIsolation,
  keepaliveAccountMismatch,
  webSyncUpdatesLibrary,
  keepaliveConcurrentLoginCas,
  watchDryRunReadOnly,
  watchTargetAccountSwitch,
  watchRejectedNoPendingBlock,
  libraryConcurrentMerge,
  authPlatformAttribution,
  crossSourceUnknownNoResend,
  crossSourceResendBlocked,
  crossSourceConcurrentWrite,
  crossSourceSnapshotGap,
  watchCursorConcurrentMerge,
  neteaseFreshReadCacheBust,
  neteaseLikelistStaleCrosscheck,
  neteasePlaylistFailClosed,
  neteasePlaylistPaging,
  neteaseFreshTimestampUnique,
  watchAccountSwitchNoCursorDrift,
  watchSearchLimitCursor,
]

// ───────────────────────── 执行 ─────────────────────────
async function main(): Promise<void> {
  const emu = new Emulator()
  const base = await emu.start()
  const results: Array<{ name: string; title: string; ok: boolean; checks: number; failures: string[]; notes: string[]; ms: number }> = []

  // 可选：MUSICPILOT_SELFTEST_ONLY=name1,name2 只跑指定场景（调试用；未设置时跑全部）。
  const only = (process.env.MUSICPILOT_SELFTEST_ONLY ?? '')
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name.length > 0)
  const selected = only.length > 0 ? SCENARIOS.filter((scenario) => only.includes(scenario.name)) : SCENARIOS
  if (only.length > 0 && selected.length === 0) throw new Error(`MUSICPILOT_SELFTEST_ONLY 未匹配到任何场景：${only.join(', ')}`)

  for (const scenario of selected) {
    const dir = mkdtempSync(join(tmpdir(), 'musicpilot-selftest-'))
    emu.reset()
    const failures: string[] = []
    const notes: string[] = []
    let checks = 0
    let carried = { writes: 0, writeAttempts: 0, unlikes: 0, deletes: 0, writeIds: [] as string[], paths: [] as string[] }

    const ctx: Ctx = {
      dir,
      emu,
      base,
      cli: (args, env) => runCli(dir, base, args, env),
      check: (cond, message) => {
        checks += 1
        if (!cond) failures.push(message)
      },
      eq: (actual, expected, message) => {
        checks += 1
        if (actual !== expected) failures.push(`${message}（实际 ${JSON.stringify(actual)}，期望 ${JSON.stringify(expected)}）`)
      },
      note: (message) => notes.push(message),
      resetStats: () => {
        carried = {
          writes: carried.writes + emu.stats.writes,
          writeAttempts: carried.writeAttempts + emu.stats.writeAttempts,
          unlikes: carried.unlikes + emu.stats.unlikes,
          deletes: carried.deletes + emu.stats.deletes,
          writeIds: [...carried.writeIds, ...emu.stats.writeIds],
          paths: [...carried.paths, ...emu.stats.paths],
        }
        emu.resetStats()
      },
      now: () => emu.stats,
      fresh: () => {
        carried = {
          writes: carried.writes + emu.stats.writes,
          writeAttempts: carried.writeAttempts + emu.stats.writeAttempts,
          unlikes: carried.unlikes + emu.stats.unlikes,
          deletes: carried.deletes + emu.stats.deletes,
          writeIds: [...carried.writeIds, ...emu.stats.writeIds],
          paths: [...carried.paths, ...emu.stats.paths],
        }
        emu.reset()
        rmSync(join(dir, 'ledgers'), { recursive: true, force: true })
        rmSync(join(dir, 'selections'), { recursive: true, force: true })
      },
      stats: () => ({
        writes: carried.writes + emu.stats.writes,
        writeAttempts: carried.writeAttempts + emu.stats.writeAttempts,
        writeIds: [...carried.writeIds, ...emu.stats.writeIds],
        unlikes: carried.unlikes + emu.stats.unlikes,
        deletes: carried.deletes + emu.stats.deletes,
        paths: [...carried.paths, ...emu.stats.paths],
      }),
      ledgers: () => readLedgers(dir),
      entries: () => allEntries(dir),
      entry: (sourceId) => allEntries(dir).find((item) => item.sourceId === sourceId)?.entry,
      selection: () => readSelection(dir),
      sessions: (ids) => writeSessions(dir, ids),
      session: (platform, accountId) => writeSession(dir, platform, accountId),
    }

    const started = Date.now()
    try {
      await scenario.run(ctx)
    } catch (error) {
      failures.push(`场景抛出异常：${error instanceof Error ? (error.stack ?? error.message) : String(error)}`)
    }
    const merged = ctx.stats()
    if (merged.deletes > 0) failures.push(`场景期间出现 ${merged.deletes} 次 DELETE 请求`)
    if (merged.unlikes > 0) failures.push(`场景期间出现 ${merged.unlikes} 次取消收藏请求`)
    const ms = Date.now() - started
    results.push({ name: scenario.name, title: scenario.title, ok: failures.length === 0, checks, failures, notes, ms })
    rmSync(dir, { recursive: true, force: true })
  }

  await emu.close()

  // ── 状态目录隔离闸门：整轮自测（含所有进程内场景）都不得读写真实状态目录 ──
  const leaked: string[] = []
  if (sodaDeviceSnapshot(EXTERNAL_STATE) !== STATE_BASELINE.external) {
    leaked.push(`外部 MUSICPILOT_STATE（${EXTERNAL_STATE ?? '未设置'}）下的 soda-device.json 被改写`)
  }
  if (sodaDeviceSnapshot(REPO_STATE) !== STATE_BASELINE.repo) {
    leaked.push(`仓库默认 state（${REPO_STATE}）下的 soda-device.json 被改写`)
  }
  const isolationOk = leaked.length === 0

  const passed = results.filter((item) => item.ok).length
  process.stdout.write('\n==== Music Pilot 0.2.3-cn.4 离线回环自测 ====\n')
  for (const item of results) {
    process.stdout.write(`${item.ok ? 'PASS' : 'FAIL'}  ${item.title}（${item.checks} 项断言，${item.ms} ms）\n`)
    for (const note of item.notes) process.stdout.write(`      · ${note}\n`)
    for (const failure of item.failures) process.stdout.write(`      ✗ ${failure}\n`)
  }
  process.stdout.write(`\n结果：${passed}/${results.length} 个场景通过，共 ${results.reduce((sum, item) => sum + item.checks, 0)} 项断言\n`)
  process.stdout.write('\n==== 状态目录隔离闸门 ====\n')
  process.stdout.write(`${isolationOk ? 'PASS' : 'FAIL'}  外部 MUSICPILOT_STATE 与仓库默认 state 下的 soda-device.json 整轮未被改写\n`)
  for (const item of leaked) process.stdout.write(`      ✗ ${item}\n`)

  const reportFile = process.env.MUSICPILOT_SELFTEST_REPORT
  if (reportFile) {
    writeFileSync(
      reportFile,
      JSON.stringify({ version: '0.2.3-cn.4', base: 'loopback', passed, total: results.length, isolation: { ok: isolationOk, failures: leaked }, results }, null, 2),
    )
    process.stdout.write(`自测报告：${reportFile}\n`)
  }
  process.exit(passed === results.length && isolationOk ? 0 : 1)
}

await main()

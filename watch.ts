// 后台常驻多平台自动监听同步（watch 模式）。
// 每一轮：
//   1) 三平台登录态保活（keepalive.ts）：失效的平台只暂停并告警，绝不阻塞其余平台；
//   2) 逐个已登录平台读「我喜欢」快照，把新增喜欢记进统一本地喜欢库（library.ts）；
//   3) 只对「源平台本轮有新增喜欢」且「目标平台已登录且支持写入」的方向，
//      复用 engine.ts 的全套能力做增量同步（作用域锁、LLM 选曲、搜索节流、幂等账本、
//      checking→suppressed 防误删）。汽水缺签名服务时只作只读源，不作写入目标。
// 任何写入仍然只会「新增收藏」，绝不删除（I1–I5 不变量全部由 engine.ts 保证）。
import { AuthFailure } from './httpc.ts'
import { DIRECTIONS, PLATFORMS, check, platformLabel, type Platform } from './core.ts'
import { loadSession, patchSession, type StoredSession } from './login.ts'
import { adapterFor } from './adapters.ts'
import { sodaRequireSigner } from './platforms.ts'
import { buildPlan, planSummary, reportSummary, sync, type PlanOptions } from './engine.ts'
import { keepaliveAll, keepaliveLine, type KeepaliveResult } from './keepalive.ts'
import {
  librarySummary,
  openLibrary,
  recordPlan,
  recordReport,
  recordSnapshot,
  saveLibrary,
  type LibrarySummary,
} from './library.ts'

export const DEFAULT_WATCH_INTERVAL_MS = 300_000

export type WatchRoundOptions = {
  platforms?: readonly Platform[]
  /** 只读一轮：只做预览与入库，不向任何平台写入。 */
  dryRun?: boolean
  searchLimit?: number
  keepaliveIntervalMs?: number
  now?: () => number
  log?: (line: string) => void
}

export type WatchOptions = WatchRoundOptions & {
  /** 跑一轮就退出（便于自测与 cron/systemd 托管）。 */
  once?: boolean
  intervalMs?: number
  signal?: AbortSignal
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
}

export type PlatformOutcome = {
  platform: Platform
  label: string
  logged: boolean
  /** 本轮是否可以作为写入目标（汽水缺签名服务时为 false，但仍可作只读源）。 */
  writable: boolean
  paused: boolean
  favorites: number
  newLikes: number
  message: string
}

export type DirectionOutcome = {
  from: Platform
  to: Platform
  status: 'synced' | 'planned' | 'skipped' | 'failed' | 'auth-expired'
  written: number
  message: string
}

export type WatchRound = {
  startedAt: number
  finishedAt: number
  keepalive: KeepaliveResult[]
  platforms: PlatformOutcome[]
  directions: DirectionOutcome[]
  library: LibrarySummary
  alerts: string[]
}

/** 目标平台是否支持写入：汽水在需要签名服务且未配置时只能作只读源。 */
export function writableTarget(platform: Platform): boolean {
  if (platform !== 'soda') return true
  if (!sodaRequireSigner()) return true
  return (process.env.QISHUI_SIGNER_URL ?? '').trim().length > 0
}

function sessionMaterial(session: StoredSession): { cookie: string; bridgeCookie?: string } {
  return { cookie: session.cookie, ...(session.bridgeCookie ? { bridgeCookie: session.bridgeCookie } : {}) }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 从报错里认出是哪个平台鉴权失效；认不出时返回空数组（由调用方保守处理）。 */
function suspectPlatforms(message: string, candidates: readonly Platform[]): Platform[] {
  return candidates.filter((platform) => message.includes(platformLabel(platform)))
}

export async function runWatchRound(options: WatchRoundOptions = {}): Promise<WatchRound> {
  const clock = options.now ?? (() => Date.now())
  const log = options.log ?? (() => {})
  const selected: readonly Platform[] = options.platforms ? [...options.platforms] : PLATFORMS
  for (const platform of selected) check(PLATFORMS.includes(platform), `未知平台：${String(platform)}`)
  const startedAt = clock()
  const alerts: string[] = []
  const library = openLibrary()

  // 1) 保活：逐平台串行且互不影响。
  const keepalive = await keepaliveAll(selected, {
    now: startedAt,
    ...(options.keepaliveIntervalMs !== undefined ? { intervalMs: options.keepaliveIntervalMs } : {}),
  })
  for (const item of keepalive) {
    log(`保活 · ${keepaliveLine(item)}`)
    if (!item.logged) continue
    if (item.expired) alerts.push(`${item.label} 会话已过期，需重新扫码：node cli.ts login ${item.platform}`)
    else if (!item.ok) alerts.push(`${item.label} 保活失败（临时异常）：${item.message}`)
  }

  const sessions = new Map<Platform, StoredSession>()
  const paused = new Map<Platform, string>()
  const platforms: PlatformOutcome[] = []
  const newLikes = new Map<Platform, number>()

  for (const platform of selected) {
    const session = loadSession(platform)
    const writable = writableTarget(platform)
    if (!session) {
      platforms.push({
        platform,
        label: platformLabel(platform),
        logged: false,
        writable,
        paused: false,
        favorites: 0,
        newLikes: 0,
        message: '未登录，不参与本轮监听',
      })
      continue
    }
    sessions.set(platform, session)
    if (session.expired === true) {
      paused.set(platform, `已过期需重登：${session.expiredReason ?? '上游判定会话失效'}`)
    }
  }

  // 2) 读各平台「我喜欢」快照并入库；单个平台失败只暂停它自己。
  for (const platform of selected) {
    const session = sessions.get(platform)
    if (!session) continue
    const label = platformLabel(platform)
    const writable = writableTarget(platform)
    const already = paused.get(platform)
    if (already) {
      platforms.push({ platform, label, logged: true, writable, paused: true, favorites: 0, newLikes: 0, message: already })
      continue
    }
    try {
      const snapshot = await adapterFor(platform, sessionMaterial(session)).favorites()
      if (session.accountId && snapshot.account.id !== session.accountId) {
        const reason = `账号已变化（本地会话 ${session.accountId} → 当前 ${snapshot.account.id}），需重新扫码登录`
        patchSession(platform, { expired: true, expiredAt: clock(), expiredReason: reason })
        paused.set(platform, reason)
        alerts.push(`${label} ${reason}`)
        platforms.push({ platform, label, logged: true, writable, paused: true, favorites: 0, newLikes: 0, message: reason })
        continue
      }
      const fresh = recordSnapshot(library, platform, snapshot.tracks, clock())
      newLikes.set(platform, fresh)
      const message = fresh > 0 ? `发现 ${fresh} 首新增喜欢` : '无新增喜欢'
      log(`监听 · ${label}：${snapshot.tracks.length} 首，${message}`)
      platforms.push({
        platform,
        label,
        logged: true,
        writable,
        paused: false,
        favorites: snapshot.tracks.length,
        newLikes: fresh,
        message,
      })
    } catch (error) {
      const message = messageOf(error)
      if (error instanceof AuthFailure) {
        patchSession(platform, { expired: true, expiredAt: clock(), expiredReason: message })
        const reason = `已过期需重登：${message}`
        paused.set(platform, reason)
        alerts.push(`${label} ${reason}`)
        platforms.push({ platform, label, logged: true, writable, paused: true, favorites: 0, newLikes: 0, message: reason })
      } else {
        const reason = `本轮读取失败（临时异常，其余平台继续）：${message}`
        paused.set(platform, reason)
        alerts.push(`${label} ${reason}`)
        platforms.push({ platform, label, logged: true, writable, paused: true, favorites: 0, newLikes: 0, message: reason })
      }
    }
  }
  // 快照已入库：先原子落盘一次，保证即使后面某一方向炸掉，本地库也已经是本轮事实。
  saveLibrary(library, clock())

  // 3) 只对「源平台有新增喜欢」的方向做增量同步。
  const directions: DirectionOutcome[] = []
  const planOptions: PlanOptions = { ...(options.searchLimit !== undefined ? { searchLimit: options.searchLimit } : {}) }
  for (const [from, to] of DIRECTIONS) {
    if (!selected.includes(from) || !selected.includes(to)) continue
    const fromLabel = platformLabel(from)
    const toLabel = platformLabel(to)
    if (!sessions.has(from) || !sessions.has(to)) {
      directions.push({ from, to, status: 'skipped', written: 0, message: '任一平台未登录，跳过' })
      continue
    }
    const pauseReason = paused.get(from) ?? paused.get(to)
    if (pauseReason) {
      directions.push({ from, to, status: 'skipped', written: 0, message: `平台已暂停：${pauseReason}` })
      continue
    }
    if (!writableTarget(to)) {
      directions.push({ from, to, status: 'skipped', written: 0, message: `${toLabel} 缺少签名服务，本轮只作只读源` })
      continue
    }
    if ((newLikes.get(from) ?? 0) === 0) {
      directions.push({ from, to, status: 'skipped', written: 0, message: `${fromLabel} 本轮无新增喜欢` })
      continue
    }
    try {
      if (options.dryRun === true) {
        const plan = await buildPlan(from, to, planOptions)
        recordPlan(library, plan, clock())
        const summary = planSummary(plan)
        log(`预览 · ${fromLabel} → ${toLabel}：${summary}`)
        directions.push({ from, to, status: 'planned', written: 0, message: summary })
      } else {
        const report = await sync(from, to, planOptions)
        recordReport(library, report, clock())
        saveLibrary(library, clock())
        const summary = reportSummary(report)
        log(`同步 · ${fromLabel} → ${toLabel}：${summary}`)
        directions.push({
          from,
          to,
          status: report.aborted ? 'failed' : 'synced',
          written: report.written.length,
          message: summary,
        })
        if (report.aborted) alerts.push(`${fromLabel} → ${toLabel} 本轮中止：${report.abortReason}`)
      }
    } catch (error) {
      const message = messageOf(error)
      if (error instanceof AuthFailure) {
        const suspects = suspectPlatforms(message, [from, to])
        if (suspects.length > 0) {
          for (const platform of suspects) {
            patchSession(platform, { expired: true, expiredAt: clock(), expiredReason: message })
            paused.set(platform, `已过期需重登：${message}`)
            alerts.push(`${platformLabel(platform)} 已过期需重登：${message}`)
          }
        } else {
          // 认不出是哪家失效：保守起见本轮暂停这条方向涉及的两个平台，但绝不误标「已过期」。
          for (const platform of [from, to]) {
            paused.set(platform, `本轮暂停（方向 ${fromLabel} → ${toLabel} 鉴权失效但无法定位平台）：${message}`)
          }
          alerts.push(`${fromLabel} → ${toLabel} 鉴权失效但无法定位平台，本轮暂停该方向：${message}`)
        }
        directions.push({ from, to, status: 'auth-expired', written: 0, message })
      } else {
        alerts.push(`${fromLabel} → ${toLabel} 本轮失败（其余方向继续）：${message}`)
        directions.push({ from, to, status: 'failed', written: 0, message })
      }
    }
  }

  saveLibrary(library, clock())
  return {
    startedAt,
    finishedAt: clock(),
    keepalive,
    platforms,
    directions,
    library: librarySummary(library),
    alerts,
  }
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal?.aborted === true) {
      resolve()
      return
    }
    let onAbort: () => void = () => {}
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** 常驻监听：默认每 5 分钟一轮；--once 只跑一轮；收到 SIGINT/SIGTERM（AbortSignal）时优雅退出。 */
export async function watch(options: WatchOptions = {}): Promise<WatchRound[]> {
  const rounds: WatchRound[] = []
  const intervalMs = options.intervalMs ?? DEFAULT_WATCH_INTERVAL_MS
  const log = options.log ?? (() => {})
  const sleep = options.sleep ?? defaultSleep
  const aborted = (): boolean => options.signal?.aborted === true
  for (;;) {
    const round = await runWatchRound(options)
    rounds.push(round)
    for (const alert of round.alerts) log(`告警 · ${alert}`)
    if (options.once === true) break
    if (aborted()) break
    log(`下一轮巡检在 ${Math.round(intervalMs / 1000)} 秒后开始（Ctrl+C 退出）`)
    await sleep(intervalMs, options.signal)
    if (aborted()) break
  }
  return rounds
}

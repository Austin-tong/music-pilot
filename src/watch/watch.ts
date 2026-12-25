// 后台常驻多平台自动监听同步（watch 模式）。
// 每一轮：
//   1) 三平台登录态保活（keepalive.ts）：失效的平台只暂停并告警，绝不阻塞其余平台；
//   2) 逐个已登录平台读「我喜欢」快照，把新增喜欢记进统一本地喜欢库（library.ts）；
//   3) 默认每个有向对先记录基线，之后只把游标外的新曲目交给 engine.ts。
//      只有 --backfill 才按目标端的覆盖缺口触发历史回填。汽水缺签名服务时只作只读源。
// 硬规则：
//   - 触发条件按方向独立判断，绝不看「源平台全局是否已见」：某目标本轮 503/临时失败时，
//     该方向的缺口会留到下一轮补齐，绝不永久漏同步；
//   - --dry-run 绝不写本地喜欢库、绝不推进任何「已见」/方向游标（预览不得污染正式执行）；
//   - 鉴权失效必须带平台归属：只暂停并标记「这一家」过期，绝不连坐其他健康方向。
// 任何写入仍然只会「新增收藏」，绝不删除（I1–I5 不变量全部由 engine.ts 保证）。
import { authPlatformOf, isAuthFailure } from '../platforms/httpc.ts'
import { DIRECTIONS, PLATFORMS, check, platformLabel, type Platform, type Track } from '../core/core.ts'
import { loadSession, patchSessionCas, sessionIdentity, type StoredSession } from '../platforms/login.ts'
import { adapterFor } from '../platforms/adapters.ts'
import { sodaRequireSigner } from '../platforms/platforms.ts'
import { buildPlan, planSummary, reportSummary, settledSourceIds, sync, type PlanOptions } from '../core/engine.ts'
import { confirmedSyncCopies } from '../core/ledger.ts'
import { keepaliveAll, keepaliveLine, type KeepaliveResult } from '../platforms/keepalive.ts'
import {
  countFresh,
  librarySummary,
  mutateLibrary,
  openLibrary,
  recordReport,
  recordSnapshot,
  uncoveredForTarget,
  type Library,
  type LibrarySummary,
} from './library.ts'
import {
  advanceCursor, cursorKey, cursorSet, hasBaseline, initializeBaseline, openCursors, saveCursors, type WatchCursors,
} from './watch-cursor.ts'
export const DEFAULT_WATCH_INTERVAL_MS = 300_000
export type WatchRoundOptions = {
  platforms?: readonly Platform[]
  /** 只读一轮：只做预览，不向任何平台写入，也绝不修改本地喜欢库与方向游标。 */
  dryRun?: boolean
  /** 显式按旧版逻辑回填历史喜欢；默认先建基线，再监听新增。 */
  backfill?: boolean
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
  baselineInitialized: boolean
  /** 本轮待处理的源 ID；显式回填时为触发回填的缺口。 */
  newTrackIds: string[]
  /** 本轮确认写入的目标 ID（不含只是回读确认的曲目）。 */
  writtenTargetIds: string[]
  message: string
}
export type WatchRound = {
  startedAt: number
  finishedAt: number
  dryRun: boolean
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
export async function runWatchRound(options: WatchRoundOptions = {}): Promise<WatchRound> {
  const clock = options.now ?? (() => Date.now())
  const log = options.log ?? (() => {})
  const dryRun = options.dryRun === true
  const backfill = options.backfill === true
  const selected: readonly Platform[] = options.platforms ? [...options.platforms] : PLATFORMS
  for (const platform of selected) check(PLATFORMS.includes(platform), `未知平台：${String(platform)}`)
  const startedAt = clock()
  const alerts: string[] = []
  let library: Library = openLibrary()
  let cursors: WatchCursors | null = null
  const cursorUpdates: WatchCursors = { version: 1, updatedAt: 0, cursors: {} }
  try {
    cursors = openCursors()
  } catch (error) {
    alerts.push(`watch 方向游标不可用，本轮暂停同步且不覆盖该文件：${messageOf(error)}`)
  }
  let cursorsDirty = false
  /**
   * 只暂停并标记「这一家」过期：绝不连坐其他平台的方向。
   * - --dry-run 严格只读：只在本次预览报告里提示，绝不把 expired 落盘（否则会污染后续正式执行）；
   * - 落盘走会话 CAS：期间会话已被并发更新或换号时放弃标记，绝不覆盖新会话。
   */
  const markExpired = async (platform: Platform, message: string): Promise<void> => {
    const label = platformLabel(platform)
    paused.set(platform, `已过期需重登：${message}`)
    alerts.push(`${label} 已过期需重登：${message}`)
    if (dryRun) {
      alerts.push(`${label} 只读预览：未落盘过期标记（正式执行时才会标记）`)
      return
    }
    const session = sessions.get(platform) ?? loadSession(platform)
    if (!session) return
    const cas = await patchSessionCas(platform, sessionIdentity(session), {
      expired: true,
      expiredAt: clock(),
      expiredReason: message,
    })
    if (!cas.ok) {
      alerts.push(`${label} 会话文件已被并发更新或换号：放弃过期标记（${message}）`)
    }
  }
  // 1) 保活：逐平台串行且互不影响。--dry-run 必须严格只读（不刷新、不改写任何会话文件）。
  const keepalive = await keepaliveAll(selected, {
    now: startedAt,
    readOnly: dryRun,
    ...(options.keepaliveIntervalMs !== undefined ? { intervalMs: options.keepaliveIntervalMs } : {}),
  })
  for (const item of keepalive) {
    log(`保活 · ${keepaliveLine(item)}`)
    if (!item.logged) continue
    if (item.expired) alerts.push(`${item.label} 会话已过期，需重新扫码：npm run cli -- login ${item.platform}`)
    else if (!item.ok) alerts.push(`${item.label} 保活失败（临时异常）：${item.message}`)
  }
  const sessions = new Map<Platform, StoredSession>()
  const paused = new Map<Platform, string>()
  const platforms: PlatformOutcome[] = []
  const snapshots = new Map<Platform, Track[]>()
  const accounts = new Map<Platform, string>()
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
    accounts.set(platform, session.accountId ?? '')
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
        await markExpired(platform, reason)
        platforms.push({
          platform,
          label,
          logged: true,
          writable,
          paused: true,
          favorites: 0,
          newLikes: 0,
          message: `已过期需重登：${reason}`,
        })
        continue
      }
      accounts.set(platform, snapshot.account.id)
      snapshots.set(platform, snapshot.tracks)
      // --dry-run 绝不推进「已见」游标：只读地数一数，绝不写库。
      // 正式执行必须在文件锁内重读磁盘最新的 library.json 再合并写入（read-modify-write），
      // 绝不能拿本轮开头的旧内存快照整份覆写——否则会丢掉并发的 Watch/Web 写入的记录。
      let fresh: number
      if (dryRun) {
        fresh = countFresh(library, platform, snapshot.tracks, snapshot.account.id)
      } else {
        fresh = await mutateLibrary(
          (current) => recordSnapshot(current, platform, snapshot.tracks, clock(), snapshot.account.id),
          clock(),
        )
        library = openLibrary()
      }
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
      if (isAuthFailure(error)) {
        await markExpired(platform, message)
        const reason = `已过期需重登：${message}`
        platforms.push({ platform, label, logged: true, writable, paused: true, favorites: 0, newLikes: 0, message: reason })
      } else {
        const reason = `本轮读取失败（临时异常，其余平台继续）：${message}`
        paused.set(platform, reason)
        alerts.push(`${label} ${reason}`)
        platforms.push({ platform, label, logged: true, writable, paused: true, favorites: 0, newLikes: 0, message: reason })
      }
    }
  }
  // 快照已入库（每次写入都在文件锁内重读磁盘最新 library.json 再原子落盘，权限 0600）。
  // --dry-run 绝不落盘。
  // 回填缺口必须用「本轮任何方向开始写入之前」的库状态计算，避免方向之间相互影响。
  const snapshotLibrary = library
  const isSameSession = (platform: Platform): boolean => {
    const before = sessions.get(platform)
    const after = loadSession(platform)
    return before !== undefined && after !== null && after.expired !== true &&
      (before.accountId ? before.accountId === after.accountId : before.savedAt === after.savedAt && before.cookie === after.cookie)
  }
  // 快照之后从持久账本读取副本归属，不依赖上轮游标是否成功保存。
  // 副本不是用户新增；原始源曲目仍由各方向独立处理，未覆盖的对端只能从原方向补齐。
  let syncCopies: ReturnType<typeof confirmedSyncCopies> | null = new Map()
  if (!backfill && cursors) {
    try {
      syncCopies = confirmedSyncCopies(accounts)
    } catch (error) {
      syncCopies = null
      alerts.push(`watch 无法读取同步副本账本，本轮暂停增量同步：${messageOf(error)}`)
    }
  }
  const directions: DirectionOutcome[] = []
  const planOptions: PlanOptions = { ...(options.searchLimit !== undefined ? { searchLimit: options.searchLimit } : {}) }
  for (const [from, to] of DIRECTIONS) {
    if (!selected.includes(from) || !selected.includes(to)) continue
    const fromLabel = platformLabel(from)
    const toLabel = platformLabel(to)
    const fromAccount = accounts.get(from) ?? ''
    const toAccount = accounts.get(to) ?? ''
    const key = cursorKey(from, fromAccount, to, toAccount)
    const outcome: DirectionOutcome = {
      from, to, status: 'skipped', written: 0,
      baselineInitialized: cursors !== null && hasBaseline(cursors, key),
      newTrackIds: [], writtenTargetIds: [], message: '',
    }
    directions.push(outcome)
    if (!sessions.has(from) || !sessions.has(to)) {
      outcome.message = '任一平台未登录，跳过'
      continue
    }
    const pauseReason = paused.get(from) ?? paused.get(to)
    if (pauseReason) {
      outcome.message = `平台已暂停：${pauseReason}`
      continue
    }
    if (!writableTarget(to)) {
      outcome.message = `${toLabel} 缺少签名服务，本轮只作只读源`
      continue
    }
    const sourceTracks = snapshots.get(from)
    if (!sourceTracks || !snapshots.has(to) || !fromAccount || !toAccount || !cursors) {
      outcome.message = '缺少可用快照、账号或方向游标，跳过'
      continue
    }
    const done = cursorSet(cursors, key, backfill)
    const candidates = backfill ? uncoveredForTarget(snapshotLibrary, to, sourceTracks, toAccount) : sourceTracks
    const copies = syncCopies?.get(from)
    const ids = [...new Set(candidates.map((track) => track.id).filter((id) => id && !done.has(id)))]
    // 绑定本轮快照的账号：engine 在建计划与锁内写前都会核对实际登录账号，
    // 一旦轮内换号即中止该方向（不写、不推进旧账号的游标）。
    const directionOptions: PlanOptions = {
      ...planOptions,
      expectedSourceAccountId: fromAccount,
      expectedTargetAccountId: toAccount,
    }
    try {
      if (!backfill && !outcome.baselineInitialized) {
        if (!isSameSession(from) || !isSameSession(to)) {
          outcome.message = '本轮会话已变化，跳过建基线'
          continue
        }
        if (dryRun) {
          outcome.status = 'planned'
          outcome.message = `将建立基线（历史 ${ids.length} 首），零写入、零搜索（只读预览）`
        } else {
          const initialized = await initializeBaseline(key, ids, clock())
          outcome.baselineInitialized = true
          outcome.message = initialized ? `已建立基线（历史 ${ids.length} 首），零写入、零搜索` : '并发巡检已建立基线，本轮零写入、零搜索'
        }
        log(`基线 · ${fromLabel} → ${toLabel}：${outcome.message}`)
        continue
      }
      if (!backfill && !syncCopies) {
        outcome.message = '同步副本账本不可用，跳过本轮增量同步'
        continue
      }
      const newIds = copies ? ids.filter((id) => !copies.has(id)) : ids
      outcome.newTrackIds = newIds
      if (newIds.length === 0) {
        outcome.message = backfill ? '本轮没有待回填的缺口' : '本轮没有待处理的新增喜欢'
        continue
      }
      // 非空才传给引擎：空 only 等价全量，默认模式绝不能走那条路径。
      if (!backfill) directionOptions.only = newIds
      if (dryRun) {
        const plan = await buildPlan(from, to, directionOptions)
        const summary = `${planSummary(plan)}\n本方向待补 ${newIds.length} 首（预览：未写入、未改本地库与游标）`
        log(`预览 · ${fromLabel} → ${toLabel}：${summary}`)
        outcome.status = 'planned'
        outcome.message = summary
      } else {
        const report = await sync(from, to, directionOptions)
        const written = new Set(report.written)
        outcome.written = report.written.length
        outcome.writtenTargetIds = report.plan.items.flatMap((item) => written.has(item.source.id) && item.ref ? [item.ref.id] : [])
        // 锁内重读磁盘最新 library.json 再合并写入：绝不拿旧快照整份覆写（防并发丢记录）。
        await mutateLibrary((current) => recordReport(current, report, clock()), clock())
        const summary = reportSummary(report)
        outcome.message = summary
        log(`同步 · ${fromLabel} → ${toLabel}：${summary}`)
        // 鉴权失效：只标记并暂停「这一家」，绝不连坐其他方向。
        if (report.authFailure) {
          const platform = report.authFailure.platform
          if (platform !== null) await markExpired(platform, report.authFailure.message)
          else alerts.push(`${fromLabel} → ${toLabel} 鉴权失效但无法定位平台，本轮只暂停该方向：${report.authFailure.message}`)
        }
        if (report.aborted) {
          // 中止：本方向游标绝不推进，下一轮必须补齐此前没同步到该目标的曲目。
          alerts.push(`${fromLabel} → ${toLabel} 本轮中止（游标未推进，下轮补齐）：${report.abortReason}`)
          outcome.status = report.authFailure ? 'auth-expired' : 'failed'
        } else if (
          report.plan.sourceAccount.id !== fromAccount || report.plan.targetAccount.id !== toAccount ||
          !isSameSession(from) || !isSameSession(to)
        ) {
          // 轮内换号的最后一道闸：推进游标前必须核对报告里的实际账号与游标键严格一致。
          // 本地库已按报告中的实际账号如实记录，但旧账号的游标绝不推进——切回旧账号后必须重新补齐。
          alerts.push(
            `${fromLabel} → ${toLabel} 本轮实际账号与快照不一致（源 ${fromAccount} → ${report.plan.sourceAccount.id} / 目标 ${toAccount} → ${report.plan.targetAccount.id}）：不推进旧游标，下轮补齐`,
          )
          outcome.status = 'failed'
        } else {
          // 完整跑完才推进该方向游标（目标无此曲/信息不足的条目也记为「已处理」，避免每轮重复搜索与模型调用）；
          // 但因搜索预算截断（未搜索）或跨来源未结拦截而未完成决策的条目绝不记为已处理——下轮必须继续补齐。
          const unfinished = new Set(report.skipped
            .filter((entry) => entry.state === 'blocked' || (!backfill && entry.state === 'pending'))
            .map((entry) => entry.sourceId))
          const settled = settledSourceIds(report.plan).filter((id) => !unfinished.has(id))
          const deferred = report.plan.items.length - settled.length
          if (deferred > 0) {
            alerts.push(`${fromLabel} → ${toLabel} 本轮有 ${deferred} 首未完成决策（搜索预算截断、跨来源拦截或待确认），未记入方向游标，下轮继续处理`)
          }
          if (settled.length > 0) {
            advanceCursor(cursorUpdates, key, settled, backfill)
            cursorsDirty = true
          }
          outcome.status = 'synced'
        }
      }
    } catch (error) {
      const message = messageOf(error)
      outcome.message = message
      if (isAuthFailure(error)) {
        const platform = authPlatformOf(error)
        if (platform !== null) {
          await markExpired(platform, message)
        } else {
          // 确实无法定位是哪一家：只暂停本方向，绝不把两个平台都标成过期、也绝不连坐其他方向。
          alerts.push(`${fromLabel} → ${toLabel} 鉴权失效但无法定位平台，本轮只暂停该方向：${message}`)
        }
        outcome.status = 'auth-expired'
      } else {
        alerts.push(`${fromLabel} → ${toLabel} 本轮失败（其余方向继续）：${message}`)
        outcome.status = 'failed'
      }
    }
  }
  if (!dryRun) {
    // 每一处写入都已在文件锁内原子落盘；这里只重新读一次磁盘最新状态用于摘要（绝不整份覆写）。
    library = openLibrary()
    if (cursorsDirty) await saveCursors(cursorUpdates, clock())
  }
  return {
    startedAt,
    finishedAt: clock(),
    dryRun,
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

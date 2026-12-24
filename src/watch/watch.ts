// 后台常驻多平台自动监听同步（watch 模式）。
// 每一轮：
//   1) 三平台登录态保活（keepalive.ts）：失效的平台只暂停并告警，绝不阻塞其余平台；
//   2) 逐个已登录平台读「我喜欢」快照，把新增喜欢记进统一本地喜欢库（library.ts）；
//   3) 对每个有向对（src → dst）独立判断「目标端是否还没覆盖源端的某些曲目」，
//      只对仍有缺口的方向复用 engine.ts 的全套能力做增量同步（作用域锁、LLM 选曲、
//      搜索节流、幂等账本、checking→suppressed 防误删）。汽水缺签名服务时只作只读源。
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
import { advanceCursor, cursorKey, cursorSet, openCursors, saveCursors, type WatchCursors } from './watch-cursor.ts'
export const DEFAULT_WATCH_INTERVAL_MS = 300_000
export type WatchRoundOptions = {
  platforms?: readonly Platform[]
  /** 只读一轮：只做预览，不向任何平台写入，也绝不修改本地喜欢库与方向游标。 */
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
  const selected: readonly Platform[] = options.platforms ? [...options.platforms] : PLATFORMS
  for (const platform of selected) check(PLATFORMS.includes(platform), `未知平台：${String(platform)}`)
  const startedAt = clock()
  const alerts: string[] = []
  let library: Library = openLibrary()
  // 方向游标：损坏时按空游标重跑，但本轮绝不覆盖它（写入侧仍由账本与喜欢库幂等保护）。
  let cursors: WatchCursors = { version: 1, updatedAt: 0, cursors: {} }
  let cursorsWritable = true
  try {
    cursors = openCursors()
  } catch (error) {
    cursorsWritable = false
    alerts.push(`watch 方向游标不可用，本轮按空游标重跑且不覆盖该文件：${messageOf(error)}`)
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
  // 3) 逐个有向对独立判断缺口：目标端（的该账号）没有本地记录、且该方向游标没处理过的源曲目。
  //
  // 缺口必须用「本轮任何方向开始写入之前」的库状态一次性算好：
  // 同一轮里靠前的方向会把曲目写进目标平台，若边跑边算，靠后的方向（例如 netease → qq）
  // 会因为「目标刚被别的方向覆盖」而被误判成已同步、整轮跳过。每个有向对都必须各自完成一次判断。
  const gaps = new Map<string, Track[]>()
  for (const [from, to] of DIRECTIONS) {
    if (!selected.includes(from) || !selected.includes(to)) continue
    const sourceTracks = snapshots.get(from)
    if (!sourceTracks) continue
    const key = cursorKey(from, accounts.get(from) ?? '', to, accounts.get(to) ?? '')
    const done = cursorSet(cursors, key)
    // 覆盖判断按「平台 + 账号」维度：换目标账号后旧账号的记录不算覆盖，新账号自动补齐。
    const toAccount = accounts.get(to)
    gaps.set(
      `${from}->${to}`,
      uncoveredForTarget(library, to, sourceTracks, toAccount && toAccount.length > 0 ? toAccount : undefined).filter(
        (track) => !done.has(track.id),
      ),
    )
  }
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
    const sourceTracks = snapshots.get(from)
    if (!sourceTracks) {
      directions.push({ from, to, status: 'skipped', written: 0, message: `${fromLabel} 本轮没有可用快照，跳过` })
      continue
    }
    const fromAccount = accounts.get(from) ?? ''
    const toAccount = accounts.get(to) ?? ''
    const key = cursorKey(from, fromAccount, to, toAccount)
    const uncovered = gaps.get(`${from}->${to}`) ?? []
    // 绑定本轮快照的账号：engine 在建计划与锁内写前都会核对实际登录账号，
    // 一旦轮内换号即中止该方向（不写、不推进旧账号的游标）。
    const directionOptions: PlanOptions = {
      ...planOptions,
      ...(fromAccount.length > 0 ? { expectedSourceAccountId: fromAccount } : {}),
      ...(toAccount.length > 0 ? { expectedTargetAccountId: toAccount } : {}),
    }
    if (uncovered.length === 0) {
      directions.push({
        from,
        to,
        status: 'skipped',
        written: 0,
        message: `${toLabel} 已覆盖 ${fromLabel} 的全部 ${sourceTracks.length} 首喜欢（方向游标已处理），本轮无需同步`,
      })
      continue
    }
    try {
      if (dryRun) {
        const plan = await buildPlan(from, to, directionOptions)
        const summary = `${planSummary(plan)}\n本方向待补 ${uncovered.length} 首（预览：未写入、未改本地库与游标）`
        log(`预览 · ${fromLabel} → ${toLabel}：${summary}`)
        directions.push({ from, to, status: 'planned', written: 0, message: summary })
      } else {
        const report = await sync(from, to, directionOptions)
        // 锁内重读磁盘最新 library.json 再合并写入：绝不拿旧快照整份覆写（防并发丢记录）。
        await mutateLibrary((current) => recordReport(current, report, clock()), clock())
        library = openLibrary()
        const summary = reportSummary(report)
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
          directions.push({
            from,
            to,
            status: report.authFailure ? 'auth-expired' : 'failed',
            written: report.written.length,
            message: summary,
          })
        } else if (
          (fromAccount.length > 0 && report.plan.sourceAccount.id !== fromAccount) ||
          (toAccount.length > 0 && report.plan.targetAccount.id !== toAccount)
        ) {
          // 轮内换号的最后一道闸：推进游标前必须核对报告里的实际账号与游标键严格一致。
          // 本地库已按报告中的实际账号如实记录，但旧账号的游标绝不推进——切回旧账号后必须重新补齐。
          alerts.push(
            `${fromLabel} → ${toLabel} 本轮实际账号与快照不一致（源 ${fromAccount} → ${report.plan.sourceAccount.id} / 目标 ${toAccount} → ${report.plan.targetAccount.id}）：不推进旧游标，下轮补齐`,
          )
          directions.push({ from, to, status: 'failed', written: report.written.length, message: summary })
        } else {
          // 完整跑完才推进该方向游标（目标无此曲/信息不足的条目也记为「已处理」，避免每轮重复搜索与模型调用）；
          // 但因搜索预算截断（未搜索）或跨来源未结拦截而未完成决策的条目绝不记为已处理——下轮必须继续补齐。
          const settled = settledSourceIds(report.plan)
          const deferred = report.plan.items.length - settled.length
          if (deferred > 0) {
            alerts.push(`${fromLabel} → ${toLabel} 本轮有 ${deferred} 首未完成决策（搜索预算截断或跨来源未结拦截），未记入方向游标，下轮继续补齐`)
          }
          advanceCursor(cursors, key, settled)
          cursorsDirty = true
          directions.push({ from, to, status: 'synced', written: report.written.length, message: summary })
        }
      }
    } catch (error) {
      const message = messageOf(error)
      if (isAuthFailure(error)) {
        const platform = authPlatformOf(error)
        if (platform !== null) {
          await markExpired(platform, message)
        } else {
          // 确实无法定位是哪一家：只暂停本方向，绝不把两个平台都标成过期、也绝不连坐其他方向。
          alerts.push(`${fromLabel} → ${toLabel} 鉴权失效但无法定位平台，本轮只暂停该方向：${message}`)
        }
        directions.push({ from, to, status: 'auth-expired', written: 0, message })
      } else {
        alerts.push(`${fromLabel} → ${toLabel} 本轮失败（其余方向继续）：${message}`)
        directions.push({ from, to, status: 'failed', written: 0, message })
      }
    }
  }
  if (!dryRun) {
    // 每一处写入都已在文件锁内原子落盘；这里只重新读一次磁盘最新状态用于摘要（绝不整份覆写）。
    library = openLibrary()
    if (cursorsDirty && cursorsWritable) await saveCursors(cursors, clock())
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

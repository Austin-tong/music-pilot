// 六向只读差异预览与单向增量同步引擎。
// 核心顺序：先把两端快照与候选全部读完并校验（任何残缺都抛 Failure），生成计划；
// 只有计划完整、账号复核通过后，才允许发出第一条写入请求。
// 不变量落点：I1 同一作用域互斥（进程内队列 + 文件锁）+ 账本幂等 + 目标维度去重；
//             I2 pending 先回读；结果未知的请求绝不重发，只有「明确被拒」才允许同凭据重发；
//             I3 无任何删除动作 + 目标被移出转 suppressed（跨源编号也不得绕过）；
//             I4 读取失败/残缺包络/探测失败即零写入；
//             I5 作用域含双方账号与选单，写入与回读前都复核账号（计划账号一路透传到适配器）。
import { RateLimitedFailure, UncertainFailure, authPlatformOf, isAuthFailure } from '../platforms/httpc.ts'
import { DIRECTIONS, Failure, artistKeys, check, norm, sameRecording, type Platform, type Track } from './core.ts'
import {
  adapterFor,
  writeToTarget,
  type Account,
  type Adapter,
  type Found,
  type Snapshot,
  type WriteRef,
} from '../platforms/adapters.ts'
import { chooseCandidate, matchPool, matcherConfig, type MatchCandidate } from './matcher.ts'
import { requireSession } from '../platforms/login.ts'
import { sodaClient } from '../platforms/platforms.ts'
import {
  readSodaPlaylistTracks,
  resolveSodaSelection,
  selectionKey,
  selectionLabel,
  type SodaSelection,
} from '../platforms/soda-select.ts'
import {
  CHECKING_MISS_LIMIT,
  MAX_ATTEMPTS,
  aliasBlocker,
  assertNoDestructiveEntry,
  bumpCheckingMiss,
  canResend,
  confirm,
  countByState,
  crossLedgerBlockers,
  crossLedgerConfirmations,
  decideWrite,
  describeRef,
  entryOf,
  markChecking,
  markRejected,
  openLedger,
  outcomeOf,
  recordAttempt,
  restoreConfirmed,
  saveLedger,
  type CrossLedgerBlocker,
  type Ledger,
} from './ledger.ts'
import { acquireScopeLock, scopeOf, withScopeLock } from './store.ts'

/**
 * 目标级锁（跨来源互斥）的最长等待：目标锁要等别的来源把整轮写完（首轮可能写上几分钟），
 * 等待上限给 30 分钟；超时即抛 Failure 拒绝继续，绝不降级成无锁写入。
 */
const TARGET_LOCK_TIMEOUT_MS = 30 * 60_000

/** 「累计到阈值的可靠缺失」的统一文案：计划阶段与锁内落盘必须完全一致（落盘 misses 与文案同源）。 */
function secondMissReason(misses: number): string {
  return `连续 ${misses} 次可靠缺失（阈值 ${CHECKING_MISS_LIMIT} 次）且按 ID 独立回读确认仍不在库：转为抑制，不再补写`
}

export type PlanState =
  /** 目标「我喜欢」里已经有同一录音。 */
  | 'present'
  /** 账本记录本次作用域里已成功写入过。 */
  | 'done'
  /** 目标缺这首，且已找到唯一可信候选，可以写入。 */
  | 'ready'
  /** 存在未确认的写入记录，必须先回读目标平台。 */
  | 'pending'
  /** 目标曲目曾被同步过，但已被用户手动移出，不再补写。 */
  | 'suppressed'
  /** 目标曲目暂时不在目标列表（可能是平台缓存延迟）：观察期内不补写、不抑制。 */
  | 'checking'
  /** 信息不足或存在歧义，绝不写入，需要人工判断。 */
  | 'uncertain'
  /** 目标平台搜不到同一录音。 */
  | 'unmatched'
  /** 超出本次搜索上限，本轮不做任何写入。 */
  | 'unresolved'
  /**
   * 另一来源的账本对同一目标曲目存在未结的 pending 记录（写入结果未知）：
   * 跨来源一律拦截，本轮零写入，绝不重发。
   */
  | 'blocked'

export type PlanItem = {
  state: PlanState
  source: Track
  /** present / done 时目标平台已有的曲目。 */
  target?: Track
  /** ready / pending 时使用的写入凭据。 */
  ref?: WriteRef
  /** pending 时：持有该 pending 记录的源编号（可能是另一个源编号指向同一目标曲目）。 */
  aliasOf?: string
  /**
   * 本轮因搜索预算（--search-limit）截断而未搜索：未完成决策，绝不能记入「已处理」游标。
   */
  budgetSkipped?: boolean
  reason: string
}

export type Plan = {
  from: Platform
  to: Platform
  sourceAccount: Account
  targetAccount: Account
  sourceSelection: string
  targetSelection: string
  scope: string
  items: PlanItem[]
  counts: Record<PlanState, number>
  /** 计划阶段只读：不发出任何写入请求，也不改写本地账本。 */
  readOnly: true
  /**
   * 本轮应转为 suppressed 的账本条目（由 sync 在发出第一条写入前落盘）。
   * expectedCheckingSince 是计划阶段读到的那一轮 checking 的起点：锁内复核必须与它一致，
   * 否则说明期间已恢复并进入新一轮 checking（ABA），本轮计划作废。
   */
  suppressions: Array<{ sourceId: string; reason: string; expectedCheckingSince: number }>
  /** 本轮应从 confirmed 转为 checking 的账本条目（目标列表首次查无）。 */
  checkings: Array<{ sourceId: string; reason: string }>
  /** 目标列表再次见到（checking 也可由独立回读确认）；锁内仅恢复同一条账本记录。 */
  restores: Array<{ sourceId: string; reason: string; expectedState: 'checking' | 'suppressed'; expectedUpdatedAt: number }>
  searches: number
  /** 搜索被平台限流后退避重试的次数。 */
  searchRetries: number
  truncated: boolean
  /** 因搜索预算截断而未搜索的源曲目 ID：未完成决策，不得推进游标，下轮继续补齐。 */
  budgetSkipped: string[]
  /** 计划生成时刻与本轮 checking 观察窗口：锁内复核按同一时钟判断「仍是同一轮且窗口已过」。 */
  now: number
  /**
   * 发起目标快照读取的时刻：锁内跨来源 confirmed 复核的时间界线。
   * 必须早于读目标快照——读空快照之后、计划生成之前由并发来源完成的写入，仍算本轮新增。
   */
  targetSnapshotStartedAt: number
  checkingWindowMs: number
}

export type SyncReport = {
  plan: Plan
  written: string[]
  /**
   * 目标平台回读确认已在库的条目：包含 pending 记录的回读确认，
   * 以及 checking 观察期内再次见到/独立回读确认后恢复为 confirmed 的条目。
   */
  confirmedByReadback: string[]
  suppressed: string[]
  /** 本轮进入或保持在 checking 观察期的条目。 */
  checking: string[]
  pending: string[]
  /**
   * 本轮被平台明确拒绝、确认未执行的条目（写请求未发出，或平台明确拒绝且未执行）。
   * 这些条目虽然仍按既有账本规则记 rejected/pending（回读优先），但上层绝不能把它们在本地喜欢库里
   * 留成目标端的 pending 覆盖记录——否则重登之后的回读与补同步会被永久阻塞。
   */
  rejected: string[]
  /** 因搜索预算截断而未搜索的源曲目 ID（未完成决策，不推进游标）。 */
  budgetSkipped: string[]
  skipped: Array<{ sourceId: string; state: PlanState; reason: string }>
  aborted: boolean
  abortReason: string
  /** 中止时还没处理到的条目数。 */
  remaining: number
  ledger: Record<string, number>
  /**
   * 本轮遇到鉴权失效（401/403、会话过期、账号漂移）时记录：
   * platform 为明确失效的平台；无法定位时为 null（调用方只能暂停本方向，绝不能连坐其他平台）。
   */
  authFailure?: { platform: Platform | null; message: string }
}

export type PlanOptions = {
  /** 是否用目标平台搜索把「缺」细化为 ready / unmatched（只读请求）。默认 true。 */
  resolve?: boolean
  /** 本次最多搜索多少首，超出的记为 unresolved。默认 500。 */
  searchLimit?: number
  /** 只处理这些源曲目 ID（--only）；未传或为空表示全部。指定了不存在的 ID 直接报错（零写入）。 */
  only?: string[]
  /** 两次目标搜索之间的最小间隔（毫秒）。默认读 MUSICPILOT_SEARCH_DELAY_MS，缺省 700。 */
  searchDelayMs?: number
  /** 搜索被限流（HTTP 405/429）时最多退避重试几次。默认读 MUSICPILOT_SEARCH_RETRY_LIMIT，缺省 3。 */
  searchRetryLimit?: number
  /** checking 缓存观察窗口（毫秒）：窗口内不累计第二次缺失。默认读 MUSICPILOT_CHECKING_WINDOW_MS，缺省 120000。 */
  checkingWindowMs?: number
  /** 当前时间（毫秒），仅供自测注入，默认 Date.now()。 */
  now?: number
  /**
   * 调用方（如 Watch）本轮快照看到的源账号 ID：实际登录账号与它不一致即视为「轮内换号」，
   * 在建计划阶段就中止（零写入、不推进旧游标）。
   */
  expectedSourceAccountId?: string
  /** 调用方本轮快照看到的目标账号 ID：实际登录账号与它不一致即视为「轮内换号」，建计划阶段中止（零写入）。 */
  expectedTargetAccountId?: string
}

const DEFAULT_SEARCH_LIMIT = 500
/** 网易云批量 /cloudsearch 会回 405「操作频繁」：默认每次搜索间隔 700ms。 */
const DEFAULT_SEARCH_DELAY_MS = 700
const DEFAULT_SEARCH_RETRY_LIMIT = 3
/** 限流退避基数与上限（毫秒）。 */
const SEARCH_BACKOFF_BASE_MS = 500
const SEARCH_BACKOFF_MAX_MS = 30_000
/** 目标平台写入后的缓存观察窗口：窗口内一次查无绝不抑制。 */
const DEFAULT_CHECKING_WINDOW_MS = 120_000
const SYSTEM_LABEL = '系统「我喜欢」'

function envInt(name: string, fallback: number): number {
  const raw = process.env[name]
  if (raw === undefined || raw.trim() === '') return fallback
  const value = Number(raw)
  return Number.isSafeInteger(value) && value >= 0 ? value : fallback
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** 艺人是否可对应（至少一个归一化艺人键相同）；用于 LLM 选曲后的最后一道安全闸。 */
function artistOverlap(source: Track, candidate: Track): boolean {
  const wanted = new Set(artistKeys(source.artist))
  return artistKeys(candidate.artist).some((key) => wanted.has(key))
}

/** 把搜索结果转成交给模型的候选视图（只给事实字段，不给 ISRC）。 */
function toMatchCandidate(found: Found): MatchCandidate {
  return { id: found.ref.id, title: found.track.title, artist: found.track.artist, album: found.track.album, ms: found.track.ms }
}

type Throttle = { delayMs: number; retryLimit: number; onRetry: () => void }

/**
 * 带节流与限流退避的目标搜索。
 * 被平台限流（HTTP 405「操作频繁」/ 429）时按指数退避重试有限次；
 * 重试用尽后抛 Failure 并说明限流原因与已完成进度，绝不把限流当成「搜不到」。
 */
async function searchWithThrottle(
  target: Adapter,
  track: Track,
  throttle: Throttle,
  progress: { searched: number; decided: number },
): Promise<Found[]> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await target.search(track.title, track.artist)
    } catch (error) {
      if (!(error instanceof RateLimitedFailure)) throw error
      if (attempt >= throttle.retryLimit) {
        throw new Failure(
          `目标平台搜索被限流（HTTP ${error.status}，操作频繁）：已退避重试 ${throttle.retryLimit} 次仍失败；` +
            `本轮已完成 ${progress.decided} 首判定、${progress.searched} 次搜索，其余未处理，本轮零写入。${error.message}`,
        )
      }
      const backoff = Math.max(error.retryAfterMs ?? 0, Math.max(throttle.delayMs, SEARCH_BACKOFF_BASE_MS) * 2 ** attempt)
      throttle.onRetry()
      await sleep(Math.min(backoff, SEARCH_BACKOFF_MAX_MS))
    }
  }
}

function emptyCounts(): Record<PlanState, number> {
  return { present: 0, done: 0, ready: 0, pending: 0, suppressed: 0, checking: 0, uncertain: 0, unmatched: 0, unresolved: 0, blocked: 0 }
}

/**
 * 跨来源账本命中的统一文案（计划阶段与锁内写前复核同源）。
 * 目标维度 = 目标平台 + 目标账号 + 目标曲目 ID。
 */
function crossLedgerReason(targetId: string, blockers: CrossLedgerBlocker[]): string {
  const first = blockers[0]!
  const outcome =
    first.outcome === 'none' ? '已登记写入但结果未确认' : first.outcome === 'unknown' ? '写入结果未知' : '被平台明确拒绝但仍未结'
  const legacy = first.unattributed ? '（该账本缺少目标账号归属，按目标曲目保守匹配）' : ''
  const others = blockers.length > 1 ? `等 ${blockers.length} 条未结记录` : ''
  return `另一来源账本（作用域 ${first.scope.slice(0, 8)}…，源曲目 ${first.sourceId}）对同一目标曲目 ${targetId} 存在未结的 pending 记录（${outcome}）${others}${legacy}：结果未知，跨来源一律拦截，本轮零写入、不重发`
}

/**
 * 跨来源「本轮期间已确认」命中的统一文案：另一个来源在等锁期间已经写入并确认，本来源零写入跳过。
 */
function crossConfirmedReason(targetId: string, hits: CrossLedgerBlocker[]): string {
  const first = hits[0]!
  const legacy = first.unattributed ? '（该账本缺少目标账号归属，按目标曲目保守匹配）' : ''
  const others = hits.length > 1 ? `等 ${hits.length} 条确认记录` : ''
  return `另一来源账本（作用域 ${first.scope.slice(0, 8)}…，源曲目 ${first.sourceId}）在本轮期间已对同一目标曲目 ${targetId} 写入并确认${others}${legacy}：目标已存在，本来源不再重复写入（零写入）`
}

function assertSessionAccount(sessionAccountId: string | undefined, account: Account): void {
  if (sessionAccountId) {
    check(
      sessionAccountId === account.id,
      `${account.platform} 本地会话记录的账号（${sessionAccountId}）与当前登录账号（${account.id}）不符：拒绝继续（零写入）`,
    )
  }
}

async function readSource(
  platform: Platform,
  adapter: Adapter,
  account: Account,
  cookie: string,
): Promise<{ tracks: Track[]; selection: SodaSelection | { kind: 'system'; label: string }; label: string; key: string }> {
  if (platform !== 'soda') {
    const snapshot = await adapter.favorites()
    check(snapshot.account.id === account.id, '源账号在读取期间发生变化，读取中止')
    return { tracks: snapshot.tracks, selection: { kind: 'system', label: SYSTEM_LABEL }, label: SYSTEM_LABEL, key: 'system' }
  }
  const client = sodaClient(cookie)
  const selection = await resolveSodaSelection(client, account)
  if (selection.kind === 'system') {
    const snapshot = await adapter.favorites()
    check(snapshot.account.id === account.id, '源账号在读取期间发生变化，读取中止')
    return { tracks: snapshot.tracks, selection, label: selectionLabel(selection), key: selectionKey(selection) }
  }
  // 人工确认歌单只用于读取；写入永远走系统「我喜欢」。
  const tracks = await readSodaPlaylistTracks(client, account, selection.id)
  return { tracks, selection, label: selectionLabel(selection), key: selectionKey(selection) }
}

function indexTarget(snapshot: Snapshot): { byId: Map<string, Track>; byTitle: Map<string, Track[]> } {
  const byId = new Map<string, Track>()
  const byTitle = new Map<string, Track[]>()
  for (const track of snapshot.tracks) {
    check(!byId.has(track.id), `目标「我喜欢」出现重复曲目 ${track.id}，读取中止`)
    byId.set(track.id, track)
    const key = norm(track.title)
    const bucket = byTitle.get(key)
    if (bucket) bucket.push(track)
    else byTitle.set(key, [track])
  }
  return { byId, byTitle }
}

/** 生成一个方向的只读差异计划。任何读取失败都抛 Failure，调用方零写入。 */
export async function buildPlan(from: Platform, to: Platform, options: PlanOptions = {}): Promise<Plan> {
  check(from !== to, '源平台与目标平台不能相同')
  const sourceSession = requireSession(from)
  const targetSession = requireSession(to)
  const source = adapterFor(from, { cookie: sourceSession.cookie, bridgeCookie: sourceSession.bridgeCookie })
  const target = adapterFor(to, { cookie: targetSession.cookie, bridgeCookie: targetSession.bridgeCookie })

  const sourceAccount = await source.account()
  const targetAccount = await target.account()
  // 轮内换号：调用方（Watch）绑定的是本轮快照的账号，实际登录账号一旦不同，
  // 必须在建计划阶段就中止——绝不写入新账号、绝不推进旧账号的游标（零写入）。
  if (options.expectedSourceAccountId) {
    check(
      sourceAccount.id === options.expectedSourceAccountId,
      `源账号在轮内已切换（本轮快照 ${options.expectedSourceAccountId} → 当前登录 ${sourceAccount.id}）：中止本方向（零写入、不推进旧游标）`,
    )
  }
  if (options.expectedTargetAccountId) {
    check(
      targetAccount.id === options.expectedTargetAccountId,
      `目标账号在轮内已切换（本轮快照 ${options.expectedTargetAccountId} → 当前登录 ${targetAccount.id}）：中止本方向（零写入、不推进旧游标）`,
    )
  }
  assertSessionAccount(sourceSession.accountId, sourceAccount)
  assertSessionAccount(targetSession.accountId, targetAccount)

  const sourceRead = await readSource(from, source, sourceAccount, sourceSession.cookie)
  // 跨来源 confirmed 复核的时间界线必须早于「读目标快照」：读空快照之后才由并发来源完成的
  // 写入，必须仍算本轮新增（锁内一律跳过，零写入）。调用方注入的 now（如 watch 轮起点）更早，
  // 同样满足「早于读快照」。
  const targetSnapshotStartedAt = options.now ?? Date.now()
  const targetSnapshot = await target.favorites()
  check(targetSnapshot.account.id === targetAccount.id, '目标账号在读取期间发生变化，读取中止')

  const scope = scopeOf([from, sourceAccount.id, sourceRead.key, to, targetAccount.id, 'system'])
  const ledger = openLedger(scope, {
    source: { platform: from, accountId: sourceAccount.id },
    target: { platform: to, accountId: targetAccount.id },
  })
  assertNoDestructiveEntry(ledger)
  const { byId, byTitle } = indexTarget(targetSnapshot)

  const items: PlanItem[] = []
  const claimed = new Set<string>()
  const seenSource = new Set<string>()
  const suppressions: Array<{ sourceId: string; reason: string; expectedCheckingSince: number }> = []
  const checkings: Array<{ sourceId: string; reason: string }> = []
  const restores: Plan['restores'] = []
  /** 本轮对已写入条目的判定：checking / suppressed / done（恢复确认）。 */
  const entryNotes = new Map<string, { state: PlanState; reason: string }>()
  const resolve = options.resolve !== false
  const searchLimit = options.searchLimit ?? DEFAULT_SEARCH_LIMIT
  const searchDelayMs = options.searchDelayMs ?? envInt('MUSICPILOT_SEARCH_DELAY_MS', DEFAULT_SEARCH_DELAY_MS)
  const searchRetryLimit = options.searchRetryLimit ?? envInt('MUSICPILOT_SEARCH_RETRY_LIMIT', DEFAULT_SEARCH_RETRY_LIMIT)
  const checkingWindowMs = options.checkingWindowMs ?? envInt('MUSICPILOT_CHECKING_WINDOW_MS', DEFAULT_CHECKING_WINDOW_MS)
  const now = options.now ?? Date.now()
  // Resolve once per plan, on first actual LLM use; new plans see the latest saved configuration.
  let llmConfig: ReturnType<typeof matcherConfig> | undefined
  let searches = 0
  let searchRetries = 0
  let truncated = false
  /** 因搜索预算截断而未搜索的源曲目：未完成决策，绝不能推进游标。 */
  const budgetSkipped: string[] = []

  // --only：只处理指定的源曲目；指定了源「我喜欢」里没有的 ID 直接报错（零写入）。
  const only = options.only && options.only.length > 0 ? new Set(options.only) : null
  if (only) {
    const known = new Set(sourceRead.tracks.map((track) => track.id))
    const unknown = [...only].filter((id) => !known.has(id))
    check(unknown.length === 0, `--only 指定的源曲目不在源「我喜欢」里：${unknown.join('、')}（零写入）`)
  }

  // I3 + 平台缓存延迟：已写入的目标曲目不在目标「我喜欢」里时，
  //   confirmed → checking（首次查无：观察期，不补写也不抑制）；
  //   checking  → 观察期过后再次查无，再按 ID 独立回读确认：仍在库则恢复 confirmed，确实不在库才转 suppressed；
  //   checking / suppressed → 目标列表再次见到即恢复 confirmed，不补写。
  // 预览阶段只记录「应迁移」，不落盘；由 sync 在发出第一条写入前统一落盘。
  for (const entry of Object.values(ledger.entries)) {
    if (only && !only.has(entry.sourceId)) continue
    if (entry.state !== 'confirmed' && entry.state !== 'checking' && entry.state !== 'suppressed') continue
    if (byId.has(entry.targetRef.id)) {
      if (entry.state !== 'confirmed') {
        const reason = `目标「我喜欢」再次见到该曲目：${entry.state} 恢复为 confirmed（不补写）`
        restores.push({ sourceId: entry.sourceId, reason, expectedState: entry.state, expectedUpdatedAt: entry.updatedAt })
        entryNotes.set(entry.sourceId, { state: 'done', reason })
      }
      continue
    }
    if (entry.state === 'suppressed') continue
    if (entry.state === 'confirmed') {
      const reason = '目标「我喜欢」暂时查不到该曲目（可能是平台缓存延迟）：进入 checking 观察期，不补写也不抑制'
      checkings.push({ sourceId: entry.sourceId, reason })
      entryNotes.set(entry.sourceId, { state: 'checking', reason })
      continue
    }
    const since = entry.checkingSince ?? entry.updatedAt
    if (now - since < checkingWindowMs) {
      const reason = `目标「我喜欢」仍查不到该曲目，但仍在缓存观察窗口内（已过 ${Math.round((now - since) / 1000)}s < ${Math.round(checkingWindowMs / 1000)}s）：保持 checking，不补写也不抑制`
      entryNotes.set(entry.sourceId, { state: 'checking', reason })
      continue
    }
    // 第二次可靠缺失：按 ID 独立回读确认，仍不在库才允许转抑制。
    let present: boolean
    try {
      present = await target.has(entry.targetRef)
    } catch (error) {
      // 回读失败不是「查无」：绝不据此抑制，保持 checking（本轮零写入）。
      const reason = `按 ID 独立回读失败，无法确认目标曲目是否仍在库：保持 checking，不补写也不抑制（${describe(error)}）`
      entryNotes.set(entry.sourceId, { state: 'checking', reason })
      continue
    }
    if (present) {
      const reason = '按 ID 独立回读确认目标平台仍收藏该曲目（目标列表为缓存延迟）：checking 恢复为 confirmed（不补写）'
      restores.push({ sourceId: entry.sourceId, reason, expectedState: entry.state, expectedUpdatedAt: entry.updatedAt })
      entryNotes.set(entry.sourceId, { state: 'done', reason })
      continue
    }
    const reason = secondMissReason((entry.misses ?? 1) + 1)
    suppressions.push({ sourceId: entry.sourceId, reason, expectedCheckingSince: since })
    entryNotes.set(entry.sourceId, { state: 'suppressed', reason })
  }

  /** 把一个真实搜到的候选落到计划里（目标维度门禁与认领规则都在这里）。 */
  const acceptCandidate = (track: Track, found: Found, reason: string): void => {
    if (byId.has(found.ref.id)) {
      items.push({ state: 'present', source: track, target: byId.get(found.ref.id), reason: '目标「我喜欢」已有同一录音' })
      return
    }
    if (claimed.has(found.ref.id)) {
      items.push({ state: 'uncertain', source: track, reason: '本次计划中另一首源曲目已认领同一目标曲目，拒绝重复写入' })
      return
    }
    // 目标维度门禁：另一个源编号已经对同一目标曲目有记录时，绝不绕过。
    const alias = aliasBlocker(ledger, found.ref, track.id)
    if (alias) {
      claimed.add(found.ref.id)
      if (alias.state === 'pending') {
        items.push({
          state: 'pending',
          source: track,
          ref: alias.targetRef,
          aliasOf: alias.sourceId,
          reason: `另一源编号 ${alias.sourceId} 对同一目标曲目 ${found.ref.id} 存在未确认的写入记录：必须先回读或人工确认，拒绝绕过门禁直接写入`,
        })
        return
      }
      if (alias.state === 'checking') {
        items.push({
          state: 'checking',
          source: track,
          ref: found.ref,
          reason: `目标曲目 ${found.ref.id} 正处于 checking 观察期（源 ${alias.sourceId}），观察期内不补写`,
        })
        return
      }
      items.push({
        state: 'suppressed',
        source: track,
        ref: found.ref,
        reason:
          alias.state === 'suppressed'
            ? `目标曲目 ${found.ref.id} 已被用户移出（源 ${alias.sourceId} 记录为 suppressed），其他源编号不得绕过抑制补写`
            : `目标曲目 ${found.ref.id} 已由源 ${alias.sourceId} 写入成功且已被用户移出，其他源编号不得补写`,
      })
      return
    }
    // 跨来源账本门禁：别的来源（另一本账本）对同一目标曲目还有未结的 pending 记录时，
    // 结果未知——任何来源都不得再发一次写入（否则同一目标曲目会被写两次）。
    const cross = crossLedgerBlockers({ platform: to, accountId: targetAccount.id, id: found.ref.id }, { excludeScope: scope })
    if (cross.length > 0) {
      claimed.add(found.ref.id)
      items.push({ state: 'blocked', source: track, ref: found.ref, target: found.track, reason: crossLedgerReason(found.ref.id, cross) })
      return
    }
    claimed.add(found.ref.id)
    items.push({ state: 'ready', source: track, ref: found.ref, target: found.track, reason })
  }

  for (const track of sourceRead.tracks) {
    check(!seenSource.has(track.id), `源「我喜欢」出现重复曲目 ${track.id}，读取中止`)
    seenSource.add(track.id)

    const entry = entryOf(ledger, track.id)
    if (only && !only.has(track.id)) continue
    const note = entryNotes.get(track.id)
    if (note) {
      items.push({
        state: note.state,
        source: track,
        ref: entry?.targetRef,
        target: note.state === 'done' && entry ? byId.get(entry.targetRef.id) : undefined,
        reason: note.reason,
      })
      continue
    }
    if (entry?.state === 'suppressed') {
      items.push({ state: 'suppressed', source: track, reason: entry.reason })
      continue
    }
    if (entry?.state === 'confirmed') {
      items.push({ state: 'done', source: track, target: byId.get(entry.targetRef.id), ref: entry.targetRef, reason: entry.reason })
      continue
    }
    if (entry?.state === 'checking') {
      // 保守分支（entryNotes 已覆盖全部 checking 条目）：观察期内一律不补写。
      items.push({ state: 'checking', source: track, ref: entry.targetRef, reason: '目标曲目处于 checking 观察期，本轮不补写' })
      continue
    }
    if (entry?.state === 'pending') {
      // I2：未确认的写入一律先回读，本轮绝不发新请求。
      items.push({ state: 'pending', source: track, ref: entry.targetRef, reason: entry.reason })
      claimed.add(entry.targetRef.id)
      continue
    }

    // 源曲目信息不全时无法可靠判定「同一录音」，绝不写入。
    if (!norm(track.artist) || track.ms <= 0) {
      items.push({ state: 'uncertain', source: track, reason: '源曲目缺少艺人或时长，无法可靠判定同一录音' })
      continue
    }

    const bucket = byTitle.get(norm(track.title)) ?? []
    const exact = bucket.filter((candidate) => sameRecording(track, candidate))
    if (exact.length > 0) {
      items.push({ state: 'present', source: track, target: exact[0], reason: '目标「我喜欢」已有同一录音' })
      continue
    }
    if (bucket.length > 0) {
      items.push({
        state: 'uncertain',
        source: track,
        target: bucket[0],
        reason: '目标平台存在同名但艺人或时长不同的曲目，需要人工确认',
      })
      continue
    }

    if (!resolve) {
      items.push({ state: 'unresolved', source: track, reason: '本次未启用目标搜索，无法确认目标平台是否存在该曲目' })
      continue
    }
    if (searches >= searchLimit) {
      truncated = true
      budgetSkipped.push(track.id)
      items.push({
        state: 'unresolved',
        source: track,
        budgetSkipped: true,
        reason: `超出本次搜索上限 ${searchLimit}，本轮不做任何写入（未搜索：不推进游标，下轮继续补齐）`,
      })
      continue
    }
    searches += 1
    // 批量搜索节流：默认每次搜索间隔 700ms；被限流（HTTP 405/429）时指数退避重试，绝不把限流当成空结果。
    if (searches > 1) await sleep(searchDelayMs)
    const candidates = await searchWithThrottle(
      target,
      track,
      { delayMs: searchDelayMs, retryLimit: searchRetryLimit, onRetry: () => { searchRetries += 1 } },
      { searched: searches, decided: items.length },
    )
    const verified = candidates.filter((candidate) => norm(candidate.track.artist) && candidate.track.ms > 0 && sameRecording(track, candidate.track))
    if (verified.length === 1) {
      acceptCandidate(track, verified[0]!, '目标缺这首，且已找到唯一可信候选')
      continue
    }
    const similar = candidates.filter((candidate) => norm(candidate.track.title) === norm(track.title))
    // 候选池：同名或带版本后缀（Live/Remix/伴奏…）且信息完整的真实搜索结果。
    const pool = matchPool(track, candidates.map(toMatchCandidate))
    if (verified.length === 0 && similar.length === 0 && pool.length === 0) {
      items.push({ state: 'unmatched', source: track, reason: '目标平台搜索不到同一录音' })
      continue
    }
    // 多候选（同名同艺人且时长相近）或同名/同版本族但艺人、时长不同的相近候选：确定性判据无法裁决，
    // 交给单模型 LLM 从「真实搜到的候选」里选一首；任何不确定都降级为 uncertain（零写入）。
    if (pool.length === 0) {
      items.push({
        state: 'uncertain',
        source: track,
        target: similar[0]?.track,
        reason: '目标平台存在同名但艺人或时长不同的曲目，需要人工确认',
      })
      continue
    }
    if (llmConfig === undefined) llmConfig = matcherConfig()
    const config = llmConfig
    if (!config) {
      items.push({
        state: 'uncertain',
        source: track,
        target: (verified[0] ?? similar[0])?.track,
        reason:
          (verified.length > 1
            ? '目标平台存在多个同名同艺人且时长相近的候选'
            : '目标平台存在同名但艺人或时长不同的曲目') +
          '，且 LLM 选曲未启用或配置不可用（请检查本地控制台或 MUSICPILOT_LLM_*）：需要人工确认',
      })
      continue
    }
    const verdict = await chooseCandidate(track, pool, config)
    if (verdict.kind !== 'selected') {
      const why =
        verdict.kind === 'none'
          ? 'LLM 判定没有合适匹配'
          : verdict.kind === 'hallucinated'
            ? 'LLM 返回了候选列表中不存在的 ID（幻觉），已拒绝'
            : 'LLM 选曲不可用'
      items.push({
        state: 'uncertain',
        source: track,
        target: (verified[0] ?? similar[0])?.track,
        reason: `${why}（零写入）：${verdict.reason}`,
      })
      continue
    }
    const chosen = candidates.find((candidate) => candidate.ref.id === verdict.id)
    if (!chosen) {
      // 理论上不可达（chooseCandidate 只接受候选池里的 ID）：保守降级为 uncertain。
      items.push({ state: 'uncertain', source: track, reason: 'LLM 选中的候选不在本次搜索结果里，已拒绝（零写入）' })
      continue
    }
    if (!artistOverlap(track, chosen.track)) {
      items.push({
        state: 'uncertain',
        source: track,
        target: chosen.track,
        reason: `LLM 选中的候选艺人与源曲目不对应（${chosen.track.artist} ≠ ${track.artist}），拒绝写入（零写入）`,
      })
      continue
    }
    acceptCandidate(track, chosen, `LLM 选曲：${verdict.reason}`)
  }

  const counts = emptyCounts()
  for (const item of items) counts[item.state] += 1

  return {
    from,
    to,
    sourceAccount,
    targetAccount,
    sourceSelection: sourceRead.label,
    targetSelection: SYSTEM_LABEL,
    scope,
    items,
    counts,
    readOnly: true,
    suppressions,
    checkings,
    restores,
    searches,
    searchRetries,
    truncated,
    budgetSkipped,
    now,
    targetSnapshotStartedAt,
    checkingWindowMs,
  }
}

export async function preview(from: Platform, to: Platform, options: PlanOptions = {}): Promise<Plan> {
  return buildPlan(from, to, options)
}

/** 六个方向的只读预览；任一方向失败即整体失败（不做部分结果）。 */
export async function previewAll(options: PlanOptions = {}): Promise<Plan[]> {
  const plans: Plan[] = []
  for (const [from, to] of DIRECTIONS) plans.push(await buildPlan(from, to, options))
  return plans
}

/** 单向增量同步：只新增，绝不删除目标收藏。 */
export async function sync(from: Platform, to: Platform, options: PlanOptions = {}): Promise<SyncReport> {
  const plan = await buildPlan(from, to, options)
  const sourceSession = requireSession(from)
  const targetSession = requireSession(to)
  const source = adapterFor(from, { cookie: sourceSession.cookie, bridgeCookie: sourceSession.bridgeCookie })
  const target = adapterFor(to, { cookie: targetSession.cookie, bridgeCookie: targetSession.bridgeCookie })
  // I1：同一作用域至多一个 sync 在执行（进程内队列 + 跨进程文件锁）。
  // 拿锁之后必须重新打开账本：计划阶段读到的账本可能已被另一个并发 sync 改写，
  // 绝不允许两个请求同时拿着旧账本并发写入。
  return withScopeLock(plan.scope, async () => {
    const ledger: Ledger = openLedger(plan.scope, {
      source: { platform: plan.from, accountId: plan.sourceAccount.id },
      target: { platform: plan.to, accountId: plan.targetAccount.id },
    })
    // 锁内复核会话文件账号：计划生成后若会话被换号（轮内换号），一律零写入中止，
    // 绝不把新账号的写入记到旧账号的账本与游标上。
    const lockSource = requireSession(from)
    const lockTarget = requireSession(to)
    if (lockSource.accountId) {
      check(
        lockSource.accountId === plan.sourceAccount.id,
        `源会话账号在计划生成后已切换（计划 ${plan.sourceAccount.id} → 当前会话 ${lockSource.accountId}）：拒绝写入（零写入）`,
      )
    }
    if (lockTarget.accountId) {
      check(
        lockTarget.accountId === plan.targetAccount.id,
        `目标会话账号在计划生成后已切换（计划 ${plan.targetAccount.id} → 当前会话 ${lockTarget.accountId}）：拒绝写入（零写入）`,
      )
    }
    return runSync(plan, source, target, ledger)
  })
}

async function runSync(plan: Plan, source: Adapter, target: Adapter, ledger: Ledger): Promise<SyncReport> {
  // 账本里出现任何未知/破坏性状态都在发出第一个写入请求之前中止（I3/I4 的可核对断言）。
  assertNoDestructiveEntry(ledger)

  const report: SyncReport = {
    plan,
    written: [],
    confirmedByReadback: [],
    suppressed: [],
    checking: [],
    pending: [],
    rejected: [],
    budgetSkipped: [...plan.budgetSkipped],
    skipped: [],
    aborted: false,
    abortReason: '',
    remaining: 0,
    ledger: {},
  }

  // I5：写入前复核双方账号，任何变化都零写入中止。
  const nowTarget = await target.account()
  const nowSource = await source.account()
  check(nowTarget.id === plan.targetAccount.id, '目标账号在计划生成后发生变化，拒绝写入（零写入）')
  check(nowSource.id === plan.sourceAccount.id, '源账号在计划生成后发生变化，拒绝写入（零写入）')

  // I5：计划阶段认定的账号一路透传到每一个写入/回读请求；适配器在发请求前再复核一次，
  // 账号或会话在途中被切换时立即抛 AuthFailure / UncertainFailure 中止，绝不串写到别的账号。
  const expected = { targetAccountId: plan.targetAccount.id, sourceAccountId: plan.sourceAccount.id }

  // 先落盘状态迁移（confirmed → checking、checking / suppressed → confirmed），再落盘抑制，最后才开始任何写入。
  // 顺序不能颠倒：抑制只允许从「曾经写入成功」的记录出发。
  for (const item of plan.checkings) {
    const entry = entryOf(ledger, item.sourceId)
    if (!entry || entry.state !== 'confirmed') continue
    markChecking(ledger, item.sourceId, item.reason)
    report.checking.push(item.sourceId)
  }
  for (const item of plan.restores) {
    const entry = entryOf(ledger, item.sourceId)
    if (!entry || entry.state !== item.expectedState || entry.updatedAt !== item.expectedUpdatedAt) continue
    restoreConfirmed(ledger, item.sourceId, item.reason)
    report.confirmedByReadback.push(item.sourceId)
  }
  /** 计划里要抑制、但锁内复核后并未抑制的源曲目（等锁期间已恢复 confirmed、已进入新一轮 checking，或累计缺失仍未达阈值）。 */
  const notSuppressed = new Set<string>()
  for (const item of plan.suppressions) {
    // 计划是拿锁之前生成的快照：必须以作用域锁内重新打开的账本为准。
    const entry = entryOf(ledger, item.sourceId)
    if (!entry) {
      notSuppressed.add(item.sourceId)
      continue
    }
    if (entry.state !== 'checking') {
      // 等锁期间已被并发恢复为 confirmed（或已不是 checking）：绝不累计缺失、绝不抑制（零写入）。
      notSuppressed.add(item.sourceId)
      if (entry.state === 'confirmed') {
        report.skipped.push({
          sourceId: item.sourceId,
          state: 'present',
          reason: '计划快照已过期：等锁期间该条目已恢复为 confirmed，本轮不累计缺失、不抑制（零写入）',
        })
      }
      continue
    }
    // ABA 防护：必须核对「仍是计划阶段那一轮 checking」且观察窗口按同一时钟仍然已过。
    // 等锁期间若该条目已被并发恢复并进入新一轮 checking（checkingSince 已变），本轮计划即作废：
    // 绝不累计缺失、绝不抑制（零写入），交由新一轮 checking 自己走完两次可靠缺失。
    const currentSince = entry.checkingSince ?? entry.updatedAt
    const sameRound = currentSince === item.expectedCheckingSince
    const windowElapsed = plan.now - currentSince >= plan.checkingWindowMs
    if (!sameRound || !windowElapsed) {
      notSuppressed.add(item.sourceId)
      report.skipped.push({
        sourceId: item.sourceId,
        state: 'checking',
        reason: `计划快照已过期：等锁期间该条目已进入新一轮 checking 或观察窗口未过（计划 checkingSince ${item.expectedCheckingSince}，当前 ${currentSince}），本轮不累计缺失、不抑制（零写入）`,
      })
      continue
    }
    // 单次原子落盘：misses+1 与达到阈值后的转 suppressed 合并为一次更新 + 一次 saveLedger rename，
    // 磁盘上绝不出现「checking 且 misses 已达阈值」的非法中间态（对齐 formal/Sync.tla 的 SecondMiss 与 I3）。
    const before = entry.misses ?? 1
    const bumped = bumpCheckingMiss(
      ledger,
      item.sourceId,
      `按 ID 独立回读确认仍不在库：累计第 ${before + 1} 次可靠缺失`,
      secondMissReason(before + 1),
    )
    if (bumped.state !== 'suppressed') {
      notSuppressed.add(item.sourceId)
      report.checking.push(item.sourceId)
      continue
    }
    report.suppressed.push(item.sourceId)
  }

  const markAborted = (reason: string, index: number): void => {
    report.aborted = true
    report.abortReason = reason
    report.remaining = plan.items.length - index
  }
  /** 写入/回读途中遇到鉴权失效：把失效平台如实记进报告，供上层精准暂停（绝不连坐）。 */
  const noteAuth = (error: unknown): void => {
    if (!isAuthFailure(error)) return
    report.authFailure = { platform: authPlatformOf(error), message: describe(error) }
  }

  // 目标级串行化（跨来源互斥）：锁键只按「目标平台 + 目标账号」算，不含来源。
  // 跨源扫描、本方 pending 发布、写请求、写后结账必须整段原子——否则「汽水→网易云」与「QQ→网易云」
  // 各持自己的作用域锁，两路都能扫到「对方还没有 pending」，对同一目标曲目各发一次写入。
  // 加锁顺序固定为「作用域锁 → 目标锁」，任何路径都不得在持目标锁时再去取作用域锁（防死锁）。
  const targetScope = scopeOf(['target-write', plan.to, plan.targetAccount.id])
  const releaseTargetLock = await acquireScopeLock(targetScope, { timeoutMs: TARGET_LOCK_TIMEOUT_MS })
  try {
    for (let index = 0; index < plan.items.length; index += 1) {
      const item = plan.items[index]!
      const sourceId = item.source.id
      if (item.state === 'pending') {
        // pending 记录可能属于另一个源编号（同一目标曲目的别名）：只能回读，绝不绕过门禁直接写。
        const entryId = item.aliasOf ?? sourceId
        const isAlias = entryId !== sourceId
        const entry = entryOf(ledger, entryId)
        check(entry, `计划与账本不一致：缺少 ${entryId} 的 pending 记录`)
        // 计划是在拿锁之前生成的快照：等锁期间另一个同步可能已经把这条记录写完并确认（或被抑制）。
        // 此时必须以锁内重新打开的账本为准：零写入、不重复 confirm，更不能把已确认的记录当成 pending 重发（I1/I2）。
        if (entry.state === 'confirmed') {
          report.skipped.push({
            sourceId,
            state: 'present',
            reason: `计划快照已过期：${entryId} 在等锁期间已由并发的同步写入并确认，本轮零写入`,
          })
          continue
        }
        if (entry.state === 'suppressed') {
          report.skipped.push({
            sourceId,
            state: 'suppressed',
            reason: `计划快照已过期：${entryId} 已被用户移出目标并抑制，本轮零写入`,
          })
          continue
        }
        // I2：先回读，绝不盲写。
        let present: boolean
        try {
          present = await target.has(entry.targetRef, expected)
        } catch (error) {
          noteAuth(error)
          report.pending.push(entryId)
          markAborted(`回读目标平台失败，${entryId} 保持 pending 且未发出任何写入：${describe(error)}`, index + 1)
          break
        }
        if (present) {
          confirm(ledger, entryId, '重启回读确认：目标平台已收藏该曲目（未重发写入）')
          report.confirmedByReadback.push(entryId)
          if (isAlias) {
            report.skipped.push({
              sourceId,
              state: 'present',
              reason: `目标曲目已由源 ${entryId} 写入并回读确认，本源编号不再重复写入`,
            })
          }
          continue
        }
        if (isAlias) {
          // 别名 pending 且回读查无：结果未知，绝不绕过门禁补写（否则可能把用户已移出的曲目写回）。
          report.pending.push(entryId)
          report.skipped.push({
            sourceId,
            state: 'pending',
            reason: `另一源编号 ${entryId} 对同一目标曲目存在未确认写入且回读查无：结果未知，保持 pending 等待人工核对，未发出写入`,
          })
          continue
        }
        if (!canResend(entry)) {
          report.pending.push(sourceId)
          report.skipped.push({
            sourceId,
            state: 'pending',
            reason:
              outcomeOf(entry) === 'unknown'
                ? '上一次写入结果未知（响应丢失或超时），回读查无不代表未送达：保持 pending 等待人工核对，未发出写入（避免把用户手动移出的曲目写回）'
                : `已达重试上限 ${MAX_ATTEMPTS}，保持 pending 等待人工核对，未发出写入`,
          })
          continue
        }
        // 跨来源门禁同样约束重发：别的来源对同一目标曲目还有未结的 pending（结果未知）时，
        // 本来源即使自己那一次是明确未落库，也绝不能再发第二次写——否则另一来源那次未知写入可能已经生效，
        // 盲目补写会把用户已手动移出的曲目重新写回（对齐 formal/Sync.tla 的 I6）。
        const crossResend = crossLedgerBlockers(
          { platform: plan.to, accountId: plan.targetAccount.id, id: entry.targetRef.id },
          { excludeScope: plan.scope },
        )
        if (crossResend.length > 0) {
          report.pending.push(sourceId)
          report.skipped.push({ sourceId, state: 'blocked', reason: crossLedgerReason(entry.targetRef.id, crossResend) })
          continue
        }
        recordAttempt(ledger, sourceId, `回读确认目标未收藏，使用同一目标凭据 ${describeRef(entry.targetRef)} 重发一次`)
        const resendOutcome = await writeToTarget(target, entry.targetRef, expected)
        if (resendOutcome.kind === 'confirmed') {
          confirm(ledger, sourceId, '同凭据重发成功')
          report.written.push(sourceId)
          continue
        }
        noteAuth(resendOutcome.error)
        report.pending.push(sourceId)
        switch (resendOutcome.kind) {
          case 'not_sent_rejected':
            // 只有「明确未落库」（写请求未发出，或平台明确拒绝且未执行）才允许后续用同一凭据再重发一次。
            report.rejected.push(sourceId)
            markRejected(ledger, sourceId, {
              ...resendOutcome,
              reason: `重发被平台明确拒绝（未落库）：${describe(resendOutcome.error)}`,
            })
            markAborted(`重发被平台明确拒绝，${sourceId} 保持 pending：${describe(resendOutcome.error)}`, index + 1)
            break
          case 'sent_unknown':
            // 写请求已发出但结果未知（200 {} 残缺包络、丢响应、超时、5xx、写后查号 401/AuthFailure 等）：
            // 一律冻结 pending、绝不重发——否则会把用户手动移出的曲目重新写回（I1/I2）。
            // 类型层已经不允许把 sent_unknown 传给 markRejected（它只接受 not_sent_rejected）。
            markAborted(`重发写入结果未知（结果不明），${sourceId} 保持 pending 且不再重发，需人工核对：${describe(resendOutcome.error)}`, index + 1)
            break
          default:
            assertNever(resendOutcome)
        }
        break
      }

      if (item.state === 'suppressed' && notSuppressed.has(sourceId)) {
        // 锁内复核后并未抑制（等锁期间已恢复 confirmed，或累计缺失仍未达阈值）：计划里的抑制条目已过期，
        // 绝不能再报成抑制（上面的状态迁移循环已如实记录结果）。
        continue
      }

      if (item.state !== 'ready') {
        report.skipped.push({ sourceId, state: item.state, reason: item.reason })
        continue
      }

      const ref = item.ref
      check(ref, `计划条目 ${sourceId} 缺少写入凭据，拒绝继续`)
      // 锁内写前复核：等锁期间别的来源可能已对同一目标曲目发过写入且结果未知。
      // 跨来源一律拦截（零写入、不登记 pending、不重发）。
      const cross = crossLedgerBlockers(
        { platform: plan.to, accountId: plan.targetAccount.id, id: ref.id },
        { excludeScope: plan.scope },
      )
      if (cross.length > 0) {
        report.skipped.push({ sourceId, state: 'blocked', reason: crossLedgerReason(ref.id, cross) })
        continue
      }
      // 锁内写前复核（第二道）：等锁期间别的来源可能已经对同一目标曲目写入并确认（confirmed）。
      // 时间界线取「发起目标快照读取之前」（plan.targetSnapshotStartedAt）：读空快照之后才由
      // 并发来源完成的确认一律算本轮新增（零写入）；历史上早已确认、之后被用户移出的曲目
      // 仍允许按计划补写，绝不在这里误拦。
      const confirmedElsewhere = crossLedgerConfirmations(
        { platform: plan.to, accountId: plan.targetAccount.id, id: ref.id },
        { excludeScope: plan.scope, since: plan.targetSnapshotStartedAt },
      )
      if (confirmedElsewhere.length > 0) {
        report.skipped.push({ sourceId, state: 'present', reason: crossConfirmedReason(ref.id, confirmedElsewhere) })
        continue
      }
      const decision = decideWrite(ledger, sourceId, ref)
      if (decision.action === 'skip') {
        report.skipped.push({ sourceId, state: item.state, reason: decision.reason })
        continue
      }
      if (decision.action === 'recover') {
        // 计划与账本出现分歧时按 pending 处理：先回读，不发新请求。
        report.pending.push(sourceId)
        report.skipped.push({ sourceId, state: 'pending', reason: '账本出现未确认记录，本轮改为回读确认，未发出写入' })
        continue
      }
      if (decision.action === 'gate') {
        // 目标维度门禁：另一个源编号对同一目标曲目处于 pending —— 只能回读确认，绝不绕过直接写。
        const alias = decision.entry
        let present: boolean
        try {
          present = await target.has(alias.targetRef, expected)
        } catch (error) {
          noteAuth(error)
          report.pending.push(alias.sourceId)
          markAborted(`回读目标平台失败，${alias.sourceId} 保持 pending 且未发出任何写入：${describe(error)}`, index + 1)
          break
        }
        if (present) {
          confirm(ledger, alias.sourceId, '回读确认：目标平台已收藏该曲目（未重发写入）')
          report.confirmedByReadback.push(alias.sourceId)
          report.skipped.push({
            sourceId,
            state: 'present',
            reason: `目标曲目已由源 ${alias.sourceId} 写入并回读确认，本源编号不再重复写入`,
          })
          continue
        }
        report.pending.push(alias.sourceId)
        report.skipped.push({
          sourceId,
          state: 'pending',
          reason: `${decision.reason}（回读查无，结果未知，保持 pending 等待人工核对，未发出写入）`,
        })
        continue
      }
      recordAttempt(ledger, sourceId, '首次写入请求已登记')
      const writeOutcome = await writeToTarget(target, ref, expected)
      if (writeOutcome.kind === 'confirmed') {
        confirm(ledger, sourceId, '写入成功')
        report.written.push(sourceId)
        continue
      }
      noteAuth(writeOutcome.error)
      report.pending.push(sourceId)
      switch (writeOutcome.kind) {
        case 'not_sent_rejected':
          // 明确未落库：写请求尚未发出，或平台明确拒绝且未执行（4xx / 401 / 明确拒绝业务码）。
          // 只有这一类才允许后续在回读查无后用同一凭据重发一次。
          report.rejected.push(sourceId)
          markRejected(ledger, sourceId, { ...writeOutcome, reason: `平台明确拒绝（未落库）：${describe(writeOutcome.error)}` })
          markAborted(`写入被平台明确拒绝，${sourceId} 保持 pending，本轮中止：${describe(writeOutcome.error)}`, index + 1)
          break
        case 'sent_unknown': {
          // 写请求已发出但结果未知（200 {} 残缺包络、丢响应、超时、5xx、写后查号 401/AuthFailure 等）：
          // 一律冻结 pending、绝不重发——否则会把用户手动移出的曲目重新写回（I1/I2）。
          // 类型层已经不允许把 sent_unknown 传给 markRejected（它只接受 not_sent_rejected）。
          const kind = writeOutcome.error instanceof UncertainFailure ? '写入结果未知（结果不明）' : '写入未获确认（结果不明）'
          markAborted(`${kind}，${sourceId} 保持 pending 且不再重发，需人工核对：${describe(writeOutcome.error)}`, index + 1)
          break
        }
        default:
          assertNever(writeOutcome)
      }
      break
    }
  } finally {
    releaseTargetLock()
  }

  for (const sourceId of report.skipped.filter((entry) => entry.state === 'suppressed').map((entry) => entry.sourceId)) {
    if (!report.suppressed.includes(sourceId)) report.suppressed.push(sourceId)
  }
  for (const sourceId of report.skipped.filter((entry) => entry.state === 'checking').map((entry) => entry.sourceId)) {
    if (!report.checking.includes(sourceId)) report.checking.push(sourceId)
  }
  report.ledger = countByState(ledger)
  saveLedger(ledger)
  return report
}

function describe(error: unknown): string {
  if (error instanceof Failure) return error.message
  return error instanceof Error ? error.message : String(error)
}

/** 穷尽判别联合的编译期闸门：新增写入结局而漏改分支时，这里会直接变成编译错误。 */
function assertNever(value: never): never {
  throw new Failure(`未处理的写入结局：${JSON.stringify(value)}`)
}

/**
 * 本轮「真正完成决策」的源曲目 ID：只有这些才能推进方向游标。
 * 因搜索预算截断（budgetSkipped / unresolved）与跨来源未结拦截（blocked）的条目绝不能记为已处理，
 * 否则下轮会被当成「已见」而永久漏同步。
 */
export function settledSourceIds(plan: Plan): string[] {
  return plan.items
    .filter((item) => item.budgetSkipped !== true && item.state !== 'unresolved' && item.state !== 'blocked')
    .map((item) => item.source.id)
}

export function planSummary(plan: Plan): string {
  const counts = plan.counts
  return [
    `${plan.from} → ${plan.to}（源 ${plan.sourceAccount.name || plan.sourceAccount.id} / 目标 ${plan.targetAccount.name || plan.targetAccount.id}）`,
    `源选单：${plan.sourceSelection}；目标选单：${plan.targetSelection}`,
    `共 ${plan.items.length} 首：可新增 ${counts.ready}，已存在 ${counts.present}，已同步 ${counts.done}，待确认 ${counts.pending}，待复核 ${counts.checking}，已抑制 ${counts.suppressed}，需人工判断 ${counts.uncertain}，目标无此曲 ${counts.unmatched}，未解析 ${counts.unresolved}，跨源拦截 ${counts.blocked}`,
  ].join('\n')
}

export function reportSummary(report: SyncReport): string {
  const lines = [planSummary(report.plan)]
  lines.push(
    `本次新增 ${report.written.length} 首，回读确认 ${report.confirmedByReadback.length} 首，待复核 ${report.checking.length} 首，保持 pending ${report.pending.length} 首，跳过 ${report.skipped.length} 首`,
  )
  if (report.budgetSkipped.length > 0) {
    lines.push(`因搜索预算截断未搜索 ${report.budgetSkipped.length} 首（未推进游标，下轮继续补齐）：${report.budgetSkipped.join('、')}`)
  }
  if (report.aborted) lines.push(`已中止（剩余 ${report.remaining} 首未处理）：${report.abortReason}`)
  return lines.join('\n')
}

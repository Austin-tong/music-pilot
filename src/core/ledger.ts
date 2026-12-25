// 写入账本：把「同一曲目在目标平台至多成功写入一次」变成可核对的状态机。
// 状态只有四种，迁移全部显式落盘（原子写），崩溃后重启看到的就是磁盘上的状态。
//
//   （无记录） --beginWrite--> pending --confirm--> confirmed
//                                  |                    |
//                                  |                    +--miss--> checking --miss--> suppressed
//                                  |                                      |
//                                  |                                      +--seen--> confirmed
//                                  +--suppress--> suppressed
//
// checking 是「目标列表暂时查不到」的过渡态：目标平台写入后有缓存延迟，
// 一次查无绝不能直接判死刑；只有连续两次可靠缺失（且第二次经过按 ID 的独立回读确认）才转 suppressed。
// 不变量落点：
//   I1 永不重复写：confirmed / suppressed 的记录再次请求写入时，decideWrite 一律返回 skip；
//                  同一目标曲目在一次计划里只会被认领一次。
//   I2 不明状态绝不盲写：写入前先落盘 pending；pending 只能先回读（has），
//                  回读确认才转 confirmed；回读为否也只允许用「同一个目标凭据」重发一次，
//                  绝不允许换成另一个候选版本。
//
// 「首次写入」与「重发」的契约（与 README.md 完全一致）：
//   · attempts === 0 —— 首次落盘 pending 后就崩溃，一个写请求都没发出过。
//     重启回读确认目标确实未收藏后，允许发出首次写入（这不是重发）。
//   · attempts >= 1 —— 已经发出过写请求。此后只有 lastOutcome === 'rejected'
//     （明确未落库：写请求尚未发出，或平台明确拒绝且未执行）才允许用同一凭据重发一次；
//     任何结果未知（丢响应 / 超时 / 5xx / 200 {} 残缺包络 / 写后查号失败）一律冻结 pending，绝不重发。
//   I3 只增不删 & 取消抑制：账本没有任何删除目标收藏的动作；
//                  confirmed 的目标曲目被用户移出后先转 checking（不补写），
//                  连续两次可靠缺失才转 suppressed，不再补写。
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { Failure, check } from './core.ts'
import type { NotSentRejected, WriteRef } from '../platforms/adapters.ts'
import { ledgerFile, loadJson, saveJson, statePath } from './store.ts'

export type EntryState = 'pending' | 'confirmed' | 'checking' | 'suppressed'

/** 最近一次已发出写入请求的结局。 */
export type AttemptOutcome =
  /** 结果未知：丢响应 / 超时 / 5xx / 空响应体 / 非 JSON / 200 {} 残缺包络 / 写后查号失败——可能已经落库。 */
  | 'unknown'
  /** 明确未落库：写请求尚未发出（本地校验、账号复核），或平台明确拒绝且未执行（401/403、4xx、明确拒绝业务码）。 */
  | 'rejected'

export type LedgerEntry = {
  /** 源平台曲目 ID。 */
  sourceId: string
  /** 写入目标平台的完整凭据（QQ 需要 qqId / songType，回读与重发都必须用它）。 */
  targetRef: WriteRef
  state: EntryState
  /** 已经发出过多少次写入请求（含首次）。 */
  attempts: number
  /** 进入 checking 后，目标列表连续查无的次数（每次可靠的同步/预览轮 +1）。 */
  misses?: number
  /** 最近一次进入 checking 的时间戳（毫秒）。 */
  checkingSince?: number
  /**
   * 最近一次已发出请求的结局。缺省时按 unknown 保守处理（旧账本一律视为结果未知）。
   * 只有 rejected 才允许在回读查无后重发。
   */
  lastOutcome?: AttemptOutcome
  reason: string
  updatedAt: number
}

/** 账本归属：跨来源账本要按「目标平台 + 目标账号」维度扫描，必须知道每本账本写的是哪个目标账号。 */
export type LedgerParties = {
  source?: { platform: string; accountId: string }
  target?: { platform: string; accountId: string }
}

export type Ledger = {
  version: 1
  /** 作用域：源/目标平台 + 双方账号 + 双方选单。任一项变化即换一本账本（I5）。 */
  scope: string
  entries: Record<string, LedgerEntry>
  /** 归属元数据（跨来源账本扫描用）。旧账本可能缺省：缺省时按目标曲目 ID 保守匹配。 */
  source?: { platform: string; accountId: string }
  target?: { platform: string; accountId: string }
}

/** 首次写入 + 最多一次同凭据重发。超过后保持 pending 等待人工核对，绝不再发。 */
export const MAX_ATTEMPTS = 2

/**
 * checking → suppressed 需要的「连续可靠缺失」次数。
 * 首次缺失记 checking（misses = 1），再经一次可靠缺失（misses = 2）才转 suppressed。
 */
export const CHECKING_MISS_LIMIT = 2

export function openLedger(scope: string, parties: LedgerParties = {}): Ledger {
  const stored = loadJson<Ledger>(ledgerFile(scope))
  if (!stored) {
    return {
      version: 1,
      scope,
      entries: {},
      ...(parties.source ? { source: { ...parties.source } } : {}),
      ...(parties.target ? { target: { ...parties.target } } : {}),
    }
  }
  check(stored.version === 1, `账本版本不受支持：${ledgerFile(scope)}`)
  check(stored.scope === scope, `账本作用域与请求不符：${ledgerFile(scope)}`)
  check(stored.entries && typeof stored.entries === 'object' && !Array.isArray(stored.entries), `账本条目损坏：${ledgerFile(scope)}`)
  for (const [key, entry] of Object.entries(stored.entries)) {
    check(entry && typeof entry === 'object', `账本条目损坏：${key}`)
    check(entry.sourceId === key, `账本条目标识不一致：${key}`)
    check(
      entry.state === 'pending' || entry.state === 'confirmed' || entry.state === 'checking' || entry.state === 'suppressed',
      `账本条目状态非法：${key}`,
    )
    check(
      entry.misses === undefined || (Number.isSafeInteger(entry.misses) && entry.misses >= 0),
      `账本条目缺失计数非法：${key}`,
    )
    check(
      entry.checkingSince === undefined || (Number.isSafeInteger(entry.checkingSince) && entry.checkingSince >= 0),
      `账本条目 checking 起始时间非法：${key}`,
    )
    check(entry.targetRef && typeof entry.targetRef.id === 'string' && entry.targetRef.id.length > 0, `账本条目缺少目标凭据：${key}`)
    check(Number.isSafeInteger(entry.attempts) && entry.attempts >= 0, `账本条目写入次数非法：${key}`)
    check(
      entry.lastOutcome === undefined || entry.lastOutcome === 'unknown' || entry.lastOutcome === 'rejected',
      `账本条目写入结局非法：${key}`,
    )
  }
  // 归属元数据：作用域哈希已绑定双方账号，同一作用域的归属必须一致；不一致即视为状态损坏（零写入）。
  for (const side of ['source', 'target'] as const) {
    const wanted = parties[side]
    if (!wanted) continue
    const current = stored[side]
    if (current) {
      check(
        current.platform === wanted.platform && current.accountId === wanted.accountId,
        `账本归属与请求不符（${side} ${current.platform}:${current.accountId} ≠ ${wanted.platform}:${wanted.accountId}）：${ledgerFile(scope)}`,
      )
    }
    stored[side] = { ...wanted }
  }
  return stored
}

/** 落盘计数：每次 saveLedger 的原子 rename 计 1 次（自测用它断言「单次原子落盘」）。 */
export const ledgerSaveStats = { saves: 0 }

export function saveLedger(ledger: Ledger): void {
  ledgerSaveStats.saves += 1
  saveJson(ledgerFile(ledger.scope), ledger)
}

export function entryOf(ledger: Ledger, sourceId: string): LedgerEntry | undefined {
  return ledger.entries[sourceId]
}

/** 跨来源账本扫描命中的记录：另一本账本（另一个来源）对同一目标曲目还有未结 pending，或（传入 confirmedSince 时）本轮期间新增的 confirmed。 */
export type CrossLedgerBlocker = {
  scope: string
  sourceId: string
  state: EntryState
  outcome: 'none' | AttemptOutcome
  reason: string
  /** 账本文件没有目标归属（旧账本）：只能按目标曲目 ID 保守匹配，可能跨账号误拦（宁可少写，绝不重复写）。 */
  unattributed: boolean
}

/**
 * 按目标维度 (targetPlatform, targetAccountId, targetTrackId) 扫描磁盘上**全部来源**的账本，
 * 找出任何来源对该目标曲目仍未结的 pending 记录（结果未知 / 明确被拒但未结 / 尚未发出请求）。
 *
 * 为什么必须跨账本：账本按作用域分文件，而作用域含来源平台与来源账号，
 * 所以「汽水 → 网易云」与「QQ → 网易云」是两本账本；同一目标曲目在两本账本里各有记录时，
 * 单本账本的别名门禁（aliasBlocker / decideWrite）看不到对方，会对同一目标曲目发出第二次写入。
 * 写入结果未知时绝不允许任何来源再发一次（I1/I2）。
 *
 * 归属缺失的旧账本按目标曲目 ID 保守匹配（宁可拦下、绝不跨源重发）。
 * 账本文件损坏一律抛 Failure（调用方零写入）。
 *
 * 传入 confirmedSince 时额外带出「该时刻之后才变成 confirmed」的记录（见 crossLedgerConfirmations）：
 * 另一个来源在本轮期间已经写入并确认的曲目，第二个来源绝不能再发一次写请求。
 * 不传时行为与从前完全一致：只收未结 pending。
 */
export function crossLedgerBlockers(
  target: { platform: string; accountId: string; id: string },
  options: { excludeScope?: string; confirmedSince?: number } = {},
): CrossLedgerBlocker[] {
  const dir = statePath('ledgers')
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return []
  }
  const blockers: CrossLedgerBlocker[] = []
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    const file = join(dir, name)
    const stored = loadJson<Ledger>(file)
    if (!stored) continue
    check(
      stored.version === 1 &&
        typeof stored.scope === 'string' &&
        stored.entries !== null &&
        typeof stored.entries === 'object' &&
        !Array.isArray(stored.entries),
      `账本文件损坏：${file}`,
    )
    if (options.excludeScope !== undefined && stored.scope === options.excludeScope) continue
    const attributed = stored.target
    if (attributed !== undefined) {
      check(
        attributed !== null &&
          typeof attributed === 'object' &&
          typeof attributed.platform === 'string' &&
          typeof attributed.accountId === 'string',
        `账本目标归属损坏：${file}`,
      )
      if (attributed.platform !== target.platform || attributed.accountId !== target.accountId) continue
    }
    for (const [key, entry] of Object.entries(stored.entries)) {
      check(entry !== null && typeof entry === 'object' && entry.sourceId === key, `账本条目标识不一致：${file} ${key}`)
      check(
        entry.state === 'pending' || entry.state === 'confirmed' || entry.state === 'checking' || entry.state === 'suppressed',
        `账本条目状态非法：${file} ${key}`,
      )
      if (entry.state !== 'pending') {
        // 可选扩展：把「本轮计划生成之后才变成 confirmed」的记录一并带出（confirmedSince 为界）。
        // 历史上早已确认、之后被用户移出的曲目不在此列，仍允许按计划补写。
        const fresh =
          options.confirmedSince !== undefined &&
          entry.state === 'confirmed' &&
          typeof entry.updatedAt === 'number' &&
          entry.updatedAt >= options.confirmedSince
        if (!fresh) continue
      }
      if (!entry.targetRef || entry.targetRef.id !== target.id) continue
      blockers.push({
        scope: stored.scope,
        sourceId: entry.sourceId,
        state: entry.state,
        outcome: outcomeOf(entry),
        reason: typeof entry.reason === 'string' ? entry.reason : '',
        unattributed: attributed === undefined,
      })
    }
  }
  return blockers
}

/**
 * 跨来源账本里「在 since 之后才变成 confirmed」的同一目标曲目记录。
 *
 * 另一个来源在本轮期间（等目标锁期间）已经写入并确认时，第二个来源绝不能再发一次写请求（I1）；
 * 只认 since 之后新增的确认：历史上早已确认、之后被用户移出的曲目仍允许按计划补写。
 * updatedAt 缺失或不是数字（旧账本）一律按「不是本轮新增」处理。
 */
export function crossLedgerConfirmations(
  target: { platform: string; accountId: string; id: string },
  options: { excludeScope?: string; since: number },
): CrossLedgerBlocker[] {
  return crossLedgerBlockers(target, { excludeScope: options.excludeScope, confirmedSince: options.since }).filter(
    (hit) => hit.state === 'confirmed',
  )
}

/** 已确认或可能写成的同步副本：只按精确目标平台、账号和 ID 识别。
 * checking / suppressed 仍是此前确认过的副本；pending 只有已尝试且结果未知时才暂停转发，
 * 原方向仍可用自己的账本回读结账。未发出或明确拒绝的写入不能用来认领副本。
 */
export function syncCopyCandidates(accounts: ReadonlyMap<string, string>): Map<string, Set<string>> {
  const copies = new Map<string, Set<string>>()
  const dir = statePath('ledgers')
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return copies
    throw error
  }
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    const ledger = openLedger(name.slice(0, -5))
    const target = ledger.target
    if (!target) continue
    check(typeof target.platform === 'string' && typeof target.accountId === 'string', `账本目标归属损坏：${name}`)
    if (!target.accountId || accounts.get(target.platform) !== target.accountId) continue
    const ids = copies.get(target.platform) ?? new Set<string>()
    for (const entry of Object.values(ledger.entries)) {
      const mayBeCopy = entry.state === 'pending' ? outcomeOf(entry) === 'unknown' : entry.attempts > 0
      if (mayBeCopy) ids.add(entry.targetRef.id)
    }
    copies.set(target.platform, ids)
  }
  return copies
}

export function countByState(ledger: Ledger): Record<EntryState, number> {
  const counts: Record<EntryState, number> = { pending: 0, confirmed: 0, checking: 0, suppressed: 0 }
  for (const entry of Object.values(ledger.entries)) counts[entry.state] += 1
  return counts
}

export type WriteDecision =
  | { action: 'write'; entry: LedgerEntry }
  | { action: 'recover'; entry: LedgerEntry }
  /** 另一源编号对同一目标曲目处于 pending：只能走该目标的恢复/人工确认门禁，绝不绕过回读直接写。 */
  | { action: 'gate'; entry: LedgerEntry; reason: string }
  | { action: 'skip'; entry: LedgerEntry; reason: string }

/** 目标曲目维度的索引键：账本按它做「同一目标曲目至多一条生效记录」的跨源编号门禁。 */
export function targetKeyOf(ref: WriteRef): string {
  return ref.id
}

/** 账本里所有指向同一目标曲目的记录（可能来自不同源编号）。 */
export function entriesByTarget(ledger: Ledger, targetId: string): LedgerEntry[] {
  return Object.values(ledger.entries).filter((entry) => entry.targetRef.id === targetId)
}

/**
 * 另一个源编号对同一目标曲目的记录（别名门禁）。
 * 优先级 pending > suppressed > checking > confirmed：
 *   pending    → 必须走该目标的恢复/人工确认门禁（回读），绝不绕过直接写；
 *   suppressed → 用户已把目标曲目移出，任何源编号都不得绕过抑制补写；
 *   checking   → 目标曲目可能仍在库（缓存延迟），观察期内任何源编号都不得补写；
 *   confirmed  → 目标曲目已经写过，不得重复写。
 */
export function aliasBlocker(ledger: Ledger, ref: WriteRef, sourceId: string): LedgerEntry | undefined {
  const others = entriesByTarget(ledger, targetKeyOf(ref)).filter((entry) => entry.sourceId !== sourceId)
  return (
    others.find((entry) => entry.state === 'pending') ??
    others.find((entry) => entry.state === 'suppressed') ??
    others.find((entry) => entry.state === 'checking') ??
    others.find((entry) => entry.state === 'confirmed')
  )
}

/**
 * 最近一次已发出请求的结局；旧账本缺字段时保守视为「结果未知」。
 * attempts === 0 表示从未发出过任何写请求（'none'）：那是「首次写入」而不是重发。
 */
export function outcomeOf(entry: LedgerEntry): 'none' | AttemptOutcome {
  if (entry.attempts <= 0) return 'none'
  return entry.lastOutcome ?? 'unknown'
}

/**
 * 写入前的唯一决策入口。
 * - 无记录：先落盘 pending（attempts = 0，尚未发出任何请求），再返回 write（调用方随后才发请求）。
 * - pending：只返回 recover，调用方必须先回读；并且拒绝任何与已落盘凭据不同的目标。
 *   回读查无后能不能再发请求，由 canResend 判定：attempts === 0 允许首次写入；
 *   attempts >= 1 只有 lastOutcome === 'rejected'（明确未落库）才允许同一凭据重发。
 * - confirmed / suppressed：一律 skip。
 * - checking：目标列表暂时查不到（可能是平台缓存延迟），观察期内不补写，一律 skip。
 */
export function decideWrite(ledger: Ledger, sourceId: string, ref: WriteRef): WriteDecision {
  const existing = ledger.entries[sourceId]
  if (!existing) {
    // 目标维度门禁：别的源编号已经对同一目标曲目有过记录时，绝不允许绕过。
    const alias = aliasBlocker(ledger, ref, sourceId)
    if (alias) {
      if (alias.state === 'pending') {
        return {
          action: 'gate',
          entry: alias,
          reason: `另一源编号 ${alias.sourceId} 对同一目标曲目 ${ref.id} 存在未确认的写入记录：必须先回读或人工确认，拒绝绕过门禁直接写入`,
        }
      }
      return {
        action: 'skip',
        entry: alias,
        reason:
          alias.state === 'suppressed'
            ? `目标曲目 ${ref.id} 已被用户移出（源 ${alias.sourceId} 记录为 suppressed），其他源编号不得绕过抑制补写`
            : `目标曲目 ${ref.id} 已由源 ${alias.sourceId} 写入成功（confirmed），拒绝重复写`,
      }
    }
    const entry: LedgerEntry = {
      sourceId,
      targetRef: { ...ref },
      state: 'pending',
      attempts: 0,
      reason: '已登记待写入，尚未发出请求',
      updatedAt: Date.now(),
    }
    ledger.entries[sourceId] = entry
    saveLedger(ledger)
    return { action: 'write', entry }
  }
  if (existing.state === 'confirmed') {
    return { action: 'skip', entry: existing, reason: '账本记录已写入成功，拒绝重复写' }
  }
  if (existing.state === 'suppressed') {
    return { action: 'skip', entry: existing, reason: '目标曲目已被用户移出，处于抑制状态，不再补写' }
  }
  if (existing.state === 'checking') {
    return {
      action: 'skip',
      entry: existing,
      reason: '目标曲目暂时不在目标列表中（checking 观察期），观察期内不补写；连续两次可靠缺失才会转为抑制',
    }
  }
  // pending：绝不允许换成另一个候选版本。
  check(
    existing.targetRef.id === ref.id && (existing.targetRef.qqId ?? '') === (ref.qqId ?? '') && (existing.targetRef.songType ?? 0) === (ref.songType ?? 0),
    `曲目 ${sourceId} 存在未确认的写入记录，其目标凭据与本次计划不一致：拒绝换版本写入（零写入）`,
  )
  return { action: 'recover', entry: existing }
}

/**
 * 发出一次写入请求前调用：attempts+1 并落盘，崩溃后也知道「可能已发出」。
 * 从这一刻起 attempts >= 1：后续只有明确未落库（markRejected）才允许重发。
 */
export function recordAttempt(ledger: Ledger, sourceId: string, reason: string): LedgerEntry {
  const entry = ledger.entries[sourceId]
  check(entry, `账本缺少曲目 ${sourceId} 的记录`)
  check(entry.state === 'pending', `曲目 ${sourceId} 不处于 pending，拒绝再次发请求`)
  entry.attempts += 1
  // 请求一旦登记就按「结果未知」落盘：崩溃或丢响应后绝不能当它没发过。
  entry.lastOutcome = 'unknown'
  entry.reason = reason
  entry.updatedAt = Date.now()
  saveLedger(ledger)
  return entry
}

export function canResend(entry: LedgerEntry): boolean {
  if (entry.state !== 'pending') return false
  if (entry.attempts >= MAX_ATTEMPTS) return false
  const outcome = outcomeOf(entry)
  // attempts === 0（'none'）：从未发出过写请求，重启回读确认未收藏后允许发出首次写入。
  // attempts >= 1：只有 lastOutcome === 'rejected'（明确未落库）才允许用同一凭据重发一次。
  // 任何结果未知（丢响应 / 超时 / 5xx / 200 {} 残缺包络 / 写后查号失败）一律不重发：
  // 回读查无可能只是用户把目标曲目移出了收藏，盲目补写会破坏 I1/I3。
  return outcome === 'none' || outcome === 'rejected'
}

/**
 * 明确未落库后调用：只有这种结局才允许后续在回读查无后用同一凭据重发一次。
 * 只能用于「写请求尚未发出」与「平台明确拒绝且未执行」两类；
 * 写请求已发出后的任何异常（200 {} 残缺包络、写后查号 401/AuthFailure 等）绝不允许调用它。
 *
 * 入参类型只接受判别联合里的 not_sent_rejected（adapters.ts 的 NotSentRejected）：
 * 把 sent_unknown 传进来是编译错误——写后未知从此在类型层就进不了「明确未落库」这条账本迁移。
 */
export function markRejected(ledger: Ledger, sourceId: string, outcome: NotSentRejected): LedgerEntry {
  const entry = ledger.entries[sourceId]
  check(entry, `账本缺少曲目 ${sourceId} 的记录`)
  check(entry.state === 'pending', `曲目 ${sourceId} 不处于 pending，拒绝标记结局`)
  entry.lastOutcome = 'rejected'
  entry.reason = outcome.reason
  entry.updatedAt = Date.now()
  saveLedger(ledger)
  return entry
}

export function confirm(ledger: Ledger, sourceId: string, reason: string): LedgerEntry {
  const entry = ledger.entries[sourceId]
  check(entry, `账本缺少曲目 ${sourceId} 的记录`)
  check(entry.state === 'pending', `曲目 ${sourceId} 不处于 pending，拒绝直接确认`)
  entry.state = 'confirmed'
  entry.reason = reason
  entry.updatedAt = Date.now()
  saveLedger(ledger)
  return entry
}

export function suppress(ledger: Ledger, sourceId: string, reason: string): LedgerEntry {
  const entry = ledger.entries[sourceId]
  check(entry, `账本缺少曲目 ${sourceId} 的记录`)
  // 只有「曾经写入成功」的记录才允许转抑制；pending 必须先回读确认，绝不能直接抑制。
  // checking 是 confirmed 曲目在目标列表暂时查无的过渡态：经独立回读确认仍不在库后，才允许转抑制。
  check(entry.state === 'confirmed' || entry.state === 'checking', `曲目 ${sourceId} 不处于 confirmed/checking，拒绝直接抑制`)
  // checking 必须先经 bumpCheckingMiss 单次原子累计到阈值（落盘时已是 suppressed）才允许再抑制：
  // 绝不允许跳过累计直接判死刑（落盘 misses 必须与文案、formal/Sync.tla 的 SecondMiss 一致）。
  check(
    entry.state !== 'checking' || (entry.misses ?? 0) >= CHECKING_MISS_LIMIT,
    `曲目 ${sourceId} 累计缺失 ${entry.misses ?? 0} 次未达阈值 ${CHECKING_MISS_LIMIT}，拒绝跳过 bumpCheckingMiss 直接抑制`,
  )
  entry.state = 'suppressed'
  entry.checkingSince = undefined
  entry.reason = reason
  entry.updatedAt = Date.now()
  saveLedger(ledger)
  return entry
}

/**
 * confirmed → checking：目标列表首次查不到该曲目。
 * 目标平台写入后有缓存延迟，一次查无绝不能直接判死刑；观察期内不补写、不抑制。
 */
export function markChecking(ledger: Ledger, sourceId: string, reason: string, now: number = Date.now()): LedgerEntry {
  const entry = ledger.entries[sourceId]
  check(entry, `账本缺少曲目 ${sourceId} 的记录`)
  check(entry.state === 'confirmed', `曲目 ${sourceId} 不处于 confirmed，拒绝进入 checking`)
  entry.state = 'checking'
  entry.misses = 1
  entry.checkingSince = now
  entry.reason = reason
  entry.updatedAt = now
  saveLedger(ledger)
  return entry
}

/**
 * checking 期间再次可靠查无：misses+1；达到 CHECKING_MISS_LIMIT 时在同一次原子更新里直接转 suppressed。
 *
 * 内存里先递增 misses，达到阈值时同步把 state 置为 suppressed，最后只落盘一次（单次 saveLedger rename）：
 * 磁盘上绝不会出现「checking 且 misses >= CHECKING_MISS_LIMIT」的非法中间态，
 * 与 formal/Sync.tla 的 SecondMiss（entry="suppressed" /\ misses=@+1 在同一步）与 I3 严格等价。
 */
export function bumpCheckingMiss(
  ledger: Ledger,
  sourceId: string,
  reason: string,
  suppressReason: string,
  now: number = Date.now(),
): LedgerEntry {
  const entry = ledger.entries[sourceId]
  check(entry, `账本缺少曲目 ${sourceId} 的记录`)
  check(entry.state === 'checking', `曲目 ${sourceId} 不处于 checking，拒绝累计缺失`)
  const misses = (entry.misses ?? 1) + 1
  entry.misses = misses
  entry.updatedAt = now
  if (misses >= CHECKING_MISS_LIMIT) {
    // 达到阈值：同一次更新内转抑制，绝不先落盘「checking 且 misses 已达阈值」的非法中间态。
    check(suppressReason.length > 0, `曲目 ${sourceId} 达到抑制阈值 ${CHECKING_MISS_LIMIT} 时必须给出抑制理由`)
    entry.state = 'suppressed'
    entry.checkingSince = undefined
    entry.reason = suppressReason
  } else {
    entry.reason = reason
  }
  saveLedger(ledger)
  return entry
}

/** checking / suppressed → confirmed：再次见到目标曲目时，原子恢复确认，绝不补写。 */
export function restoreConfirmed(ledger: Ledger, sourceId: string, reason: string, now: number = Date.now()): LedgerEntry {
  const entry = ledger.entries[sourceId]
  check(entry, `账本缺少曲目 ${sourceId} 的记录`)
  check(entry.state === 'checking' || entry.state === 'suppressed', `曲目 ${sourceId} 不处于 checking 或 suppressed，拒绝恢复确认`)
  entry.state = 'confirmed'
  entry.misses = undefined
  entry.checkingSince = undefined
  entry.reason = reason
  entry.updatedAt = now
  saveLedger(ledger)
  return entry
}

/** 只读校验：账本里不允许出现任何「删除目标收藏」的痕迹（I3 的可核对断言）。 */
export function assertNoDestructiveEntry(ledger: Ledger): void {
  for (const entry of Object.values(ledger.entries)) {
    check(
      entry.state === 'pending' || entry.state === 'confirmed' || entry.state === 'checking' || entry.state === 'suppressed',
      '账本出现未知状态',
    )
  }
}

export function ledgerSummary(ledger: Ledger): string {
  const counts = countByState(ledger)
  return `作用域 ${ledger.scope}：待确认 ${counts.pending}，已写入 ${counts.confirmed}，待复核 ${counts.checking}，已抑制 ${counts.suppressed}`
}

export function describeRef(ref: WriteRef): string {
  return ref.qqId ? `${ref.id}（qqId=${ref.qqId}${ref.songType === undefined ? '' : `, songType=${ref.songType}`}）` : ref.id
}

export class LedgerFailure extends Failure {}

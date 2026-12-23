// 六向只读差异预览与单向增量同步引擎。
// 核心顺序：先把两端快照与候选全部读完并校验（任何残缺都抛 Failure），生成计划；
// 只有计划完整、账号复核通过后，才允许发出第一条写入请求。
// 不变量落点：I1 同一作用域互斥（进程内队列 + 文件锁）+ 账本幂等 + 目标维度去重；
//             I2 pending 先回读；结果未知的请求绝不重发，只有「明确被拒」才允许同凭据重发；
//             I3 无任何删除动作 + 目标被移出转 suppressed（跨源编号也不得绕过）；
//             I4 读取失败/残缺包络/探测失败即零写入；
//             I5 作用域含双方账号与选单，写入与回读前都复核账号（计划账号一路透传到适配器）。
import { RejectedFailure, UncertainFailure } from './httpc.ts'
import { DIRECTIONS, Failure, check, norm, sameRecording, type Platform, type Track } from './core.ts'
import { adapterFor, type Account, type Adapter, type Snapshot, type WriteRef } from './adapters.ts'
import { requireSession } from './login.ts'
import { sodaClient } from './platforms.ts'
import {
  readSodaPlaylistTracks,
  resolveSodaSelection,
  selectionKey,
  selectionLabel,
  type SodaSelection,
} from './soda-select.ts'
import {
  MAX_ATTEMPTS,
  aliasBlocker,
  assertNoDestructiveEntry,
  canResend,
  confirm,
  countByState,
  decideWrite,
  describeRef,
  entryOf,
  markRejected,
  openLedger,
  outcomeOf,
  recordAttempt,
  saveLedger,
  suppress,
  type Ledger,
} from './ledger.ts'
import { scopeOf, withScopeLock } from './store.ts'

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
  /** 信息不足或存在歧义，绝不写入，需要人工判断。 */
  | 'uncertain'
  /** 目标平台搜不到同一录音。 */
  | 'unmatched'
  /** 超出本次搜索上限，本轮不做任何写入。 */
  | 'unresolved'

export type PlanItem = {
  state: PlanState
  source: Track
  /** present / done 时目标平台已有的曲目。 */
  target?: Track
  /** ready / pending 时使用的写入凭据。 */
  ref?: WriteRef
  /** pending 时：持有该 pending 记录的源编号（可能是另一个源编号指向同一目标曲目）。 */
  aliasOf?: string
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
  /** 本轮应转为 suppressed 的账本条目（由 sync 在发出第一条写入前落盘）。 */
  suppressions: Array<{ sourceId: string; reason: string }>
  searches: number
  truncated: boolean
}

export type SyncReport = {
  plan: Plan
  written: string[]
  confirmedByReadback: string[]
  suppressed: string[]
  pending: string[]
  skipped: Array<{ sourceId: string; state: PlanState; reason: string }>
  aborted: boolean
  abortReason: string
  /** 中止时还没处理到的条目数。 */
  remaining: number
  ledger: Record<string, number>
}

export type PlanOptions = {
  /** 是否用目标平台搜索把「缺」细化为 ready / unmatched（只读请求）。默认 true。 */
  resolve?: boolean
  /** 本次最多搜索多少首，超出的记为 unresolved。默认 500。 */
  searchLimit?: number
}

const DEFAULT_SEARCH_LIMIT = 500
const SYSTEM_LABEL = '系统「我喜欢」'

function emptyCounts(): Record<PlanState, number> {
  return { present: 0, done: 0, ready: 0, pending: 0, suppressed: 0, uncertain: 0, unmatched: 0, unresolved: 0 }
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
  assertSessionAccount(sourceSession.accountId, sourceAccount)
  assertSessionAccount(targetSession.accountId, targetAccount)

  const sourceRead = await readSource(from, source, sourceAccount, sourceSession.cookie)
  const targetSnapshot = await target.favorites()
  check(targetSnapshot.account.id === targetAccount.id, '目标账号在读取期间发生变化，读取中止')

  const scope = scopeOf([from, sourceAccount.id, sourceRead.key, to, targetAccount.id, 'system'])
  const ledger = openLedger(scope)
  assertNoDestructiveEntry(ledger)
  const { byId, byTitle } = indexTarget(targetSnapshot)

  const items: PlanItem[] = []
  const claimed = new Set<string>()
  const seenSource = new Set<string>()
  const suppressions: Array<{ sourceId: string; reason: string }> = []
  const suppressedIds = new Set<string>()
  const resolve = options.resolve !== false
  const searchLimit = options.searchLimit ?? DEFAULT_SEARCH_LIMIT
  let searches = 0
  let truncated = false

  // I3：已确认写入的目标曲目若已不在目标「我喜欢」里，判定为用户手动移出 → 应转抑制，不再补写。
  // 预览阶段只记录「应抑制」，不落盘；由 sync 在发出第一条写入前统一落盘。
  for (const entry of Object.values(ledger.entries)) {
    if (entry.state !== 'confirmed') continue
    if (byId.has(entry.targetRef.id)) continue
    const reason = '目标「我喜欢」已无该曲目，判定为用户手动移出：进入抑制状态，不再补写'
    suppressions.push({ sourceId: entry.sourceId, reason })
    suppressedIds.add(entry.sourceId)
  }

  for (const track of sourceRead.tracks) {
    check(!seenSource.has(track.id), `源「我喜欢」出现重复曲目 ${track.id}，读取中止`)
    seenSource.add(track.id)

    const entry = entryOf(ledger, track.id)
    if (entry?.state === 'suppressed') {
      items.push({ state: 'suppressed', source: track, reason: entry.reason })
      continue
    }
    if (entry?.state === 'confirmed' && suppressedIds.has(track.id)) {
      items.push({ state: 'suppressed', source: track, reason: '目标曲目已被用户移出，本轮转为抑制，不再补写' })
      continue
    }
    if (entry?.state === 'confirmed') {
      items.push({ state: 'done', source: track, target: byId.get(entry.targetRef.id), ref: entry.targetRef, reason: entry.reason })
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
      items.push({ state: 'unresolved', source: track, reason: `超出本次搜索上限 ${searchLimit}，本轮不做任何写入` })
      continue
    }
    searches += 1
    const candidates = await target.search(track.title, track.artist)
    const verified = candidates.filter((candidate) => norm(candidate.track.artist) && candidate.track.ms > 0 && sameRecording(track, candidate.track))
    if (verified.length === 1) {
      const found = verified[0]!
      if (byId.has(found.ref.id)) {
        items.push({ state: 'present', source: track, target: byId.get(found.ref.id), reason: '目标「我喜欢」已有同一录音' })
        continue
      }
      if (claimed.has(found.ref.id)) {
        items.push({ state: 'uncertain', source: track, reason: '本次计划中另一首源曲目已认领同一目标曲目，拒绝重复写入' })
        continue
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
        } else {
          items.push({
            state: 'suppressed',
            source: track,
            ref: found.ref,
            reason:
              alias.state === 'suppressed'
                ? `目标曲目 ${found.ref.id} 已被用户移出（源 ${alias.sourceId} 记录为 suppressed），其他源编号不得绕过抑制补写`
                : `目标曲目 ${found.ref.id} 已由源 ${alias.sourceId} 写入成功且已被用户移出，其他源编号不得补写`,
          })
        }
        continue
      }
      claimed.add(found.ref.id)
      items.push({ state: 'ready', source: track, ref: found.ref, target: found.track, reason: '目标缺这首，且已找到唯一可信候选' })
      continue
    }
    if (verified.length > 1) {
      items.push({ state: 'uncertain', source: track, reason: '目标平台存在多个同名同艺人且时长相近的候选，需要人工确认' })
      continue
    }
    const similar = candidates.filter((candidate) => norm(candidate.track.title) === norm(track.title))
    if (similar.length > 0) {
      items.push({
        state: 'uncertain',
        source: track,
        target: similar[0]!.track,
        reason: '目标平台存在同名但艺人或时长不同的曲目，需要人工确认',
      })
      continue
    }
    items.push({ state: 'unmatched', source: track, reason: '目标平台搜索不到同一录音' })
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
    searches,
    truncated,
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
    const ledger: Ledger = openLedger(plan.scope)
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
    pending: [],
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

  // I3：先把「目标已被用户移出」的记录落盘为 suppressed，再开始任何写入。
  for (const item of plan.suppressions) {
    const entry = entryOf(ledger, item.sourceId)
    if (!entry || entry.state !== 'confirmed') continue
    suppress(ledger, item.sourceId, item.reason)
    report.suppressed.push(item.sourceId)
  }

  const markAborted = (reason: string, index: number): void => {
    report.aborted = true
    report.abortReason = reason
    report.remaining = plan.items.length - index
  }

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
      recordAttempt(ledger, sourceId, `回读确认目标未收藏，使用同一目标凭据 ${describeRef(entry.targetRef)} 重发一次`)
      try {
        await target.add(entry.targetRef, expected)
        confirm(ledger, sourceId, '同凭据重发成功')
        report.written.push(sourceId)
      } catch (error) {
        report.pending.push(sourceId)
        if (error instanceof RejectedFailure) {
          // 只有「明确未落库」（写请求未发出，或平台明确拒绝且未执行）才允许后续用同一凭据再重发一次。
          markRejected(ledger, sourceId, `重发被平台明确拒绝（未落库）：${describe(error)}`)
          markAborted(`重发被平台明确拒绝，${sourceId} 保持 pending：${describe(error)}`, index + 1)
        } else {
          // 写请求已发出但结果未知（200 {} 残缺包络、丢响应、超时、5xx、写后查号 401/AuthFailure 等）：
          // 一律冻结 pending、绝不调 markRejected、绝不重发——否则会把用户手动移出的曲目重新写回（I1/I2）。
          markAborted(`重发写入结果未知（结果不明），${sourceId} 保持 pending 且不再重发，需人工核对：${describe(error)}`, index + 1)
        }
        break
      }
      continue
    }

    if (item.state !== 'ready') {
      report.skipped.push({ sourceId, state: item.state, reason: item.reason })
      continue
    }

    const ref = item.ref
    check(ref, `计划条目 ${sourceId} 缺少写入凭据，拒绝继续`)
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
    try {
      await target.add(ref, expected)
      confirm(ledger, sourceId, '写入成功')
      report.written.push(sourceId)
    } catch (error) {
      report.pending.push(sourceId)
      if (error instanceof RejectedFailure) {
        // 明确未落库：写请求尚未发出，或平台明确拒绝且未执行（4xx / 401 / 明确拒绝业务码）。
        // 只有这一类才允许后续在回读查无后用同一凭据重发一次。
        markRejected(ledger, sourceId, `平台明确拒绝（未落库）：${describe(error)}`)
        markAborted(`写入被平台明确拒绝，${sourceId} 保持 pending，本轮中止：${describe(error)}`, index + 1)
      } else {
        // 写请求已发出但结果未知（200 {} 残缺包络、丢响应、超时、5xx、写后查号 401/AuthFailure 等）：
        // 一律冻结 pending、绝不调 markRejected、绝不重发——否则会把用户手动移出的曲目重新写回（I1/I2）。
        const kind = error instanceof UncertainFailure ? '写入结果未知（结果不明）' : '写入未获确认（结果不明）'
        markAborted(`${kind}，${sourceId} 保持 pending 且不再重发，需人工核对：${describe(error)}`, index + 1)
      }
      break
    }
  }

  for (const sourceId of report.skipped.filter((entry) => entry.state === 'suppressed').map((entry) => entry.sourceId)) {
    if (!report.suppressed.includes(sourceId)) report.suppressed.push(sourceId)
  }
  report.ledger = countByState(ledger)
  saveLedger(ledger)
  return report
}

function describe(error: unknown): string {
  if (error instanceof Failure) return error.message
  return error instanceof Error ? error.message : String(error)
}

export function planSummary(plan: Plan): string {
  const counts = plan.counts
  return [
    `${plan.from} → ${plan.to}（源 ${plan.sourceAccount.name || plan.sourceAccount.id} / 目标 ${plan.targetAccount.name || plan.targetAccount.id}）`,
    `源选单：${plan.sourceSelection}；目标选单：${plan.targetSelection}`,
    `共 ${plan.items.length} 首：可新增 ${counts.ready}，已存在 ${counts.present}，已同步 ${counts.done}，待确认 ${counts.pending}，已抑制 ${counts.suppressed}，需人工判断 ${counts.uncertain}，目标无此曲 ${counts.unmatched}，未解析 ${counts.unresolved}`,
  ].join('\n')
}

export function reportSummary(report: SyncReport): string {
  const lines = [planSummary(report.plan)]
  lines.push(
    `本次新增 ${report.written.length} 首，回读确认 ${report.confirmedByReadback.length} 首，保持 pending ${report.pending.length} 首，跳过 ${report.skipped.length} 首`,
  )
  if (report.aborted) lines.push(`已中止（剩余 ${report.remaining} 首未处理）：${report.abortReason}`)
  return lines.join('\n')
}

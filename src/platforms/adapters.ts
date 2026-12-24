// 三平台适配器：账号识别、「我喜欢」完整快照、搜索、写入、按 ID 回读。
// 硬规则：任何残缺响应（partial / 缺字段 / 空对象）、分页中断、鉴权失效都抛 Failure，
//         调用方据此零写入中止；写入与回读前必须复核「计划阶段认定的账号」，不一致立即抛 AuthFailure。
import { AuthFailure, AuthRejectedFailure, RejectedFailure, UncertainFailure, authPlatformOf, isAuthFailure, type HttpClient, type Query } from './httpc.ts'
import { Failure, check, numericId, platformLabel, qqMid, text, type Platform, type Track } from '../core/core.ts'
import { jsonBody, neteaseClient, qqClient, sodaClient, sodaSearchClient } from './platforms.ts'

export type Account = { platform: Platform; id: string; name: string }

/** 目标平台上的写入凭据。QQ 额外带数字 ID 与歌曲类型，桥会据此核对曲目身份。 */
export type WriteRef = { id: string; qqId?: string; songType?: number }

export type Found = { track: Track; ref: WriteRef }

export type Snapshot = { account: Account; tracks: Track[] }

/**
 * 计划阶段认定的账号。写入/回读前必须复核当前账号与它一致：
 * 平台在计划与写入之间换号时，必须零写入中止，绝不把收藏写到另一个账号上（I5）。
 */
export type ExpectedAccounts = { targetAccountId: string; sourceAccountId?: string }

/** 发请求前复核账号：当前账号与计划阶段不一致时抛 AuthFailure（零写入）。必须带上平台归属。 */
function assertAccount(platform: Platform, current: Account, expected: ExpectedAccounts | undefined, action: string): void {
  if (!expected) return
  if (current.id !== expected.targetAccountId) {
    throw new AuthFailure(
      `${platformLabel(platform)} 当前账号 ${current.id} 与计划阶段认定的账号 ${expected.targetAccountId} 不一致（${action}前）：拒绝继续，零写入`,
      platform,
    )
  }
}

/** 把底层错误挂到新错误上，保留 cause 链：上层才能沿链定位鉴权失效的平台（authPlatformOf / isAuthFailure）。 */
function withCause<T extends Failure>(failure: T, cause: unknown): T {
  if (cause instanceof Error && cause !== failure) {
    Object.defineProperty(failure, 'cause', { value: cause, enumerable: false, configurable: true, writable: true })
  }
  return failure
}

export interface Adapter {
  readonly platform: Platform
  account(): Promise<Account>
  /** 读取「我喜欢」的完整快照。中断即抛 Failure，绝不返回部分结果。 */
  favorites(): Promise<Snapshot>
  search(title: string, artist: string): Promise<Found[]>
  /** 只在平台明确确认成功时返回；结果不明一律抛 Failure（UncertainFailure）。 */
  add(ref: WriteRef, expected?: ExpectedAccounts): Promise<void>
  /** 按目标平台 ID 权威回读是否已收藏。 */
  has(ref: WriteRef, expected?: ExpectedAccounts): Promise<boolean>
}

/**
 * 目标写入结果的严格判别联合：写后未知在类型层就与「明确未落库」互斥。
 * - confirmed          平台明确确认成功；
 * - not_sent_rejected  明确未落库（写请求尚未发出，或平台明确拒绝且未执行）——只有这一类允许后续同凭据重发一次；
 * - sent_unknown       写请求已发出但结果未知（丢响应 / 超时 / 5xx / 200 {} 残缺包络 / 写后查号失败）——绝不重发、绝不记为未落库。
 *
 * 判别键 kind 让 TypeScript 在编译期就拒绝把 sent_unknown 传给只接受 NotSentRejected 的 markRejected：
 * 「写后未知被误记 rejected」从此是编译错误，而不是靠调用点自觉（对齐 formal/Sync.tla 的 I6 跨来源拦截与 I2）。
 */
export type WriteOutcome =
  | { kind: 'confirmed' }
  | { kind: 'not_sent_rejected'; reason: string; error: unknown }
  | { kind: 'sent_unknown'; reason: string; error: unknown }

/** 明确未落库：markRejected 的唯一合法入参类型。 */
export type NotSentRejected = Extract<WriteOutcome, { kind: 'not_sent_rejected' }>
/** 写后未知：一律冻结 pending，绝不允许进 markRejected。 */
export type SentUnknown = Extract<WriteOutcome, { kind: 'sent_unknown' }>

/**
 * 把 add 抛出的错误收口成判别联合。
 * 只有平台/桥明确给出的「未执行」证据（RejectedFailure 及其子类 AuthRejectedFailure）才算未落库；
 * 其余一切（UncertainFailure、丢响应、超时、5xx、200 {} 残缺包络、写后查号失败）一律写后未知。
 */
export function writeFailureOutcome(error: unknown): NotSentRejected | SentUnknown {
  const reason = error instanceof Error ? error.message : String(error)
  return error instanceof RejectedFailure ? { kind: 'not_sent_rejected', reason, error } : { kind: 'sent_unknown', reason, error }
}

/** 目标写入的唯一入口：把 add 的抛错收口成判别联合，调用方只能按 kind 分支处理（穷尽即编译期保证）。 */
export async function writeToTarget(adapter: Adapter, ref: WriteRef, expected?: ExpectedAccounts): Promise<WriteOutcome> {
  try {
    await adapter.add(ref, expected)
    return { kind: 'confirmed' }
  } catch (error) {
    return writeFailureOutcome(error)
  }
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 写请求尚未发出时的失败：零写入，属于「明确未落库」（RejectedFailure）。
 * 之后回读确认目标确实未收藏时，允许用同一凭据重发一次。
 */
function notSent(platform: Platform, error: unknown): Failure {
  if (error instanceof RejectedFailure) return error
  const label = platformLabel(platform)
  // 写前验号（/user/account 等）401：仍属「明确未落库」，但必须保留平台归属，
  // 否则 watch 无法定位是哪一家过期（只报中止、不标 expired）。
  if (isAuthFailure(error)) {
    return withCause(
      new AuthRejectedFailure(
        `${label} 写请求尚未发出（零写入，鉴权失效）：${describeError(error)}`,
        authPlatformOf(error) ?? platform,
      ),
      error,
    )
  }
  return withCause(new RejectedFailure(`${label} 写请求尚未发出（零写入）：${describeError(error)}`), error)
}

/**
 * 写请求已发出（已离手）之后的失败分类（I1/I2）：
 * - 平台明确拒绝且未执行（HTTP 4xx、401/403、明确的拒绝业务码）→ RejectedFailure（确定未落库）；
 * - 其余一切（200 {} 残缺包络、未确认成功、5xx、超时、丢响应、空响应、非 JSON）→ UncertainFailure。
 * 绝不允许把「已发出但没确认成功」当成明确未落库：那会让用户手动移出的曲目被重新写回去。
 */
function afterSend(platform: Platform, error: unknown): Failure {
  if (error instanceof RejectedFailure) return error
  const label = platformLabel(platform)
  if (error instanceof AuthFailure) {
    // 写路径的鉴权失效：仍属「明确未落库」，但必须保留平台归属，
    // 让上层只把这一家标为过期，绝不连坐其他平台的方向。
    return withCause(
      new AuthRejectedFailure(
        `${label} 写请求被平台明确拒绝（鉴权失效，请求未被执行）：${describeError(error)}`,
        error.platform ?? platform,
      ),
      error,
    )
  }
  return withCause(
    new UncertainFailure(`${label} 写请求已发出，结果未知（不得记为未落库、不得重发）：${describeError(error)}`),
    error,
  )
}

/**
 * 写响应里的「明确拒绝且未落库」：只认平台显式给出的错误标记或非成功业务码。
 * 200 {} 这类残缺响应没有任何明确拒绝标记，必须返回 null（按结果未知处理）。
 */
function explicitReject(value: unknown, what: string): string | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  if (record.error !== undefined && record.error !== null && record.error !== '') {
    return `${what} 返回 error：${typeof record.error === 'string' ? record.error : JSON.stringify(record.error)}`
  }
  if (record.success === false) return `${what} 返回 success=false`
  const info = record.status_info
  const nested = info !== null && typeof info === 'object' && !Array.isArray(info) ? (info as Record<string, unknown>).status_code : undefined
  for (const code of [record.code, record.status_code, nested]) {
    if (code === undefined || code === null) continue
    if (String(code) !== '0' && String(code) !== '200') return `${what} 被平台明确拒绝（业务码 ${String(code)}）`
  }
  return null
}

/**
 * 写入后的账号复核：此时写请求已经发出，查号失败（401/AuthFailure、包络残缺、网络错误）
 * 与期间切号一样，都只能判为「结果未知」——保持 pending，绝不记为未落库、绝不重发。
 */
async function verifyAfterWrite(platform: Platform, adapter: { account(): Promise<Account> }, expected: ExpectedAccounts | undefined): Promise<void> {
  const label = platformLabel(platform)
  let after: Account
  try {
    after = await adapter.account()
  } catch (error) {
    // 写后查号 401：账本语义不变（仍是「结果未知」），但必须保留 cause 链上的平台归属，
    // 让 engine/watch 能定位并只把这一家标为 expired。
    throw withCause(
      new UncertainFailure(`${label} 写入后复核账号失败（写请求已发出）：${describeError(error)}；写入结果未知，需人工核对`),
      error,
    )
  }
  if (expected && after.id !== expected.targetAccountId) {
    throw new UncertainFailure(`${label} 账号在写入期间切换到 ${after.id}（计划 ${expected.targetAccountId}）：写入结果未知，需人工核对`)
  }
}

const MAX_PAGES = 500

function obj(value: unknown, what: string): Record<string, unknown> {
  check(value !== null && typeof value === 'object' && !Array.isArray(value), `${what} 不是对象，拒绝继续`)
  return value as Record<string, unknown>
}

function arr(value: unknown, what: string): unknown[] {
  check(Array.isArray(value), `${what} 不是数组，拒绝继续`)
  return value
}

/**
 * 包络完整性（三平台统一）：空对象、partial 标记、缺少预期字段一律视为残缺响应，
 * 抛错中止且零写入——绝不把残缺包络当成空列表放行。
 */
function assertComplete(record: Record<string, unknown>, what: string, expected: readonly string[] = []): void {
  check(Object.keys(record).length > 0, `${what} 返回空对象，响应不完整，拒绝继续`)
  check(record.partial === undefined || record.partial === false, `${what} 返回 partial，数据不完整，拒绝继续`)
  if (expected.length > 0) {
    check(
      expected.some((field) => record[field] !== undefined),
      `${what} 缺少预期字段（${expected.join(' / ')}），响应不完整，拒绝继续`,
    )
  }
}

/** 汽水包络：status_code / status_info.status_code 必须缺省或为 0，且没有 error。 */
function sodaEnvelope(value: unknown, what: string, expected: readonly string[] = []): Record<string, unknown> {
  const record = obj(value, what)
  assertComplete(record, what, expected)
  check(record.error === undefined || record.error === null || record.error === '', `${what} 返回 error`)
  check(record.success !== false, `${what} 返回 success=false`)
  const codes = [record.status_code, obj(record.status_info ?? {}, `${what} status_info`).status_code]
  for (const code of codes) {
    if (code === undefined || code === null) continue
    check(String(code) === '0', `${what} 被拒绝（status_code=${String(code)}）`)
  }
  return record
}

/** 网易云包络：api-enhanced 成功码固定 200；partial / more 表示数据不完整。 */
function neteaseEnvelope(value: unknown, what: string, allowMore = false, expected: readonly string[] = []): Record<string, unknown> {
  const record = obj(value, what)
  assertComplete(record, what, expected)
  check(record.error === undefined || record.error === null || record.error === '', `${what} 返回 error`)
  check(record.success !== false, `${what} 返回 success=false`)
  if (!allowMore) check(record.more !== true, `${what} 声明还有更多数据，本次读取不完整`)
  check(record.code === 200, `${what} 被拒绝（code=${String(record.code ?? '空')}）`)
  return record
}

/** QQ 桥包络：不能带 error，success 不能为 false。 */
function qqEnvelope(value: unknown, what: string, expected: readonly string[] = []): Record<string, unknown> {
  const record = obj(value, what)
  assertComplete(record, what, expected)
  check(record.error === undefined || record.error === null || record.error === '', `${what} 返回 error：${String(record.error ?? '')}`)
  check(record.success !== false, `${what} 返回 success=false`)
  return record
}

// ───────────────────────── 曲目解析 ─────────────────────────

function nameList(value: unknown): string {
  if (typeof value === 'string') return value.trim()
  if (!Array.isArray(value)) return ''
  const names: string[] = []
  for (const item of value) {
    if (typeof item === 'string') {
      if (item.trim()) names.push(item.trim())
      continue
    }
    if (item && typeof item === 'object') {
      const name = text((item as Record<string, unknown>).name)
      if (name) names.push(name)
    }
  }
  return names.join(' / ')
}

function durationMs(platform: Platform, raw: Record<string, unknown>): number {
  const int = (value: unknown): number =>
    typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0
  if (platform === 'netease') return int(raw.dt ?? raw.duration)
  if (platform === 'qq') {
    const interval = int(raw.interval)
    if (interval > 0) return interval * 1000
    return int(raw.duration ?? raw.dt)
  }
  // 汽水：官方上报用秒，字段同为 duration；单位未在参考实现中写死，故按量级判断并允许显式指定。
  const value = int(raw.duration ?? raw.dt)
  if (value === 0) return 0
  const unit = process.env.MUSICPILOT_SODA_DURATION_UNIT ?? 'auto'
  if (unit === 'ms') return value
  if (unit === 's') return value * 1000
  return value < 10_000 ? value * 1000 : value
}

/** 解析一条平台曲目。标题缺失直接失败；艺人或时长缺失则留给上层判为「不确定」，绝不写入。 */
export function parseTrack(platform: Platform, value: unknown, what: string): Found {
  const raw = obj(value, what)
  const id = platform === 'qq' ? qqMid(raw.id ?? raw.mid ?? raw.songmid) : numericId(raw.id, `${what} ID`)
  const title = text(raw.name ?? raw.title ?? raw.songname ?? raw.public_title)
  check(title, `${what} 缺少标题，拒绝继续`)
  const artist = nameList(raw.ar ?? raw.artists ?? raw.singer ?? raw.singers ?? raw.artist)
  const albumRaw = raw.al ?? raw.album
  const album = albumRaw && typeof albumRaw === 'object' ? text((albumRaw as Record<string, unknown>).name) : text(albumRaw)
  const track: Track = { id, title, artist, ms: durationMs(platform, raw), album }
  const ref: WriteRef = { id }
  if (platform === 'qq') {
    const numeric = raw.qqId ?? raw.songId
    if (typeof numeric === 'number' && Number.isSafeInteger(numeric) && numeric > 0) ref.qqId = String(numeric)
    else if (typeof numeric === 'string' && /^[1-9][0-9]{0,17}$/.test(numeric)) ref.qqId = numeric
    const songType = raw.songType ?? raw.type
    if (typeof songType === 'number' && Number.isSafeInteger(songType) && songType >= 0) ref.songType = songType
  }
  return { track, ref }
}

// ───────────────────────── 汽水 ─────────────────────────

class SodaAdapter implements Adapter {
  readonly platform = 'soda' as const
  private readonly client: HttpClient
  private readonly searchClient: HttpClient

  constructor(client: HttpClient, searchClient: HttpClient) {
    this.client = client
    this.searchClient = searchClient
  }

  async account(): Promise<Account> {
    const record = sodaEnvelope(await this.client.get('/luna/pc/me'), '汽水账号信息', ['my_info'])
    const info = obj(record.my_info ?? {}, '汽水账号信息 my_info')
    const id = numericId(info.id, '汽水账号 ID')
    return { platform: 'soda', id, name: text(info.nickname) || text(info.public_name) }
  }

  async favorites(): Promise<Snapshot> {
    const before = await this.account()
    const tracks: Track[] = []
    const seen = new Set<string>()
    const cursors = new Set<string>()
    let cursor = ''
    let declaredTotal: number | null = null
    for (let page = 0; page < MAX_PAGES; page += 1) {
      check(!cursors.has(cursor), '汽水收藏分页游标重复，读取中止')
      cursors.add(cursor)
      const record = sodaEnvelope(
        await this.client.get('/luna/pc/user/collection/mixed', {
          user_id: before.id,
          cursor,
          count: 100,
          item_types: ['track'],
        }),
        '汽水「我喜欢」',
        ['mixed_collections', 'total_num', 'total', 'has_more', 'cursor', 'next_cursor'],
      )
      const total = record.total_num ?? record.total
      if (typeof total === 'number' && Number.isSafeInteger(total) && total >= 0) {
        check(declaredTotal === null || declaredTotal === total, '汽水收藏总数在读取期间变化，读取中止')
        declaredTotal = total
      }
      // 空收藏时服务端不带 mixed_collections 字段；只有包络成功才允许当作空列表。
      const items = record.mixed_collections === undefined ? [] : arr(record.mixed_collections, '汽水收藏条目')
      for (const item of items) {
        const entry = obj(item, '汽水收藏条目')
        check(entry.playable && typeof entry.playable === 'object', '汽水收藏出现非单曲条目，读取中止')
        const found = parseTrack('soda', entry.playable, '汽水收藏曲目')
        check(!seen.has(found.track.id), `汽水收藏出现重复曲目 ${found.track.id}，读取中止`)
        seen.add(found.track.id)
        tracks.push(found.track)
      }
      const hasMore = record.has_more
      if (hasMore === false) break
      if (hasMore === undefined || hasMore === null) {
        // 没有 has_more 时，只有本页未满才能断定读完，否则宁可中止也不猜。
        check(items.length < 100, '汽水收藏响应缺少 has_more，无法确认分页完整，读取中止')
        break
      }
      check(hasMore === true, '汽水收藏 has_more 字段异常，读取中止')
      const next = record.cursor ?? record.next_cursor
      check(typeof next === 'string' && next.length > 0, '汽水收藏声明还有更多但没有游标，读取中止')
      cursor = next
      check(page < MAX_PAGES - 1, '汽水收藏分页超过上限，读取中止')
    }
    if (declaredTotal !== null) {
      check(tracks.length === declaredTotal, `汽水收藏条数 ${tracks.length} 与声明总数 ${declaredTotal} 不符，读取中止`)
    }
    const after = await this.account()
    check(after.id === before.id, '读取期间汽水账号发生变化，读取中止')
    return { account: before, tracks }
  }

  async search(title: string, artist: string): Promise<Found[]> {
    const record = sodaEnvelope(
      await this.searchClient.get('/luna/search/track', { q: `${title} ${artist}`.trim(), cursor: 0, count: 20 }),
      '汽水搜索',
      ['result_groups'],
    )
    const groups = arr(record.result_groups, '汽水搜索 result_groups')
    const found: Found[] = []
    const seen = new Set<string>()
    for (const group of groups) {
      const data = arr(obj(group, '汽水搜索分组').data, '汽水搜索分组 data')
      for (const item of data) {
        const entity = obj(obj(item, '汽水搜索条目').entity ?? {}, '汽水搜索条目 entity')
        if (entity.track === undefined) continue
        const parsed = parseTrack('soda', entity.track, '汽水搜索曲目')
        if (seen.has(parsed.track.id)) continue
        seen.add(parsed.track.id)
        found.push(parsed)
      }
    }
    return found
  }

  async add(ref: WriteRef, expected?: ExpectedAccounts): Promise<void> {
    // 发请求前的一切校验（ID 解析、账号复核）：任何失败都是零写入，属于明确未落库。
    let id: string
    try {
      id = numericId(ref.id, '汽水曲目 ID')
      // 计划与写入之间换号必须零写入中止。
      assertAccount('soda', await this.account(), expected, '写入')
    } catch (error) {
      throw notSent('soda', error)
    }
    // 写请求已离手：此后任何失败都可能是「已生效但没确认」，绝不能记为明确未落库。
    try {
      const value = await this.client.post('/luna/pc/me/collection/media', undefined, jsonBody({
        scene: '',
        media: [{ id, type: 'track' }],
      }))
      const reject = explicitReject(value, '汽水写入「我喜欢」')
      if (reject) throw new RejectedFailure(reject)
      sodaEnvelope(value, '汽水写入「我喜欢」')
    } catch (error) {
      throw afterSend('soda', error)
    }
    // 写入后再复核：查号失败或期间换号，结果都不可信，按「结果未知」交人工核对，绝不记为成功、绝不重发。
    await verifyAfterWrite('soda', this, expected)
  }

  async has(ref: WriteRef, expected?: ExpectedAccounts): Promise<boolean> {
    if (expected) assertAccount('soda', await this.account(), expected, '回读')
    const snapshot = await this.favorites()
    return snapshot.tracks.some((track) => track.id === ref.id)
  }
}

// ───────────────────────── 网易云 ─────────────────────────

/** 「喜欢的音乐」歌单在 /user/playlist 里的 specialType。 */
const LIKED_PLAYLIST_SPECIAL_TYPE = 5
/** /user/playlist 每页条数。 */
const USER_PLAYLIST_PAGE = 50
/** /playlist/track/all 每页条数（桥按 offset/limit 切片，默认 1000，这里取更保守的 500）。 */
const PLAYLIST_TRACK_PAGE = 500

/** 上一次发出的防缓存 timestamp（模块级：并发请求共享，保证严格递增、互不重复）。 */
let lastFreshTimestamp = 0

/**
 * 防缓存 timestamp：必须严格唯一——同毫秒内的并发请求会拿到相同的 Date.now()，
 * 相同 URL 会命中桥的同一份 apicache 缓存，等于没防缓存。这里取 max(当前毫秒, 上次 + 1)，
 * 并发 64 次也保证每个 timestamp 都不重复。
 */
function freshTimestamp(): number {
  lastFreshTimestamp = Math.max(Date.now(), lastFreshTimestamp + 1)
  return lastFreshTimestamp
}

class NeteaseAdapter implements Adapter {
  readonly platform = 'netease' as const
  private readonly client: HttpClient
  private readonly cookie: string

  constructor(client: HttpClient, cookie: string) {
    this.client = client
    this.cookie = cookie
  }

  async account(): Promise<Account> {
    const record = neteaseEnvelope(await this.client.get('/user/account'), '网易云账号信息', false, ['account', 'profile'])
    const account = obj(record.account ?? {}, '网易云账号信息 account')
    const profile = obj(record.profile ?? {}, '网易云账号信息 profile')
    return { platform: 'netease', id: numericId(account.id, '网易云账号 ID'), name: text(profile.nickname) }
  }

  /**
   * 防缓存读：本地 api-enhanced 桥对所有 200 响应挂了 2 分钟 apicache（server.js），
   * 缓存键是 hostname + 完整 URL + cookies——同一 URL 复读必然拿到同一份旧 body，
   * 于是写入后立刻回读「我喜欢」会读到写入前的列表（实测写入已进歌单、/likelist 仍滞后）。
   * 唯一 timestamp 参数让缓存键每次都不同，x-apicache-force-fetch 头让桥直接绕过缓存。
   */
  private freshGet(path: string, query: Query): Promise<unknown> {
    return this.client.get(path, { ...query, timestamp: freshTimestamp() }, { 'x-apicache-force-fetch': 'true' })
  }

  /** /likelist 的 ID 列表（防缓存读；残缺包络一律抛 Failure，绝不返回空列表）。 */
  private async likelistIds(uid: string, what: string): Promise<string[]> {
    const list = neteaseEnvelope(await this.freshGet('/likelist', { uid }), what, false, ['ids'])
    const ids = arr(list.ids, `${what} ID 列表`).map((value) => numericId(value, '网易云曲目 ID'))
    check(new Set(ids).size === ids.length, `${what} 出现重复曲目，读取中止`)
    return ids
  }

  /**
   * 「喜欢的音乐」歌单（/user/playlist 里 specialType=5 的那条）的全部曲目 ID，防缓存读。
   * /likelist 查无时用它交叉确认：写入已生效但 /likelist 尚未刷新时，歌单往往已经能看到。
   * 严格 fail-closed：partial、缺字段、找不到歌单、歌单缺所属账号 ID、歌单不属于当前账号、
   * 分页没有前进（整页都是已读过的曲目）、空页却声明还有更多、401/503 一律抛 Failure（调用方零写入），
   * 绝不当作空列表或「查无」。
   * 注意：/user/playlist 声明的 trackCount 不能当完整性判据——真机实测声明 559 首而
   * /playlist/track/all 实际只返回 551 首（部分曲目不可见），拿它卡条数会让真实读取全部中止。
   * 完整性靠「读到空页才算读完 + 整页无新曲目即中止」保证（真机已验证 offset 越界回 200 + songs: []）。
   */
  private async likedPlaylistIds(uid: string): Promise<string[]> {
    let playlistId: string | undefined
    for (let offset = 0; offset < MAX_PAGES * USER_PLAYLIST_PAGE; offset += USER_PLAYLIST_PAGE) {
      const record = neteaseEnvelope(
        await this.freshGet('/user/playlist', { uid, limit: USER_PLAYLIST_PAGE, offset }),
        '网易云用户歌单',
        true,
        ['playlist'],
      )
      const page = arr(record.playlist, '网易云用户歌单 playlist')
      for (const item of page) {
        const entry = obj(item, '网易云用户歌单条目')
        if (Number(entry.specialType) !== LIKED_PLAYLIST_SPECIAL_TYPE) continue
        // 归属校验不许跳过：userId（或 creator.userId）缺失就中止，绝不把「没校验」当成「校验通过」。
        const creator = entry.creator === undefined || entry.creator === null ? undefined : obj(entry.creator, '网易云用户歌单条目 creator')
        const owner = entry.userId ?? creator?.userId
        check(owner !== undefined && owner !== null, '网易云「喜欢的音乐」歌单缺少所属账号 ID（userId），无法确认归属，读取中止')
        check(numericId(owner, '网易云歌单所属账号 ID') === uid, '网易云「喜欢的音乐」歌单不属于当前账号，读取中止')
        playlistId = numericId(entry.id, '网易云歌单 ID')
        break
      }
      if (playlistId !== undefined || record.more !== true) break
      check(page.length > 0, '网易云用户歌单分页返回空页却声明还有更多，读取中止')
    }
    check(playlistId !== undefined, '网易云用户歌单里找不到「喜欢的音乐」（specialType=5），读取中止')

    const ids: string[] = []
    const seen = new Set<string>()
    let offset = 0
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const record = neteaseEnvelope(
        await this.freshGet('/playlist/track/all', { id: playlistId, limit: PLAYLIST_TRACK_PAGE, offset }),
        '网易云「喜欢的音乐」歌单曲目',
        true,
        ['songs'],
      )
      const songs = arr(record.songs, '网易云「喜欢的音乐」歌单曲目 songs')
      // 读到空页才算读完：不把「短页」当结尾，避免服务端/代理压小页长时静默截断。
      // 但空页却声明 more=true 属于分页不前进/截断异常，必须中止（真机空页不带 more）。
      if (songs.length === 0) {
        check(record.more !== true, '网易云「喜欢的音乐」歌单分页返回空页却声明还有更多，读取中止')
        break
      }
      let added = 0
      for (const song of songs) {
        const id = numericId(obj(song, '网易云「喜欢的音乐」歌单曲目').id, '网易云曲目 ID')
        if (seen.has(id)) continue
        seen.add(id)
        ids.push(id)
        added += 1
      }
      // 按实际返回条数前进：服务端把页长压得比请求小时也不会漏读。
      offset += songs.length
      // 整页都是已读过的曲目 = 分页没有前进（重复页），继续读只会空转，立即中止。
      check(added > 0, '网易云「喜欢的音乐」歌单分页没有前进（重复页），读取中止')
      check(page < MAX_PAGES - 1, '网易云「喜欢的音乐」歌单分页超过上限，读取中止')
    }
    return ids
  }

  async favorites(): Promise<Snapshot> {
    const before = await this.account()
    const ids = await this.likelistIds(before.id, '网易云「我喜欢」')
    // /likelist 写入后可能滞后：用「喜欢的音乐」歌单交叉确认，取并集（去重）。
    // 歌单读取失败一律抛 Failure（零写入），绝不把残缺响应当成空列表。
    const unique = new Set(ids)
    for (const id of await this.likedPlaylistIds(before.id)) {
      if (unique.has(id)) continue
      unique.add(id)
      ids.push(id)
    }
    const tracks: Track[] = []
    for (let offset = 0; offset < ids.length; offset += 100) {
      const batch = new Set(ids.slice(offset, offset + 100))
      const detail = neteaseEnvelope(await this.client.get('/song/detail', { ids: [...batch].join(',') }), '网易云曲目详情', false, ['songs'])
      const songs = arr(detail.songs, '网易云曲目详情 songs')
      for (const song of songs) {
        const parsed = parseTrack('netease', song, '网易云曲目')
        check(batch.delete(parsed.track.id), `网易云曲目详情返回了未请求的曲目 ${parsed.track.id}，读取中止`)
        tracks.push(parsed.track)
      }
      check(batch.size === 0, '网易云曲目详情缺少曲目，读取中止')
    }
    check(tracks.length === ids.length, '网易云「我喜欢」条数与 ID 列表不符，读取中止')
    const after = await this.account()
    check(after.id === before.id, '读取期间网易云账号发生变化，读取中止')
    return { account: before, tracks }
  }

  async search(title: string, artist: string): Promise<Found[]> {
    const record = neteaseEnvelope(
      await this.client.get('/cloudsearch', { keywords: `${title} ${artist}`.trim(), type: 1, limit: 10, offset: 0 }),
      '网易云搜索',
      true,
      ['result'],
    )
    const result = obj(record.result ?? {}, '网易云搜索 result')
    const songs = arr(result.songs, '网易云搜索 songs')
    const found: Found[] = []
    const seen = new Set<string>()
    for (const song of songs) {
      const parsed = parseTrack('netease', song, '网易云搜索曲目')
      if (seen.has(parsed.track.id)) continue
      seen.add(parsed.track.id)
      found.push(parsed)
    }
    return found
  }

  async add(ref: WriteRef, expected?: ExpectedAccounts): Promise<void> {
    // 发请求前的一切校验（ID 解析、账号复核）：任何失败都是零写入，属于明确未落库。
    let id: string
    let csrf: string | undefined
    try {
      id = numericId(ref.id, '网易云曲目 ID')
      csrf = /(?:^|;\s*)__csrf=([^;\s]+)/.exec(this.cookie)?.[1]
      // 计划与写入之间换号必须零写入中止。
      assertAccount('netease', await this.account(), expected, '写入')
    } catch (error) {
      throw notSent('netease', error)
    }
    // 写请求已离手：此后任何失败都可能是「已生效但没确认」，绝不能记为明确未落库。
    try {
      const value = await this.client.post('/like', { id, like: 'true', timestamp: Date.now(), ...(csrf ? { csrf_token: csrf } : {}) })
      const reject = explicitReject(value, '网易云写入「我喜欢」')
      if (reject) throw new RejectedFailure(reject)
      neteaseEnvelope(value, '网易云写入「我喜欢」')
    } catch (error) {
      throw afterSend('netease', error)
    }
    // 写入后再复核：查号失败或期间换号，结果都不可信，按「结果未知」交人工核对，绝不记为成功、绝不重发。
    await verifyAfterWrite('netease', this, expected)
  }

  async has(ref: WriteRef, expected?: ExpectedAccounts): Promise<boolean> {
    const account = await this.account()
    assertAccount('netease', account, expected, '回读')
    const ids = await this.likelistIds(account.id, '网易云「我喜欢」回读')
    if (ids.some((id) => id === ref.id)) return true
    // /likelist 查无：可能只是列表滞后，用「喜欢的音乐」歌单交叉确认；
    // 歌单也查无才算不在库，读取失败一律抛 Failure（绝不当作查无）。
    return (await this.likedPlaylistIds(account.id)).some((id) => id === ref.id)
  }
}

// ───────────────────────── QQ ─────────────────────────

class QqAdapter implements Adapter {
  readonly platform = 'qq' as const
  private readonly client: HttpClient
  private readonly musicCookie: string

  constructor(client: HttpClient, musicCookie: string) {
    this.client = client
    this.musicCookie = musicCookie
  }

  /** 桥重启后会话丢失时，用已保存的音乐 Cookie 重新写入票据；账号不一致则拒绝。 */
  private async ensureBridge(expectedId?: string): Promise<void> {
    const status = qqEnvelope(await this.client.get('/api/qq/login/status'), 'QQ 登录状态', ['loggedIn', 'userId'])
    if (status.loggedIn === true) {
      if (expectedId !== undefined) check(String(status.userId) === expectedId, 'QQ 桥当前账号与本地会话账号不一致，拒绝继续')
      return
    }
    check(this.musicCookie.trim().length > 0, 'QQ 尚未登录，请先执行：npm run cli -- login qq')
    const result = qqEnvelope(
      await this.client.post('/api/qq/login/cookie', undefined, jsonBody({ cookie: this.musicCookie })),
      'QQ 桥写入登录票据',
      ['loggedIn'],
    )
    check(result.loggedIn !== false, 'QQ 桥拒绝登录票据')
    const after = qqEnvelope(await this.client.get('/api/qq/login/status'), 'QQ 登录状态', ['loggedIn', 'userId'])
    check(after.loggedIn === true, 'QQ 桥写入票据后仍未登录，请重新扫码')
    if (expectedId !== undefined) check(String(after.userId) === expectedId, 'QQ 桥当前账号与本地会话账号不一致，拒绝继续')
  }

  async account(): Promise<Account> {
    await this.ensureBridge()
    const status = qqEnvelope(await this.client.get('/api/qq/login/status'), 'QQ 登录状态', ['loggedIn', 'userId'])
    check(status.loggedIn === true, '请先登录 QQ 音乐')
    const id = String(status.userId ?? '')
    check(/^[1-9][0-9]{0,19}$/.test(id), 'QQ 账号 ID 不合法')
    return { platform: 'qq', id, name: text(status.nickname) }
  }

  async favorites(): Promise<Snapshot> {
    const before = await this.account()
    const liked = 'qq-liked:201'
    const record = qqEnvelope(await this.client.get('/api/qq/playlist/tracks', { id: liked }), 'QQ「我喜欢」', ['trackIds', 'tracks', 'playlist'])
    check(record.loggedIn === true, 'QQ 登录已失效，请重新扫码')
    const playlist = obj(record.playlist ?? {}, 'QQ「我喜欢」 playlist')
    check(playlist.id === liked, 'QQ 返回的歌单不是系统「我喜欢」')
    const trackIds = arr(record.trackIds, 'QQ「我喜欢」 trackIds').map((value) => qqMid(value))
    const rawTracks = arr(record.tracks, 'QQ「我喜欢」 tracks')
    const total = playlist.trackCount
    check(typeof total === 'number' && Number.isSafeInteger(total) && total >= 0, 'QQ「我喜欢」缺少曲目总数')
    const ids = new Set(trackIds)
    check(ids.size === trackIds.length, 'QQ「我喜欢」 trackIds 出现重复，读取中止')
    check(ids.size === total && rawTracks.length === total, `QQ「我喜欢」条数不一致（声明 ${total} / ID ${ids.size} / 曲目 ${rawTracks.length}），读取中止`)
    const tracks: Track[] = []
    for (const raw of rawTracks) {
      const parsed = parseTrack('qq', raw, 'QQ「我喜欢」曲目')
      check(ids.delete(parsed.track.id), `QQ「我喜欢」曲目 ${parsed.track.id} 不在 ID 列表中，读取中止`)
      tracks.push(parsed.track)
    }
    check(ids.size === 0, 'QQ「我喜欢」ID 列表未完全覆盖，读取中止')
    const after = await this.account()
    check(after.id === before.id, '读取期间 QQ 账号发生变化，读取中止')
    return { account: before, tracks }
  }

  async search(title: string, artist: string): Promise<Found[]> {
    const record = qqEnvelope(
      await this.client.get('/api/qq/search', { keywords: `${title} ${artist}`.trim(), limit: 10 }),
      'QQ 搜索',
      ['songs'],
    )
    const songs = arr(record.songs, 'QQ 搜索 songs')
    const found: Found[] = []
    const seen = new Set<string>()
    for (const song of songs) {
      const parsed = parseTrack('qq', song, 'QQ 搜索曲目')
      if (seen.has(parsed.track.id)) continue
      seen.add(parsed.track.id)
      found.push(parsed)
    }
    return found
  }

  async add(ref: WriteRef, expected?: ExpectedAccounts): Promise<void> {
    // 1) 发请求前的一切校验（ID 解析、账号复核、会话票据）：任何失败都是零写入，属于明确未落库。
    let id: string
    let accountToken: string
    let again: Account
    try {
      id = qqMid(ref.id)
      // 计划阶段认定的目标账号必须一路透传。
      const account = await this.account()
      assertAccount('qq', account, expected, '写入')
      const session = qqEnvelope(await this.client.get('/api/qq/playback/session'), 'QQ 播放会话', ['accountToken'])
      accountToken = text(session.accountToken)
      check(accountToken.length > 0, 'QQ 桥未提供 accountToken，写入已拒绝')
      // 2) 取到会话票据之后、真正发写请求之前再复核一次：
      //    桥在这两步之间切号时，写入会落到错误账号，必须零写入中止。
      again = await this.account()
      assertAccount('qq', again, expected, '写入')
    } catch (error) {
      throw notSent('qq', error)
    }
    // 3) 写请求已离手：此后任何失败都可能是「已生效但没确认」，绝不能记为明确未落库。
    try {
      const value = await this.client.post('/api/qq/song/like', undefined, jsonBody({
        accountId: again.id,
        accountToken,
        like: true,
        track: {
          source: 'qq',
          id,
          ...(ref.qqId ? { qqId: ref.qqId } : {}),
          ...(ref.songType !== undefined ? { songType: ref.songType } : {}),
        },
      }))
      const reject = explicitReject(value, 'QQ 写入「我喜欢」')
      if (reject) throw new RejectedFailure(reject)
      const result = qqEnvelope(value, 'QQ 写入「我喜欢」', ['success', 'liked'])
      check(result.success === true && result.liked === true, 'QQ 桥未确认收藏成功')
    } catch (error) {
      throw afterSend('qq', error)
    }
    // 4) 写入后再复核：查号失败（401/AuthFailure、包络残缺）或期间切号，结果都不可信，
    //    按「结果未知」交人工核对，绝不记为成功、绝不重发。
    await verifyAfterWrite('qq', this, expected)
  }

  async has(ref: WriteRef, expected?: ExpectedAccounts): Promise<boolean> {
    const id = qqMid(ref.id)
    if (expected) assertAccount('qq', await this.account(), expected, '回读')
    const result = qqEnvelope(
      await this.client.post('/api/qq/song/like/check', undefined, jsonBody({ ids: [id] })),
      'QQ 收藏状态回读',
      ['liked'],
    )
    const liked = obj(result.liked ?? {}, 'QQ 收藏状态回读 liked')
    check(typeof liked[id] === 'boolean', 'QQ 收藏状态回读缺少该曲目的布尔结果')
    return liked[id] as boolean
  }
}

// ───────────────────────── 工厂 ─────────────────────────

export type SessionMaterial = { cookie: string; bridgeCookie?: string }

export function adapterFor(platform: Platform, session: SessionMaterial): Adapter {
  if (platform === 'soda') return new SodaAdapter(sodaClient(session.cookie), sodaSearchClient(session.cookie))
  if (platform === 'netease') return new NeteaseAdapter(neteaseClient(session.cookie), session.cookie)
  // QQ 的桥会话与音乐 Cookie 分开保存：桥负责票据，音乐 Cookie 用于桥重启后恢复。
  return new QqAdapter(qqClient(session.bridgeCookie ?? '', new Map<string, string>()), session.cookie)
}

export { AuthFailure, AuthRejectedFailure, RejectedFailure, UncertainFailure, authPlatformOf, isAuthFailure }

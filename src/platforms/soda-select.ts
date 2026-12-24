// 汽水「我喜欢」来源判定（cn.1 缺陷 #1 的修复点）。
// 硬规则：绝不凭歌单名或 is_favorite 自动选中疑似自建歌单；
// 系统判据不成立且没有人工确认记录时，一律拒绝并零写入。
import type { HttpClient } from './httpc.ts'
import { Failure, check, numericId, text, type Platform, type Track } from '../core/core.ts'
import { loadJson, saveJson, scopeOf, selectionFile, withScopeLock } from '../core/store.ts'
import { parseTrack, type Account } from './adapters.ts'

export type SodaSelection =
  | { kind: 'system'; label: string }
  | { kind: 'playlist'; id: string; name: string; confirmedAt: number }

export type PlaylistCandidate = {
  id: string
  name: string
  ownerId: string
  trackCount: number | null
  /** 命中「疑似自建的我喜欢」判据时为 true；这类歌单永远不会被自动选中。 */
  suspect: boolean
  reasons: string[]
}

type StoredSelection = {
  platform: Platform
  accountId: string
  kind: 'system' | 'playlist'
  playlistId?: string
  name?: string
  confirmedAt: number
  /** 人工确认时看到的歌单身份指纹；身份变化必须重新确认。 */
  fingerprint?: string
}

const SUSPECT_NAME = /(我喜欢的?|我的喜欢|我最爱|最爱|收藏夹|favorite|liked)/i

export function suspectReasons(name: string, isFavorite: unknown): string[] {
  const reasons: string[] = []
  if (name && SUSPECT_NAME.test(name)) reasons.push('歌单名称疑似「我喜欢」')
  if (isFavorite === true) reasons.push('歌单带有 is_favorite=true 标记')
  return reasons
}

function sodaEnvelopeOk(record: Record<string, unknown>): boolean {
  if (record.error !== undefined && record.error !== null && record.error !== '') return false
  if (record.success === false) return false
  for (const code of [record.status_code, (record.status_info as Record<string, unknown> | undefined)?.status_code]) {
    if (code === undefined || code === null) continue
    if (String(code) !== '0') return false
  }
  return true
}

/** 读取本人歌单列表（只读）。分页不完整即抛 Failure。 */
export async function listSodaPlaylists(client: HttpClient, account: Account): Promise<PlaylistCandidate[]> {
  const found = new Map<string, PlaylistCandidate>()
  const cursors = new Set<string>()
  let cursor = ''
  for (let page = 0; page < 200; page += 1) {
    check(!cursors.has(cursor), '汽水歌单分页游标重复，读取中止')
    cursors.add(cursor)
    const payload = await client.get('/luna/pc/user/playlist', { user_id: account.id, cursor, count: 100 })
    check(payload && typeof payload === 'object' && !Array.isArray(payload), '汽水歌单响应不是对象')
    const record = payload as Record<string, unknown>
    check(sodaEnvelopeOk(record), '汽水歌单请求被拒绝')
    check(record.playlists === undefined || Array.isArray(record.playlists), '汽水歌单 playlists 字段异常')
    for (const item of (record.playlists as unknown[] | undefined) ?? []) {
      check(item && typeof item === 'object', '汽水歌单条目异常')
      const raw = item as Record<string, unknown>
      const id = numericId(raw.id, '汽水歌单 ID')
      const owner = raw.owner && typeof raw.owner === 'object' ? (raw.owner as Record<string, unknown>) : {}
      const ownerId = text(owner.id) || text(raw.user_id)
      const name = text(raw.title) || text(raw.public_title) || text(raw.name)
      const count = raw.resource_cnt && typeof raw.resource_cnt === 'object'
        ? (raw.resource_cnt as Record<string, unknown>).track_cnt
        : raw.count_tracks
      const trackCount = typeof count === 'number' && Number.isSafeInteger(count) && count >= 0 ? count : null
      const reasons = suspectReasons(name, raw.is_favorite)
      found.set(id, { id, name, ownerId, trackCount, suspect: reasons.length > 0, reasons })
    }
    const hasMore = record.has_more
    if (hasMore === false) break
    if (hasMore === undefined || hasMore === null) {
      const total = record.total_num
      if (typeof total === 'number' && Number.isSafeInteger(total)) {
        check(found.size === total, `汽水歌单条数 ${found.size} 与声明总数 ${total} 不符，读取中止`)
        break
      }
      check(((record.playlists as unknown[] | undefined) ?? []).length < 100, '汽水歌单响应缺少 has_more，无法确认分页完整，读取中止')
      break
    }
    check(hasMore === true, '汽水歌单 has_more 字段异常，读取中止')
    const next = record.cursor ?? record.next_cursor
    check(typeof next === 'string' && next.length > 0, '汽水歌单声明还有更多但没有游标，读取中止')
    cursor = next
  }
  // 只保留本人创建的歌单：别人的同名歌单永远不进入候选。
  return [...found.values()].filter((item) => item.ownerId === account.id)
}

export function fingerprintOf(candidate: PlaylistCandidate): string {
  return `${candidate.id}|${candidate.ownerId}|${candidate.name}`
}

export function loadSodaSelection(accountId: string): StoredSelection | null {
  const stored = loadJson<StoredSelection>(selectionFile())
  if (!stored) return null
  if (stored.platform !== 'soda' || stored.accountId !== accountId) return null
  return stored
}

/**
 * 落盘人工确认记录：整本读—改—写必须持锁（AGENTS.md 规则 3：所有状态文件落盘均持锁）。
 * 锁键只取选单本身，不与任何同步作用域嵌套，调用方不得在持锁时再取别的锁。
 */
export async function saveSodaSelection(
  account: Account,
  selection: SodaSelection,
  fingerprint?: string,
): Promise<StoredSelection> {
  const record: StoredSelection = {
    platform: 'soda',
    accountId: account.id,
    kind: selection.kind,
    ...(selection.kind === 'playlist' ? { playlistId: selection.id, name: selection.name, fingerprint } : {}),
    confirmedAt: Date.now(),
  }
  return withScopeLock(scopeOf(['soda-selection']), async () => {
    saveJson(selectionFile(), record)
    return record
  })
}

/** 清除人工确认记录：同样持锁落盘（0600 原子写）。 */
export async function clearSodaSelection(): Promise<void> {
  await withScopeLock(scopeOf(['soda-selection']), async () => {
    saveJson(selectionFile(), null)
  })
}

/**
 * 系统判据探测结果。
 *   ok      系统「我喜欢」收藏接口可用且包络完整。
 *   absent  探测正常完成，且平台用明确业务码表示「无系统收藏」——只有这种情况才允许回退人工确认歌单。
 *   fatal   鉴权失败（401/403）、网络/协议异常、5xx、空响应体、非 JSON、空对象、partial 等：
 *           结果不可信，必须中止且零写入，绝不静默回退旧选择。
 */
export type SodaProbe =
  | { ok: true; status: 'ok'; reason: string }
  | { ok: false; status: 'absent' | 'fatal'; reason: string }

/** 平台明确表示「没有系统收藏」的业务码（其余拒绝码一律按接口失败处理）。 */
const SYSTEM_ABSENT_CODES = new Set(['1001'])

function statusCodes(record: Record<string, unknown>): string[] {
  const info = record.status_info as Record<string, unknown> | undefined
  return [record.status_code, info?.status_code]
    .filter((code) => code !== undefined && code !== null)
    .map((code) => String(code))
}

/** 探测正常完成、且所有业务码都明确表示「无系统收藏」。 */
function isSystemAbsent(record: Record<string, unknown>): boolean {
  const codes = statusCodes(record)
  return codes.length > 0 && codes.every((code) => SYSTEM_ABSENT_CODES.has(code))
}

/** 系统判据探测：系统「我喜欢」收藏接口可用且包络成功；任何异常结构一律 fatal。 */
export async function probeSodaSystemFavorites(client: HttpClient, account: Account): Promise<SodaProbe> {
  let payload: unknown
  try {
    payload = await client.get('/luna/pc/user/collection/mixed', {
      user_id: account.id,
      cursor: '',
      count: 1,
      item_types: ['track'],
    })
  } catch (error) {
    // 401/403 鉴权失败、网络中断、5xx、空响应体、非 JSON：全部按「接口失败」中止，绝不回退旧选择。
    return { ok: false, status: 'fatal', reason: error instanceof Error ? error.message : String(error) }
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, status: 'fatal', reason: '系统收藏接口返回的不是对象' }
  }
  const record = payload as Record<string, unknown>
  if (Object.keys(record).length === 0) {
    return { ok: false, status: 'fatal', reason: '系统收藏接口返回空对象，响应不完整' }
  }
  if (record.partial !== undefined && record.partial !== false) {
    return { ok: false, status: 'fatal', reason: '系统收藏接口返回 partial，响应不完整' }
  }
  if (record.mixed_collections !== undefined && !Array.isArray(record.mixed_collections)) {
    return { ok: false, status: 'fatal', reason: '系统收藏接口 mixed_collections 字段异常' }
  }
  if (!sodaEnvelopeOk(record)) {
    const reason = `系统收藏接口被拒绝（status_code=${String(record.status_code ?? '空')}）`
    return isSystemAbsent(record) ? { ok: false, status: 'absent', reason } : { ok: false, status: 'fatal', reason }
  }
  return { ok: true, status: 'ok', reason: '' }
}

export const SELECT_REFUSAL = [
  '未确认汽水「我喜欢」来源，已零写入中止。',
  '系统判据不可用时，本工具绝不凭歌单名或 is_favorite 自动选中疑似自建歌单。',
  '请二选一后重试：',
  '  1) 确认使用系统「我喜欢」：npm run cli -- select soda --confirm-system',
  '  2) 人工核对某个本人歌单后确认：npm run cli -- select soda --playlist <歌单ID> --confirm',
].join('\n')

/**
 * 解析汽水来源。系统判据成立即用系统收藏；否则必须有仍然有效的人工确认记录。
 * 两者都不成立时抛 Failure（调用方零写入中止），绝不自动挑歌单。
 */
export async function resolveSodaSelection(client: HttpClient, account: Account): Promise<SodaSelection> {
  const probe = await probeSodaSystemFavorites(client, account)
  if (probe.ok) return { kind: 'system', label: '系统「我喜欢」收藏' }
  // 探测失败（鉴权失效、网络/协议异常、空响应、残缺包络）一律中止：绝不静默回退旧选择。
  if (probe.status === 'fatal') {
    throw new Failure(`${SELECT_REFUSAL}\n系统「我喜欢」探测失败，必须中止（零写入，不回退旧选择）：${probe.reason}`)
  }
  // 只有探测正常完成、且平台明确表示「无系统收藏」时，才允许使用此前经指纹校验通过的人工确认歌单。
  const stored = loadSodaSelection(account.id)
  if (stored && stored.kind === 'playlist' && stored.playlistId) {
    const candidates = await listSodaPlaylists(client, account)
    const candidate = candidates.find((item) => item.id === stored.playlistId)
    check(candidate, `已确认的汽水歌单 ${stored.playlistId} 不在本人歌单中，拒绝继续（零写入）`)
    check(
      !stored.fingerprint || stored.fingerprint === fingerprintOf(candidate),
      `已确认的汽水歌单 ${stored.playlistId} 身份发生变化（名称或归属变了），必须重新确认（零写入）`,
    )
    return { kind: 'playlist', id: candidate.id, name: candidate.name, confirmedAt: stored.confirmedAt }
  }
  throw new Failure(`${SELECT_REFUSAL}\n系统判据失败原因：${probe.reason}`)
}

/** 人工确认某个本人歌单。疑似自建「我喜欢」的必须显式带上 --i-verified。 */
export async function confirmSodaPlaylist(
  client: HttpClient,
  account: Account,
  playlistId: string,
  options: { verified: boolean },
): Promise<SodaSelection> {
  const candidates = await listSodaPlaylists(client, account)
  const candidate = candidates.find((item) => item.id === playlistId)
  check(candidate, `歌单 ${playlistId} 不在本人歌单中，拒绝确认`)
  if (candidate.suspect) {
    check(options.verified, `歌单「${candidate.name}」命中疑似自建判据（${candidate.reasons.join('；')}）。若你已人工核对它确实是你的「我喜欢」，请加 --i-verified 重新确认。`)
  }
  const selection: SodaSelection = { kind: 'playlist', id: candidate.id, name: candidate.name, confirmedAt: Date.now() }
  await saveSodaSelection(account, selection, fingerprintOf(candidate))
  return selection
}

export function selectionLabel(selection: SodaSelection): string {
  return selection.kind === 'system' ? selection.label : `人工确认歌单「${selection.name}」（${selection.id}）`
}

/** 选单在账本作用域里的稳定标识：系统收藏与人工确认歌单必须落在不同作用域。 */
export function selectionKey(selection: SodaSelection): string {
  return selection.kind === 'system' ? 'system' : `playlist:${selection.id}`
}

/**
 * 读取人工确认歌单的全部曲目（只读）。
 * 只在系统判据不可用、且用户已显式确认该歌单时才会走到这里；
 * 任何残缺响应、归属不符或分页不完整都抛 Failure，调用方零写入中止。
 */
export async function readSodaPlaylistTracks(client: HttpClient, account: Account, playlistId: string): Promise<Track[]> {
  const tracks: Track[] = []
  const seen = new Set<string>()
  const cursors = new Set<string>()
  let declaredTotal: number | null = null
  let cursor = ''
  for (let page = 0; page < 200; page += 1) {
    check(!cursors.has(cursor), '汽水歌单曲目分页游标重复，读取中止')
    cursors.add(cursor)
    const payload = await client.get('/luna/pc/playlist/detail', { playlist_id: playlistId, cursor, count: 100 })
    check(payload && typeof payload === 'object' && !Array.isArray(payload), '汽水歌单详情响应不是对象')
    const record = payload as Record<string, unknown>
    check(sodaEnvelopeOk(record), '汽水歌单详情请求被拒绝')
    const playlist = record.playlist && typeof record.playlist === 'object' ? (record.playlist as Record<string, unknown>) : record
    const owner = playlist.owner && typeof playlist.owner === 'object' ? (playlist.owner as Record<string, unknown>) : {}
    const ownerId = text(owner.id) || text(playlist.user_id)
    check(ownerId === account.id, `歌单 ${playlistId} 不属于当前账号，拒绝读取（零写入）`)
    const list = playlist.track_list ?? playlist.tracks ?? playlist.songs ?? record.track_list
    check(list === undefined || Array.isArray(list), '汽水歌单曲目字段异常，读取中止')
    const total = record.total_num ?? playlist.track_count ?? playlist.count_tracks
    if (typeof total === 'number' && Number.isSafeInteger(total) && total >= 0) {
      check(declaredTotal === null || declaredTotal === total, '汽水歌单曲目总数在读取期间变化，读取中止')
      declaredTotal = total
    }
    const items = (list as unknown[] | undefined) ?? []
    for (const item of items) {
      const parsed = parseTrack('soda', item, '汽水歌单曲目')
      check(!seen.has(parsed.track.id), `汽水歌单出现重复曲目 ${parsed.track.id}，读取中止`)
      seen.add(parsed.track.id)
      tracks.push(parsed.track)
    }
    const hasMore = record.has_more ?? playlist.has_more
    if (hasMore === false || hasMore === undefined || hasMore === null) {
      if (hasMore === undefined || hasMore === null) {
        check(items.length < 100, '汽水歌单详情缺少 has_more，无法确认分页完整，读取中止')
      }
      break
    }
    check(hasMore === true, '汽水歌单详情 has_more 字段异常，读取中止')
    const next = record.cursor ?? record.next_cursor ?? playlist.cursor
    check(typeof next === 'string' && next.length > 0, '汽水歌单详情声明还有更多但没有游标，读取中止')
    cursor = next
  }
  if (declaredTotal !== null) {
    check(tracks.length === declaredTotal, `汽水歌单曲目条数 ${tracks.length} 与声明总数 ${declaredTotal} 不符，读取中止`)
  }
  return tracks
}

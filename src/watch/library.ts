// 统一本地用户喜欢库：state/library.json（0600，原子 rename 落盘）。
// 以「用户」为中心而不是以「平台」为中心：同一首录音在三个平台上的记录归到同一条曲目下，
// 便于回答「这首我在哪些平台有、哪个平台还没铺开、哪个平台被抑制了」。
// 这里只做本地记录与合并，绝不向任何平台发请求；写入平台的动作仍只由 engine.ts 负责。
import { Failure, PLATFORMS, artistKeys, check, isPlatform, norm, type Platform, type Track } from '../core/core.ts'
import { loadJson, saveJson, statePath, withScopeLock } from '../core/store.ts'
import type { Plan, SyncReport } from '../core/engine.ts'

/** 各平台记录的状态：只描述「本地已知的事实」，不代表平台侧一定如此。 */
export type LibraryStatus =
  /** 该平台「我喜欢」里现在就有这首（本次读过快照或回读确认）。 */
  | 'present'
  /** 本工具已向该平台写入并确认。 */
  | 'synced'
  /** 写入后平台列表暂时查不到，处于缓存观察期：不补写、不抑制。 */
  | 'checking'
  /** 曾同步过但已被用户手动移出：不再补写。 */
  | 'suppressed'
  /** 上次写入结果未知，必须先回读确认。 */
  | 'pending'
  /** 存在歧义或信息不足，需要人工判断；绝不写入。 */
  | 'uncertain'

export const LIBRARY_STATUSES: readonly LibraryStatus[] = ['present', 'synced', 'checking', 'suppressed', 'pending', 'uncertain']

export type LibraryPlatformRecord = {
  platform: Platform
  trackId: string
  /**
   * 这条记录属于哪个账号（平台账号 ID）。
   * 覆盖判断按「平台 + 账号」维度：换账号后旧账号的记录不能算作新账号已覆盖，否则会漏补。
   * 老版本落盘、无法得知账号的记录为 undefined（按「已覆盖」保守处理，绝不盲目重写）。
   */
  accountId?: string
  title: string
  artist: string
  album: string
  ms: number
  status: LibraryStatus
  updatedAt: number
}

export type LibraryDirection = {
  from: Platform
  to: Platform
  scope: string
  sourceId: string
  status: 'present' | 'unmatched' | 'skipped'
  target?: Pick<Track, 'title' | 'artist' | 'album'> & { id?: string; accountId?: string }
  updatedAt: number
}

export type LibraryTrack = {
  /** 规范键：归一化歌名 + 排序后的艺人键 + 时长（秒）。 */
  key: string
  title: string
  artist: string
  album: string
  ms: number
  firstSeenAt: number
  /** 首次发现这首曲目的来源平台（可多个）。 */
  sources: Platform[]
  platforms: Partial<Record<Platform, LibraryPlatformRecord>>
  /** 最近一次无账本的同步结果（每个方向最多一条），仅供展示，不参与任何写入决策。 */
  directions?: LibraryDirection[]
}

export type Library = {
  version: 1
  updatedAt: number
  tracks: LibraryTrack[]
}

export type LibrarySummary = {
  file: string
  updatedAt: number
  tracks: number
  byPlatform: Record<Platform, number>
  byStatus: Record<LibraryStatus, number>
  /** 已在两个及以上平台有记录的曲目数。 */
  multiPlatform: number
  /** 只在一个平台有记录的曲目数（尚未铺开）。 */
  singlePlatform: number
}

const VERSION = 1 as const

export function libraryFile(): string {
  return statePath('library.json')
}

function emptyLibrary(): Library {
  return { version: VERSION, updatedAt: 0, tracks: [] }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function parseStatus(value: unknown): LibraryStatus {
  check(typeof value === 'string' && (LIBRARY_STATUSES as readonly string[]).includes(value), '本地喜欢库记录的状态非法')
  return value as LibraryStatus
}

function parsePlatformRecord(platform: string, value: unknown): LibraryPlatformRecord {
  check(isRecord(value), '本地喜欢库记录的平台条目不是对象')
  check(value.platform === platform, '本地喜欢库记录的平台字段与所在键不一致')
  check(typeof value.trackId === 'string' && value.trackId.length > 0, '本地喜欢库记录缺少曲目 ID')
  check(typeof value.status === 'string', '本地喜欢库记录缺少状态')
  return {
    platform: platform as Platform,
    trackId: value.trackId,
    accountId: typeof value.accountId === 'string' && value.accountId.length > 0 ? value.accountId : undefined,
    title: typeof value.title === 'string' ? value.title : '',
    artist: typeof value.artist === 'string' ? value.artist : '',
    album: typeof value.album === 'string' ? value.album : '',
    ms: typeof value.ms === 'number' && Number.isFinite(value.ms) ? value.ms : 0,
    status: parseStatus(value.status),
    updatedAt: typeof value.updatedAt === 'number' && Number.isFinite(value.updatedAt) ? value.updatedAt : 0,
  }
}

function parseDirection(value: unknown): LibraryDirection | null {
  if (!isRecord(value) || typeof value.from !== 'string' || !isPlatform(value.from) ||
    typeof value.to !== 'string' || !isPlatform(value.to) || value.from === value.to ||
    typeof value.scope !== 'string' || !/^[a-f0-9]{32}$/.test(value.scope) || typeof value.sourceId !== 'string' ||
    (value.status !== 'present' && value.status !== 'unmatched' && value.status !== 'skipped') ||
    typeof value.updatedAt !== 'number' || !Number.isFinite(value.updatedAt)) return null
  const { from, to, scope, sourceId, status, updatedAt, target } = value
  return { from, to, scope, sourceId, status, updatedAt,
    ...(isRecord(target) && typeof target.title === 'string' && typeof target.artist === 'string' && typeof target.album === 'string'
      ? { target: {
          title: target.title, artist: target.artist, album: target.album,
          ...(typeof target.id === 'string' && target.id ? { id: target.id } : {}),
          ...(typeof target.accountId === 'string' && target.accountId ? { accountId: target.accountId } : {}),
        } } : {}),
  }
}

function parseTrack(value: unknown): LibraryTrack {
  check(isRecord(value), '本地喜欢库条目不是对象')
  check(typeof value.key === 'string' && value.key.length > 0, '本地喜欢库条目缺少规范键')
  const platforms: Partial<Record<Platform, LibraryPlatformRecord>> = {}
  check(isRecord(value.platforms), '本地喜欢库条目缺少平台记录')
  for (const platform of PLATFORMS) {
    const record = (value.platforms as Record<string, unknown>)[platform]
    if (record === undefined || record === null) continue
    platforms[platform] = parsePlatformRecord(platform, record)
  }
  const sources = Array.isArray(value.sources)
    ? value.sources.filter((item): item is Platform => typeof item === 'string' && (PLATFORMS as readonly string[]).includes(item))
    : []
  return {
    key: value.key,
    title: typeof value.title === 'string' ? value.title : '',
    artist: typeof value.artist === 'string' ? value.artist : '',
    album: typeof value.album === 'string' ? value.album : '',
    ms: typeof value.ms === 'number' && Number.isFinite(value.ms) ? value.ms : 0,
    firstSeenAt: typeof value.firstSeenAt === 'number' && Number.isFinite(value.firstSeenAt) ? value.firstSeenAt : 0,
    sources: [...new Set(sources)],
    platforms,
    ...(Array.isArray(value.directions) ? {
      directions: value.directions.map(parseDirection).filter((row) => row !== null),
    } : {}),
  }
}

/** 读取本地喜欢库；文件不存在时返回空库；内容损坏一律拒绝继续（绝不猜、绝不覆盖）。 */
export function openLibrary(): Library {
  const raw = loadJson<unknown>(libraryFile())
  if (raw === null) return emptyLibrary()
  if (!isRecord(raw)) throw new Failure(`本地喜欢库损坏（不是对象）：${libraryFile()}`)
  check(raw.version === VERSION, `本地喜欢库版本不受支持：${String(raw.version)}`)
  check(Array.isArray(raw.tracks), '本地喜欢库缺少曲目列表')
  return {
    version: VERSION,
    updatedAt: typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0,
    tracks: raw.tracks.map(parseTrack),
  }
}

/** 原子落盘：临时文件 + fsync + rename，权限 0600。 */
export function saveLibrary(library: Library, now = Date.now()): void {
  library.updatedAt = now
  saveJson(libraryFile(), library, 0o600)
}

/**
 * 在文件锁内对本地喜欢库做一次「读—改—写」：锁内重读磁盘最新内容，job 返回后再原子落盘（0600 + rename）。
 * 并发的 Watch 与 Web 同步必须都走这里，绝不能各自拿旧内存快照整份覆写（否则后写者会丢掉先写者的记录）。
 */
export async function mutateLibrary<T>(job: (library: Library) => T, now = Date.now()): Promise<T> {
  return withScopeLock('library', async () => {
    const library = openLibrary()
    const value = job(library)
    saveLibrary(library, now)
    return value
  })
}

/** 规范键：归一化歌名 + 排序后的艺人键 + 时长秒数（时长缺失时记 na）。 */
export function canonicalKey(track: Track): string {
  return `${titleArtistKey(track)}|${track.ms > 0 ? String(Math.round(track.ms / 1000)) : 'na'}`
}

function titleArtistKey(track: { title: string; artist: string }): string {
  return `${norm(track.title)}|${artistKeys(track.artist).slice().sort().join('+')}`
}

/** 同一条库记录：歌名与艺人集合一致，且时长差在 3 秒内（与 core.sameRecording 的容忍度一致）。 */
function isSameEntry(entry: LibraryTrack, track: Track): boolean {
  if (entry.key === canonicalKey(track)) return true
  const existing = titleArtistKey(entry)
  const incoming = titleArtistKey(track)
  if (existing !== incoming) return false
  if (entry.ms <= 0 || track.ms <= 0) return true
  return Math.abs(entry.ms - track.ms) <= 3000
}

export function findTrack(library: Library, track: Track): LibraryTrack | undefined {
  const key = canonicalKey(track)
  const exact = library.tracks.find((entry) => entry.key === key)
  if (exact) return exact
  return library.tracks.find((entry) => isSameEntry(entry, track))
}

/** 某平台是否已经记录了这首曲目（按平台曲目 ID 精确匹配；给出 accountId 时还要求记录属于同一账号）。 */
export function hasPlatformTrack(library: Library, platform: Platform, track: Track, accountId?: string): boolean {
  return library.tracks.some((entry) => {
    const record = entry.platforms[platform]
    if (record?.trackId !== track.id) return false
    if (accountId === undefined || record.accountId === undefined) return true
    return record.accountId === accountId
  })
}

const NEVER_DOWNGRADE: readonly LibraryStatus[] = ['present', 'synced', 'checking', 'suppressed', 'pending']

/**
 * 记录一次观测：某个平台上这首曲目处于某个状态。
 * 规则：新的观测覆盖旧的；唯一例外是「不确定」不会把已经明确的状态（已存在/已同步/抑制等）改回去。
 */
export function observeTrack(
  library: Library,
  platform: Platform,
  track: Track,
  status: LibraryStatus,
  now = Date.now(),
  accountId?: string,
): LibraryTrack {
  let entry = findTrack(library, track)
  if (!entry) {
    entry = {
      key: canonicalKey(track),
      title: track.title,
      artist: track.artist,
      album: track.album,
      ms: track.ms,
      firstSeenAt: now,
      sources: [platform],
      platforms: {},
    }
    library.tracks.push(entry)
  }
  if (!entry.sources.includes(platform)) entry.sources.push(platform)
  const previous = entry.platforms[platform]
  if (previous && status === 'uncertain' && NEVER_DOWNGRADE.includes(previous.status)) {
    return entry
  }
  entry.platforms[platform] = {
    platform,
    trackId: track.id,
    accountId: accountId ?? previous?.accountId,
    title: track.title,
    artist: track.artist,
    album: track.album,
    ms: track.ms,
    status,
    updatedAt: now,
  }
  return entry
}

/** 把某平台当前「我喜欢」快照整体记为 present，返回本次新见到的曲目数（用于判断是否有新增喜欢）。 */
export function recordSnapshot(
  library: Library,
  platform: Platform,
  tracks: readonly Track[],
  now = Date.now(),
  accountId?: string,
): number {
  let fresh = 0
  for (const track of tracks) {
    if (!hasPlatformTrack(library, platform, track, accountId)) fresh += 1
    observeTrack(library, platform, track, 'present', now, accountId)
  }
  return fresh
}

/**
 * 只读地数一数「某平台快照里有几首是本地库还没见过的」——绝不修改库、绝不推进任何「已见」游标。
 * --dry-run 必须用它：预览绝不能污染后续正式执行的增量判断。
 */
export function countFresh(library: Library, platform: Platform, tracks: readonly Track[], accountId?: string): number {
  let fresh = 0
  for (const track of tracks) {
    if (!hasPlatformTrack(library, platform, track, accountId)) fresh += 1
  }
  return fresh
}
/**
 * 某个方向（from → to）里，源端快照中「目标平台（的该账号）还没有任何本地记录」的曲目。
 * 目标端一旦有记录（present/synced/checking/suppressed/pending/uncertain），就说明这个方向以前已经处理过这一首，
 * 本轮不再重复触发（零模型调用、零写入）。
 * 给出 toAccountId 时按账号维度判断：换到新账号后，旧账号留下的记录不算覆盖，新账号自动补齐。
 */
export function uncoveredForTarget(library: Library, to: Platform, tracks: readonly Track[], toAccountId?: string): Track[] {
  return tracks.filter((track) => {
    const record = findTrack(library, track)?.platforms[to]
    if (record === undefined) return true
    if (toAccountId === undefined || record.accountId === undefined) return false
    return record.accountId !== toAccountId
  })
}
function targetStatus(state: Plan['items'][number]['state'], written: boolean): LibraryStatus | null {
  if (written) return 'synced'
  switch (state) {
    case 'present':
      return 'present'
    case 'done':
      return 'synced'
    case 'checking':
      return 'checking'
    case 'suppressed':
      return 'suppressed'
    case 'pending':
      return 'pending'
    case 'uncertain':
    case 'unmatched':
    case 'unresolved':
      return 'uncertain'
    case 'blocked':
      // 跨来源未结拦截：结果未知且本轮零写入。绝不能在目标端留任何记录——
      // 留了记录就会被当成「已覆盖」，下轮不再补齐；必须保持未覆盖，等未结记录结清后再写。
      return null
    default:
      // ready 但本轮没写（例如只读预览）：平台侧没有任何变化，不记录。
      return null
  }
}

/** 把一次只读计划记进库里：源平台记 present，目标平台按计划状态记（ready 不记，因为什么都没发生）。 */
export function recordPlan(library: Library, plan: Plan, now = Date.now()): void {
  const sourceAccountId = plan.sourceAccount.id
  const targetAccountId = plan.targetAccount.id
  for (const item of plan.items) {
    observeTrack(library, plan.from, item.source, 'present', now, sourceAccountId)
    const status = targetStatus(item.state, false)
    if (status && item.target) observeTrack(library, plan.to, item.target, status, now, targetAccountId)
  }
}

/**
 * 把一次同步结果记进库里：写入/回读确认记 synced，抑制、观察期、待确认、不确定分别落位。
 * 明确被拒绝（确认未执行，例如 /like 401）的曲目不在目标端留任何记录：
 * 留着 pending 会让重登后的回读与补同步被永久阻塞；写后结果未知的仍记 pending（绝不盲重发）。
 */
export function recordReport(library: Library, report: SyncReport, now = Date.now()): void {
  const written = new Set([...report.written, ...report.confirmedByReadback])
  const suppressed = new Set(report.suppressed)
  const checking = new Set(report.checking)
  const pending = new Set(report.pending)
  const rejected = new Set(report.rejected ?? [])
  const skipped = new Map(report.skipped.map((item) => [item.sourceId, item.state]))
  const sourceAccountId = report.plan.sourceAccount.id
  const targetAccountId = report.plan.targetAccount.id
  for (const item of report.plan.items) {
    const sourceId = item.source.id
    const { from, to, scope } = report.plan
    const track = observeTrack(library, from, item.source, 'present', now, sourceAccountId)
    const previous = track.directions?.filter((row) => row.from !== from || row.to !== to) ?? []
    const decision = skipped.get(sourceId)
    const displayStatus = decision === 'present' ? 'present'
      : decision === 'unmatched' || decision === 'uncertain' ? 'unmatched'
      : decision === 'unresolved' ? 'skipped' : null
    if (displayStatus) {
      const { target } = item
      track.directions = [...previous, { from, to, scope, sourceId, status: displayStatus, updatedAt: now,
        ...(target ? { target: { id: target.id, accountId: targetAccountId, title: target.title, artist: target.artist, album: target.album } } : {}),
      }]
    } else if ((written.has(sourceId) || suppressed.has(sourceId) || checking.has(sourceId) || pending.has(sourceId)) && track.directions) {
      track.directions = previous
    }
    if (rejected.has(sourceId)) continue
    let status: LibraryStatus | null
    if (suppressed.has(sourceId)) status = 'suppressed'
    else if (checking.has(sourceId)) status = 'checking'
    else if (pending.has(sourceId)) status = 'pending'
    else status = targetStatus(item.state, written.has(sourceId))
    if (status && item.target) observeTrack(library, report.plan.to, item.target, status, now, targetAccountId)
  }
}

/** 一次同步结束后在文件锁内原子更新本地喜欢库；返回更新后的库（便于调用方继续读）。 */
export async function updateLibraryFromReport(report: SyncReport, now = Date.now()): Promise<Library> {
  return mutateLibrary((library) => {
    recordReport(library, report, now)
    return library
  }, now)
}

export function librarySummary(library: Library): LibrarySummary {
  const byPlatform = { soda: 0, netease: 0, qq: 0 } as Record<Platform, number>
  const byStatus = { present: 0, synced: 0, checking: 0, suppressed: 0, pending: 0, uncertain: 0 } as Record<LibraryStatus, number>
  let multiPlatform = 0
  let singlePlatform = 0
  for (const entry of library.tracks) {
    const platforms = PLATFORMS.filter((platform) => entry.platforms[platform] !== undefined)
    for (const platform of platforms) {
      byPlatform[platform] += 1
      const record = entry.platforms[platform]
      if (record) byStatus[record.status] += 1
    }
    if (platforms.length >= 2) multiPlatform += 1
    else if (platforms.length === 1) singlePlatform += 1
  }
  return {
    file: libraryFile(),
    updatedAt: library.updatedAt,
    tracks: library.tracks.length,
    byPlatform,
    byStatus,
    multiPlatform,
    singlePlatform,
  }
}

export function libraryLines(library: Library): string[] {
  const lines: string[] = []
  for (const entry of library.tracks) {
    const parts = PLATFORMS.flatMap((platform) => {
      const record = entry.platforms[platform]
      if (!record) return []
      return [`${platform}:${record.status}(${record.trackId})`]
    })
    lines.push(`  ${entry.title} / ${entry.artist}（${entry.ms > 0 ? `${Math.round(entry.ms / 1000)}s` : '时长未知'}）：${parts.join(' ')}`)
  }
  return lines
}

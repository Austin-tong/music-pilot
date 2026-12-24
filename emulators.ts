// 离线回环仿真器：把三平台接口按适配器真实消费的线格式实现出来，只监听 127.0.0.1。
// 用途：自测在不碰任何真实账号、不写任何真实收藏的前提下，验证状态机不变量。
// 仿真器同时统计写入次数、写入 ID 序列与任何「取消收藏 / 删除」请求，供断言直接核对。
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createHash } from 'node:crypto'
import { once } from 'node:events'

export type EmuTrack = {
  id: string
  title: string
  artist: string
  ms: number
  album: string
  qqId?: string
  songType?: number
}

export type SodaPlaylist = {
  id: string
  title: string
  ownerId: string
  isFavorite?: boolean
  tracks: EmuTrack[]
}

export type PlatformName = 'soda' | 'netease' | 'qq'

/** 仿真器里网易云「喜欢的音乐」歌单（specialType=5）的固定 ID。 */
export const EMU_LIKED_PLAYLIST_ID = '2278085550'
/** 仿真器里一个普通自建歌单（非「喜欢的音乐」，用来确认适配器只认 specialType=5）。 */
export const EMU_OTHER_PLAYLIST_ID = '2278085551'

export type PlatformState = {
  accountId: string
  nickname: string
  favorites: EmuTrack[]
  catalog: EmuTrack[]
  playlists: SodaPlaylist[]
  /** 汽水：系统「我喜欢」收藏接口是否可用。false 时返回业务拒绝（不是空列表）。 */
  systemCollectionAvailable: boolean
  /** QQ：本地桥当前是否持有登录票据。 */
  bridgeLoggedIn: boolean
  /** 汽水收藏分页大小（用于真实分页与分页中断故障）。 */
  pageSize: number
}

export type Faults = {
  /** 所有平台请求返回 401。 */
  unauthorized: boolean
  /** 只有这些路径返回 401。 */
  unauthorizedPaths: string[]
  /** 只有这些路径返回 503（平台临时不可用：读列表/搜索/写入都拿不到结果，下一轮恢复）。 */
  unavailablePaths: string[]
  /** 网易云：/login/refresh 之后，/user/account 返回这个账号 ID（模拟刷新到了别人的 Cookie）；空串表示关闭。 */
  neteaseAccountAfterRefresh: string
  /** 汽水：声明还有更多但不给游标（分页中断）。 */
  sodaTruncateCursor: boolean
  /** 汽水：永远返回同一个游标（游标异常）。 */
  sodaRepeatCursor: boolean
  /** 汽水：整页数据却不给 has_more（无法确认分页完整）。 */
  sodaMissingHasMore: boolean
  /** 网易云：返回 partial=true（数据不完整）。 */
  neteasePartial: boolean
  /** 接下来 N 次写入：请求在生效前就断开（写入未送达）。 */
  dropRequestBeforeApply: number
  /** 接下来 N 次写入：已生效但响应丢失（写入结果不明）。 */
  dropResponseAfterApply: number
  /** 写入返回业务错误且未生效（明确失败）。 */
  writeEnvelopeError: boolean
  /** 写入已生效，但响应只有 200 {}（残缺确认）：必须判为结果未知，绝不能当成明确未落库。 */
  writeAckEmptyObject: boolean
  /** 写入生效后，账号查询路径（汽水 /luna/pc/me、网易云 /user/account、QQ /api/qq/login/status）一律返回 401。 */
  accountUnauthorizedAfterWrite: boolean
  /** 已成功写入 N 次后，写请求返回 401；-1 表示关闭。 */
  writeUnauthorizedAfter: number
  /** QQ：读取包络带 partial=true（数据不完整）。 */
  qqPartial: boolean
  /** 汽水：读取包络带 partial=true（数据不完整）。 */
  sodaPartial: boolean
  /** QQ：「我喜欢」读取返回空对象 {}。 */
  qqEmptyObject: boolean
  /** 汽水：收藏读取返回空对象 {}。 */
  sodaEmptyObject: boolean
  /** 汽水系统喜欢探测：该路径返回这个 HTTP 状态码（0 表示关闭）。 */
  probeStatus: number
  /** 汽水系统喜欢探测：200 但响应体为空。 */
  probeEmptyBody: boolean
  /** QQ 桥：取播放会话时切到另一个账号（写入前切号）。 */
  switchQqAccountOnSession: boolean
  /** QQ 桥：写入生效后切到另一个账号（写入期间切号）。 */
  switchQqAccountAfterWrite: boolean
  /** QQ 桥切换到的账号 ID。 */
  switchQqAccountTo: string
  /** 网易云 / 汽水：写入生效后切到另一个账号（写入期间切号，验证适配器写入后复核）。 */
  switchOtherAccountAfterWrite: boolean
  /** 网易云 / 汽水切换到的账号 ID。 */
  switchOtherAccountTo: string
  /** 每次写入前的延迟（毫秒），用于制造并发重叠窗口。 */
  writeDelayMs: number
  /** 目标搜索限流：接下来 N 次搜索请求返回该 HTTP 状态码（405「操作频繁」/429）；0 表示关闭。 */
  searchRateLimitStatus: number
  searchRateLimitTimes: number
  /** 限流响应是否带 Retry-After: 1（秒）。 */
  searchRateLimitRetryAfter: boolean
  /** 搜索忽略关键词：直接返回目录里的全部曲目（模拟平台返回多个同名/版本候选）。 */
  searchIgnoreQuery: boolean
  /** 网易云 /likelist 缓存延迟：接下来 N 次读取里隐藏这些曲目 ID（模拟写入后列表尚未刷新）。 */
  neteaseLikelistStaleIds: string[]
  neteaseLikelistStaleTimes: number
  /**
   * 网易云「喜欢的音乐」歌单缓存延迟：接下来 N 趟歌单读取（每趟以一次 /user/playlist 请求开始）
   * 里隐藏这些曲目 ID。与 neteaseLikelistStaleIds 一起设置即表示「目标列表真的查无」。
   */
  neteasePlaylistStaleIds: string[]
  neteasePlaylistStaleTimes: number
  /** 网易云歌单读取（/user/playlist、/playlist/track/all）返回 partial=true（数据不完整）。 */
  neteasePlaylistPartial: boolean
  /** 网易云 /user/playlist 里没有 specialType=5 的「喜欢的音乐」歌单。 */
  neteaseLikedPlaylistMissing: boolean
  /** 网易云 /playlist/track/all 的服务端页长（>0 时压小页长，用于验证分页读完与去重；0 表示按请求的 limit）。 */
  neteasePlaylistPageSize: number
  /** 网易云 /user/playlist 声明的「喜欢的音乐」曲目数比 /playlist/track/all 实际返回的多 N 首（真机 559 vs 551）。 */
  neteasePlaylistDeclaredExtra: number
  /**
   * 网易云「喜欢的音乐」歌单的归属字段形态：self=正常带 userId；missing=既无 userId 也无 creator.userId；
   * foreign=userId 属于别的账号；creator=只有 creator.userId。
   */
  neteaseLikedPlaylistOwner: 'self' | 'missing' | 'foreign' | 'creator'
  /** 网易云 /playlist/track/all 读到空页时仍声明 more=true（分页不前进/截断异常）。 */
  neteasePlaylistEmptyPageMore: boolean
}

export type Stats = {
  requests: number
  writeAttempts: number
  writes: number
  writeIds: string[]
  unlikes: number
  deletes: number
  missingSignature: number
  stubMismatch: number
  /** 网易云 /login/refresh 被调用的次数（保活自测用）。 */
  refreshes: number
  paths: string[]
}

function emptyFaults(): Faults {
  return {
    unauthorized: false,
    unauthorizedPaths: [],
    unavailablePaths: [],
    neteaseAccountAfterRefresh: '',
    sodaTruncateCursor: false,
    sodaRepeatCursor: false,
    sodaMissingHasMore: false,
    neteasePartial: false,
    dropRequestBeforeApply: 0,
    dropResponseAfterApply: 0,
    writeEnvelopeError: false,
    writeAckEmptyObject: false,
    accountUnauthorizedAfterWrite: false,
    writeUnauthorizedAfter: -1,
    qqPartial: false,
    sodaPartial: false,
    qqEmptyObject: false,
    sodaEmptyObject: false,
    probeStatus: 0,
    probeEmptyBody: false,
    switchQqAccountOnSession: false,
    switchQqAccountAfterWrite: false,
    switchQqAccountTo: '404',
    switchOtherAccountAfterWrite: false,
    switchOtherAccountTo: '404',
    writeDelayMs: 0,
    searchRateLimitStatus: 0,
    searchRateLimitTimes: 0,
    searchRateLimitRetryAfter: false,
    searchIgnoreQuery: false,
    neteaseLikelistStaleIds: [],
    neteaseLikelistStaleTimes: 0,
    neteasePlaylistStaleIds: [],
    neteasePlaylistStaleTimes: 0,
    neteasePlaylistPartial: false,
    neteaseLikedPlaylistMissing: false,
    neteasePlaylistPageSize: 0,
    neteasePlaylistDeclaredExtra: 0,
    neteaseLikedPlaylistOwner: 'self',
    neteasePlaylistEmptyPageMore: false,
  }
}

function emptyStats(): Stats {
  return { requests: 0, writeAttempts: 0, writes: 0, writeIds: [], unlikes: 0, deletes: 0, missingSignature: 0, stubMismatch: 0, refreshes: 0, paths: [] }
}

function emptyState(): PlatformState {
  return {
    accountId: '1',
    nickname: 'selftest',
    favorites: [],
    catalog: [],
    playlists: [],
    systemCollectionAvailable: true,
    bridgeLoggedIn: true,
    pageSize: 100,
  }
}

function norm(value: string): string {
  return value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '').trim()
}

function titleMatches(track: EmuTrack, query: string): boolean {
  const haystack = norm(query)
  const tokens = track.title.split(/\s+/).map(norm).filter(Boolean)
  if (tokens.length === 0) return false
  return tokens.every((token) => haystack.includes(token))
}

export class Emulator {
  readonly state: Record<PlatformName, PlatformState> = { soda: emptyState(), netease: emptyState(), qq: emptyState() }
  readonly faults: Faults = emptyFaults()
  readonly stats: Stats = emptyStats()
  base = ''
  /**
   * 测试钩子：每个请求进入时调用（await），可用于在「阻塞验号期间」并发改写会话文件，
   * 复现「保活刷新覆盖并发新登录」与「并发换号」等时序。仅供自测使用。
   */
  onRequest:
    | ((info: { method: string; path: string; platform: PlatformName | null; search: string; headers: IncomingMessage['headers'] }) => void | Promise<void>)
    | null = null
  private server: ReturnType<typeof createServer> | null = null
  /** 游标异常注入用：服务端自己往前翻页，但对外永远返回同一个游标字符串。 */
  private sodaRepeatOffset = 0
  /** 当前这一趟歌单读取里被隐藏的曲目 ID（由 /user/playlist 请求决定，整趟 /playlist/track/all 沿用）。 */
  private playlistStale: Set<string> | null = null

  reset(): void {
    for (const key of ['soda', 'netease', 'qq'] as const) Object.assign(this.state[key], emptyState())
    Object.assign(this.faults, emptyFaults())
    Object.assign(this.stats, emptyStats())
    this.sodaRepeatOffset = 0
    this.playlistStale = null
  }

  resetStats(): void {
    Object.assign(this.stats, emptyStats())
  }

  trackOf(platform: PlatformName, id: string): EmuTrack | undefined {
    const state = this.state[platform]
    return [...state.favorites, ...state.catalog].find((track) => track.id === id)
  }

  /** 本趟歌单读取里实际可见的「喜欢的音乐」曲目（整趟沿用 /user/playlist 上决定的隐藏集合）。 */
  private visibleLikedSongs(state: PlatformState): EmuTrack[] {
    const stale = this.playlistStale
    return stale ? state.favorites.filter((track) => !stale.has(track.id)) : state.favorites
  }

  async start(): Promise<string> {
    const server = createServer((req, res) => {
      void this.handle(req, res).catch(() => {
        if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'emulator internal error' }))
      })
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('仿真器未能监听回环端口')
    this.server = server
    this.base = `http://127.0.0.1:${address.port}`
    return this.base
  }

  async close(): Promise<void> {
    if (!this.server) return
    await new Promise<void>((resolve) => this.server!.close(() => resolve()))
    this.server = null
  }

  private platformOf(path: string): PlatformName | null {
    if (path.startsWith('/luna/')) return 'soda'
    if (path.startsWith('/api/qq/')) return 'qq'
    if (path === '/user/account' || path === '/likelist' || path === '/song/detail' || path === '/cloudsearch' || path === '/like' || path === '/login/refresh' || path === '/user/playlist' || path === '/playlist/track/all') {
      return 'netease'
    }
    return null
  }

  private isSearchPath(path: string): boolean {
    return path === '/cloudsearch' || path === '/api/qq/search' || path === '/luna/search/track'
  }
  /** 搜索命中：默认按标题词匹配；searchIgnoreQuery 打开时返回全部目录（多候选裁决用）。 */
  private searchHits(state: PlatformState, query: string): EmuTrack[] {
    return this.faults.searchIgnoreQuery ? [...state.catalog] : state.catalog.filter((track) => titleMatches(track, query))
  }
  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', this.base || 'http://127.0.0.1')
    const path = url.pathname
    const method = req.method ?? 'GET'
    const body = await readBody(req)
    this.stats.requests += 1
    this.stats.paths.push(`${method} ${path}`)
    if (method === 'DELETE') {
      this.stats.deletes += 1
      res.writeHead(405, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: '仿真器不提供任何删除能力' }))
      return
    }

    if (path === '/sign') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, headers: { 'x-helios': 'selftest-helios', 'x-medusa': 'selftest-medusa' } }))
      return
    }

    const platform = this.platformOf(path)
    if (this.onRequest) await this.onRequest({ method, path, platform, search: url.search, headers: req.headers })
    if (!platform) {
      res.writeHead(404, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: `未知路径 ${path}` }))
      return
    }

    const isWrite = this.isWritePath(platform, path, method)

    // 汽水系统「我喜欢」探测的鉴权/接口失败注入：401/403 与空响应体都必须让探测方中止，
    // 绝不允许回退到此前保存的旧选择继续写入。
    if (path === '/luna/pc/user/collection/mixed') {
      if (this.faults.probeStatus > 0) {
        res.writeHead(this.faults.probeStatus, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: `probe status ${this.faults.probeStatus}` }))
        return
      }
      if (this.faults.probeEmptyBody) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end('')
        return
      }
    }
    const isAccountPath = path === '/luna/pc/me' || path === '/user/account' || path === '/api/qq/login/status'
    const unauthorized =
      this.faults.unauthorized ||
      this.faults.unauthorizedPaths.includes(path) ||
      (isWrite && this.faults.writeUnauthorizedAfter >= 0 && this.stats.writes >= this.faults.writeUnauthorizedAfter) ||
      (isAccountPath && this.faults.accountUnauthorizedAfterWrite && this.stats.writes > 0)
    if (unauthorized) {
      res.writeHead(401, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'unauthorized' }))
      return
    }
    // 平台临时不可用（503）：不算鉴权失效，也不算写入尝试；调用方必须中止并在下轮补齐。
    if (this.faults.unavailablePaths.includes(path)) {
      res.writeHead(503, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'service unavailable' }))
      return
    }

    if (isWrite) {
      this.stats.writeAttempts += 1
      if (this.faults.dropRequestBeforeApply > 0) {
        this.faults.dropRequestBeforeApply -= 1
        req.socket.destroy()
        return
      }
      if (platform === 'soda') {
        const helios = req.headers['x-helios']
        if (!helios) {
          this.stats.missingSignature += 1
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ status_code: 4001, status_info: { status_code: 4001 } }))
          return
        }
        const stub = String(req.headers['x-ss-stub'] ?? '')
        const expected = createHash('md5').update(body).digest('hex').toUpperCase()
        if (stub !== expected) {
          this.stats.stubMismatch += 1
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ status_code: 4002, status_info: { status_code: 4002 } }))
          return
        }
      }
      if (this.faults.writeEnvelopeError) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(this.writeErrorBody(platform)))
        return
      }
      if (this.faults.writeDelayMs > 0) {
        await new Promise<void>((resolve) => setTimeout(resolve, this.faults.writeDelayMs))
      }
      const applied = this.applyWrite(platform, url, body)
      if (applied === null) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(this.writeErrorBody(platform)))
        return
      }
      this.stats.writes += 1
      this.stats.writeIds.push(applied)
      if (platform === 'qq' && this.faults.switchQqAccountAfterWrite) {
        this.state.qq.accountId = this.faults.switchQqAccountTo
      }
      if (platform !== 'qq' && this.faults.switchOtherAccountAfterWrite) {
        // 网易云 / 汽水：写入已生效但账号在期间被切走，适配器必须按「结果未知」处理，绝不记为成功。
        this.state[platform].accountId = this.faults.switchOtherAccountTo
      }
      if (this.faults.dropResponseAfterApply > 0) {
        this.faults.dropResponseAfterApply -= 1
        req.socket.destroy()
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(this.faults.writeAckEmptyObject ? '{}' : JSON.stringify(this.writeOkBody(platform)))
      return
    }

    // 残缺包络注入：空对象 / partial 一律必须被适配器拒绝（零写入）。
    if (this.faults.sodaEmptyObject && path === '/luna/pc/user/collection/mixed') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end('{}')
      return
    }
    if (this.faults.qqEmptyObject && path === '/api/qq/playlist/tracks') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end('{}')
      return
    }
    // 搜索限流注入：405「操作频繁」/429 必须被适配层识别为限流并退避重试，绝不能当成「搜不到」。
    if (this.isSearchPath(path) && this.faults.searchRateLimitStatus > 0 && this.faults.searchRateLimitTimes > 0) {
      this.faults.searchRateLimitTimes -= 1
      const headers: Record<string, string> = { 'Content-Type': 'application/json' }
      if (this.faults.searchRateLimitRetryAfter) headers['Retry-After'] = '1'
      res.writeHead(this.faults.searchRateLimitStatus, headers)
      res.end(JSON.stringify({ code: this.faults.searchRateLimitStatus, message: '操作频繁' }))
      return
    }
    const payload = this.read(platform, path, url, body)
    if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
      const record = payload as Record<string, unknown>
      if (this.faults.sodaPartial && path === '/luna/pc/user/collection/mixed') record.partial = true
      if (this.faults.qqPartial && (path === '/api/qq/playlist/tracks' || path === '/api/qq/search')) record.partial = true
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(payload))
  }

  private isWritePath(platform: PlatformName, path: string, method: string): boolean {
    if (method !== 'POST') return false
    if (platform === 'soda') return path === '/luna/pc/me/collection/media'
    if (platform === 'netease') return path === '/like'
    return path === '/api/qq/song/like'
  }

  private writeOkBody(platform: PlatformName): unknown {
    if (platform === 'soda') return { status_code: 0, status_info: { status_code: 0 } }
    if (platform === 'netease') return { code: 200 }
    return { success: true, liked: true }
  }

  private writeErrorBody(platform: PlatformName): unknown {
    if (platform === 'soda') return { status_code: 1002, status_info: { status_code: 1002 }, error: '写入被拒绝' }
    if (platform === 'netease') return { code: 400, message: '写入被拒绝' }
    return { success: false, error: '写入被拒绝' }
  }

  /** 返回写入的曲目 ID；若是「取消收藏」则计数并返回 null（仿真器拒绝任何取消收藏）。 */
  private applyWrite(platform: PlatformName, url: URL, body: string): string | null {
    const state = this.state[platform]
    if (platform === 'soda') {
      const parsed = parseJson(body) as { media?: Array<{ id?: unknown; type?: unknown }> }
      const media = Array.isArray(parsed.media) ? parsed.media : []
      const first = media[0]
      const id = first && (typeof first.id === 'string' || typeof first.id === 'number') ? String(first.id) : ''
      if (!id) return null
      const track = this.trackOf('soda', id)
      if (!track) return null
      if (!state.favorites.some((item) => item.id === id)) state.favorites.push(track)
      return id
    }
    if (platform === 'netease') {
      if (url.searchParams.get('like') !== 'true') {
        this.stats.unlikes += 1
        return null
      }
      const id = url.searchParams.get('id') ?? ''
      const track = this.trackOf('netease', id)
      if (!track) return null
      if (!state.favorites.some((item) => item.id === id)) state.favorites.push(track)
      return id
    }
    const parsed = parseJson(body) as { like?: unknown; track?: { id?: unknown } }
    if (parsed.like !== true) {
      this.stats.unlikes += 1
      return null
    }
    const id = parsed.track && typeof parsed.track.id === 'string' ? parsed.track.id : ''
    const track = this.trackOf('qq', id)
    if (!track) return null
    if (!state.favorites.some((item) => item.id === id)) state.favorites.push(track)
    return id
  }

  private read(platform: PlatformName, path: string, url: URL, body: string): unknown {
    const state = this.state[platform]
    if (platform === 'soda') return this.readSoda(path, url, state)
    if (platform === 'netease') return this.readNetease(path, url, state)
    return this.readQq(path, url, state, body)
  }

  private readSoda(path: string, url: URL, state: PlatformState): unknown {
    if (path === '/luna/pc/me') {
      return { status_code: 0, my_info: { id: Number(state.accountId), nickname: state.nickname } }
    }
    if (path === '/luna/pc/user/collection/mixed') {
      if (!state.systemCollectionAvailable) {
        return { status_code: 1001, status_info: { status_code: 1001 }, error: '系统收藏不可用' }
      }
      const cursor = url.searchParams.get('cursor') ?? ''
      const start = this.faults.sodaRepeatCursor ? this.sodaRepeatOffset : cursor ? Number(cursor) : 0
      if (this.faults.sodaRepeatCursor) this.sodaRepeatOffset += state.pageSize
      const page = state.favorites.slice(start, start + state.pageSize)
      const hasMore = start + page.length < state.favorites.length
      const payload: Record<string, unknown> = {
        status_code: 0,
        total_num: state.favorites.length,
        mixed_collections: page.map((track) => ({ playable: sodaWire(track) })),
      }
      if (this.faults.sodaTruncateCursor) {
        payload.has_more = true
        return payload
      }
      if (this.faults.sodaRepeatCursor) {
        payload.has_more = true
        payload.cursor = '0'
        return payload
      }
      if (this.faults.sodaMissingHasMore) return payload
      payload.has_more = hasMore
      if (hasMore) payload.cursor = String(start + page.length)
      return payload
    }
    if (path === '/luna/search/track') {
      const query = url.searchParams.get('q') ?? ''
      const count = Number(url.searchParams.get('count') ?? '20')
      const songs = this.searchHits(state, query).slice(0, count)
      return {
        status_code: 0,
        result_groups: [{ data: songs.map((track) => ({ entity: { track: sodaWire(track) } })) }],
      }
    }
    if (path === '/luna/pc/user/playlist') {
      return {
        status_code: 0,
        total_num: state.playlists.length,
        has_more: false,
        playlists: state.playlists.map((playlist) => ({
          id: playlist.id,
          title: playlist.title,
          owner: { id: playlist.ownerId },
          resource_cnt: { track_cnt: playlist.tracks.length },
          ...(playlist.isFavorite === undefined ? {} : { is_favorite: playlist.isFavorite }),
        })),
      }
    }
    if (path === '/luna/pc/playlist/detail') {
      const id = url.searchParams.get('playlist_id') ?? ''
      const playlist = state.playlists.find((item) => item.id === id)
      if (!playlist) return { status_code: 1003, status_info: { status_code: 1003 }, error: '歌单不存在' }
      return {
        status_code: 0,
        has_more: false,
        playlist: {
          id: playlist.id,
          owner: { id: playlist.ownerId },
          track_count: playlist.tracks.length,
          track_list: playlist.tracks.map(sodaWire),
        },
      }
    }
    return { status_code: 1004, status_info: { status_code: 1004 }, error: `未知汽水路径 ${path}` }
  }

  private readNetease(path: string, url: URL, state: PlatformState): unknown {
    if (path === '/login/refresh') {
      // 仿真实桥 module/login_refresh.js：code=200 时把新 Cookie 拼进 body.cookie。
      this.stats.refreshes += 1
      const serial = this.stats.refreshes
      return { code: 200, cookie: `MUSIC_U=emu-refresh-${serial}; __csrf=emu-refresh-${serial}` }
    }
    if (path === '/user/account') {
      const accountId =
        this.faults.neteaseAccountAfterRefresh.length > 0 && this.stats.refreshes > 0
          ? this.faults.neteaseAccountAfterRefresh
          : state.accountId
      return { code: 200, account: { id: Number(accountId) }, profile: { nickname: state.nickname } }
    }
    if (path === '/likelist') {
      // 缓存延迟注入：写入已生效但列表暂时查不到该曲目（真实平台的常见现象）。
      const stale = this.faults.neteaseLikelistStaleTimes > 0 ? new Set(this.faults.neteaseLikelistStaleIds) : null
      if (stale) this.faults.neteaseLikelistStaleTimes -= 1
      const ids = state.favorites.map((track) => Number(track.id)).filter((id) => !stale || !stale.has(String(id)))
      const payload: Record<string, unknown> = { code: 200, ids }
      if (this.faults.neteasePartial) payload.partial = true
      return payload
    }
    if (path === '/user/playlist') {
      // 仿真实桥 /user/playlist：首条是 specialType=5 的「喜欢的音乐」，后面是普通自建歌单。
      // 一趟歌单读取从这里开始：本趟是否注入缓存延迟（隐藏部分曲目）在 offset=0 的请求上决定，
      // 并让歌单声明的曲目数与本趟实际可见的曲目一致
      // （否则「读到条数 < 声明条数」会被适配器当成读取不完整而中止）。
      const limit = Math.max(1, Number(url.searchParams.get('limit') ?? '30'))
      const offset = Math.max(0, Number(url.searchParams.get('offset') ?? '0'))
      if (offset === 0) {
        const stale = this.faults.neteasePlaylistStaleTimes > 0 ? new Set(this.faults.neteasePlaylistStaleIds) : null
        if (stale) this.faults.neteasePlaylistStaleTimes -= 1
        this.playlistStale = stale
      }
      const visible = this.visibleLikedSongs(state)
      const liked: Record<string, unknown> = {
        id: Number(EMU_LIKED_PLAYLIST_ID),
        name: '我喜欢的音乐',
        specialType: 5,
        trackCount: visible.length + this.faults.neteasePlaylistDeclaredExtra,
      }
      const owner = this.faults.neteaseLikedPlaylistOwner
      if (owner === 'self') liked.userId = Number(state.accountId)
      else if (owner === 'foreign') liked.userId = Number(state.accountId) + 1
      else if (owner === 'creator') liked.creator = { userId: Number(state.accountId) }
      const playlists = [
        liked,
        { id: Number(EMU_OTHER_PLAYLIST_ID), name: '自建歌单', specialType: 0, trackCount: 0, userId: Number(state.accountId) },
      ]
      if (this.faults.neteaseLikedPlaylistMissing) playlists.shift()
      const payload: Record<string, unknown> = {
        code: 200,
        more: offset + limit < playlists.length,
        playlist: playlists.slice(offset, offset + limit),
      }
      if (this.faults.neteasePlaylistPartial) payload.partial = true
      return payload
    }
    if (path === '/playlist/track/all') {
      // 仿真实桥 /playlist/track/all：按 offset/limit 切片，只服务「喜欢的音乐」歌单。
      if ((url.searchParams.get('id') ?? '') !== EMU_LIKED_PLAYLIST_ID) return { code: 404, message: '歌单不存在' }
      const requested = Math.max(1, Number(url.searchParams.get('limit') ?? '1000'))
      const limit = this.faults.neteasePlaylistPageSize > 0 ? this.faults.neteasePlaylistPageSize : requested
      const offset = Math.max(0, Number(url.searchParams.get('offset') ?? '0'))
      const songs = this.visibleLikedSongs(state).slice(offset, offset + limit).map(neteaseWire)
      const payload: Record<string, unknown> = { code: 200, songs, privileges: [] }
      if (songs.length === 0 && this.faults.neteasePlaylistEmptyPageMore) payload.more = true
      if (this.faults.neteasePlaylistPartial) payload.partial = true
      return payload
    }
    if (path === '/song/detail') {
      const ids = (url.searchParams.get('ids') ?? '').split(',').filter(Boolean)
      const songs = ids.map((id) => this.trackOf('netease', id)).filter((track): track is EmuTrack => Boolean(track))
      return { code: 200, songs: songs.map(neteaseWire) }
    }
    if (path === '/cloudsearch') {
      const query = url.searchParams.get('keywords') ?? ''
      const limit = Number(url.searchParams.get('limit') ?? '10')
      const songs = this.searchHits(state, query).slice(0, limit)
      return { code: 200, result: { songs: songs.map(neteaseWire) } }
    }
    return { code: 404, message: `未知网易云路径 ${path}` }
  }

  private readQq(path: string, url: URL, state: PlatformState, body: string): unknown {
    if (path === '/api/qq/login/status') {
      return state.bridgeLoggedIn
        ? { loggedIn: true, userId: Number(state.accountId), nickname: state.nickname }
        : { loggedIn: false }
    }
    if (path === '/api/qq/login/cookie') {
      state.bridgeLoggedIn = true
      return { loggedIn: true }
    }
    if (path === '/api/qq/playlist/tracks') {
      return {
        loggedIn: state.bridgeLoggedIn,
        playlist: { id: url.searchParams.get('id') ?? '', trackCount: state.favorites.length },
        trackIds: state.favorites.map((track) => track.id),
        tracks: state.favorites.map(qqWire),
      }
    }
    if (path === '/api/qq/search') {
      const query = url.searchParams.get('keywords') ?? ''
      const limit = Number(url.searchParams.get('limit') ?? '10')
      const songs = this.searchHits(state, query).slice(0, limit)
      return { songs: songs.map(qqWire) }
    }
    if (path === '/api/qq/playback/session') {
      if (this.faults.switchQqAccountOnSession) {
        // 桥在取会话票据时切号：写入前必须被发现并零写入中止。
        state.accountId = this.faults.switchQqAccountTo
      }
      return { accountToken: 'selftest-account-token' }
    }
    if (path === '/api/qq/song/like/check') {
      const parsed = parseJson(body) as { ids?: unknown }
      const ids = Array.isArray(parsed.ids) ? parsed.ids.map((value) => String(value)) : []
      const liked: Record<string, boolean> = {}
      for (const id of ids) liked[id] = state.favorites.some((track) => track.id === id)
      return { liked }
    }
    return { error: `未知 QQ 路径 ${path}` }
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return {}
  }
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks).toString('utf8')
}

function sodaWire(track: EmuTrack): Record<string, unknown> {
  return {
    id: Number(track.id),
    name: track.title,
    artists: [{ name: track.artist }],
    album: { name: track.album },
    duration: track.ms,
  }
}

function neteaseWire(track: EmuTrack): Record<string, unknown> {
  return {
    id: Number(track.id),
    name: track.title,
    ar: [{ name: track.artist }],
    al: { name: track.album },
    dt: track.ms,
  }
}

function qqWire(track: EmuTrack): Record<string, unknown> {
  return {
    id: track.id,
    qqId: track.qqId ? Number(track.qqId) : undefined,
    songType: track.songType ?? 0,
    name: track.title,
    singer: [{ name: track.artist }],
    album: { name: track.album },
    interval: Math.round(track.ms / 1000),
  }
}

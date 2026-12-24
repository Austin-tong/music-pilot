// 三平台扫码登录：二维码生成、状态轮询、本地会话保存与过期重登。
// 统一入口 startQr / pollQr，CLI 与本地网页共用。
import { createHash, randomBytes } from 'node:crypto'
import { HttpClient } from './httpc.ts'
import { Failure, check, type Platform } from '../core/core.ts'
import {
  SODA_API,
  SODA_PASSPORT_UA,
  SODA_SESSION_KEYS,
  QQ_BASE,
  NETEASE_BASE,
  assertBridgeTrusted,
  hasSodaSession,
  isSodaDeviceIdentity,
  newSodaDeviceIdentity,
  newSodaPassportSession,
  sodaPassportParams,
  qqClient,
  type SodaDeviceIdentity,
  type SodaPassportSession,
} from './platforms.ts'
import { checkQqQr, createQqQr } from './qqr.ts'
import { fileMode, loadJson, saveJson, sessionFile, statePath, withScopeLock } from '../core/store.ts'

export type QrStatus = 'waiting' | 'scanned' | 'confirmed' | 'expired' | 'failed'

export type QrHandle = {
  platform: Platform
  /** 轮询凭证：网易云 unikey、汽水 token、QQ qrsig。 */
  key: string
  /** 平台直接下发的二维码图片（data URL）。 */
  image: string | null
  /** 平台下发、需要本地渲染成二维码的地址。 */
  url: string | null
  createdAt: number
  expiresAt: number
  message: string
  soda?: {
    session: SodaPassportSession
    jar: Map<string, string>
    bridge: string | null
    /** 上游限流冷却截止时间（毫秒时间戳），冷却期内不再向上游发请求。 */
    cooldownUntil: number
    /** 轮询 `check_qrconnect` 时透传的 `is_frontier`：取自取码响应 `data.is_frontier`（上游没给时按 true）。 */
    isFrontier: boolean
  }
  netease?: { cookie: string | null }
  qq?: { bridgeCookie: string | null }
}

export type QrPoll = {
  status: QrStatus
  message: string
  cookie?: string
  nickname?: string
  /** 上游要求冷却多久再轮询（汽水限流）。 */
  retryAfterMs?: number
  /** 本次轮询是否处于上游限流冷却期（冷却期内没有向上游发任何请求）。 */
  cooling?: boolean
}

export type StoredSession = {
  platform: Platform
  cookie: string
  bridgeCookie?: string
  accountId?: string
  nickname?: string
  savedAt: number
  source: 'qr'
  /** 保活元数据（由 keepalive.ts 维护；重新扫码登录时会被整体清空）。 */
  /** 网易云：最近一次 /login/refresh 成功并落盘新 Cookie 的时间。 */
  lastRefreshedAt?: number
  /** 最近一次联网探活（QQ / 汽水，或网易云刷新后的账号复核）成功的时间。 */
  lastVerifiedAt?: number
  /** 会话已被上游判定失效，必须重新扫码；watch/doctor/网页据此暂停该平台。 */
  expired?: boolean
  expiredAt?: number
  expiredReason?: string
}

export type SessionPatch = Partial<
  Pick<StoredSession, 'cookie' | 'lastRefreshedAt' | 'lastVerifiedAt' | 'expired' | 'expiredAt' | 'expiredReason'>
>
/**
 * 会话身份快照：CAS 只认「登录身份」（Cookie + 账号 ID + 登录时间），不认保活元数据时间戳。
 * 保活元数据（lastRefreshedAt 等）允许在锁内基于磁盘最新会话合并，绝不因此判为「已换号」。
 */
export type SessionIdentity = { cookie: string; accountId: string | null; savedAt: number }
export function sessionIdentity(session: StoredSession): SessionIdentity {
  return { cookie: session.cookie, accountId: session.accountId ?? null, savedAt: session.savedAt }
}
export type SessionCas =
  | { ok: true; session: StoredSession }
  /** ok=false：磁盘会话已不存在（missing），或已被并发更新/换号（changed）——本次写入必须放弃。 */
  | { ok: false; session: StoredSession | null; reason: 'missing' | 'changed' }
function sessionScope(platform: Platform): string {
  return `session:${platform}`
}
/**
 * 只更新会话文件里的保活元数据（保留登录时间、账号与未提及的字段），并且是「比较并交换」：
 * 1) 先拿会话作用域文件锁（进程内队列 + 跨进程文件锁），与扫码登录的写入串行；
 * 2) 锁内重读磁盘最新会话，与调用方手里的身份快照逐项比对；
 * 3) 只要 Cookie / 账号 ID / 登录时间任意一项变了（期间有人重新扫码登录或换了号），
 *    就直接放弃本次写入，绝不把旧账号的 Cookie 或旧刷新时间盖到新会话上。
 * 原子落盘（临时文件 + rename），权限 0600。
 */
export async function patchSessionCas(platform: Platform, expected: SessionIdentity, patch: SessionPatch): Promise<SessionCas> {
  return withScopeLock(sessionScope(platform), async () => {
    const current = loadSession(platform)
    if (!current) return { ok: false, session: null, reason: 'missing' }
    const identity = sessionIdentity(current)
    if (identity.cookie !== expected.cookie || identity.accountId !== expected.accountId || identity.savedAt !== expected.savedAt) {
      return { ok: false, session: current, reason: 'changed' }
    }
    const next: StoredSession = { ...current, ...patch }
    check(typeof next.cookie === 'string' && next.cookie.length > 0, '会话 Cookie 为空，拒绝保存')
    saveJson(sessionFile(platform), next)
    return { ok: true, session: next }
  })
}

const QR_TTL_MS = { netease: 180_000, qq: 240_000, soda: 300_000 } as const
/**
 * 二维码轮询的默认间隔。汽水（api.qishui.com）对高频轮询敏感：约每 2 秒一次会触发
 * `error_code=7`，扫码确认后迟迟拿不到登录态。因此汽水默认放慢到 6 秒（5–8 秒区间内），
 * 网易云与 QQ 保持 3 秒。
 */
export const QR_POLL_INTERVAL_MS = { netease: 3_000, qq: 3_000, soda: 6_000 } as const
/**
 * 汽水上游限流（error_code=7）后的本地冷却时长：冷却期内后端不再向上游发任何请求。
 * 上游在响应里给的 `retry_after_ms=60000` 只是给客户端的提示；真按 60 秒冷却会把「扫码后确认」
 * 的窗口整段跳过，表现为一直卡在已扫码（上游 libresoda 实测踩过），因此本地只冷却 5 秒。
 */
export const SODA_RATE_LIMIT_COOLDOWN_MS = 5_000

/** 汽水设备身份落盘位置：`state/soda-device.json`（0600，原子写）。 */
export function sodaDeviceFile(): string {
  return statePath('soda-device.json')
}

/**
 * 读取（必要时首次生成并落盘）汽水扫码用的设备身份，跨二维码、跨重启复用同一套。
 * 跨进程用文件锁串行：避免两个进程同时首次取码各自生成一套身份互相覆盖。
 */
export async function loadSodaDeviceIdentity(): Promise<SodaDeviceIdentity> {
  return withScopeLock('soda-device', async () => {
    const file = sodaDeviceFile()
    let saved: unknown = null
    try {
      saved = loadJson<unknown>(file)
    } catch {
      // 文件损坏：设备身份只是随机串、不含任何凭证，重新生成并覆盖即可。
      process.stderr.write(`[警告] 汽水设备身份文件损坏，已重新生成：${file}\n`)
      saved = null
    }
    if (isSodaDeviceIdentity(saved)) {
      const identity: SodaDeviceIdentity = {
        device_id: saved.device_id,
        install_id: saved.install_id,
        ms_token: saved.ms_token,
        verify_portrait_id: saved.verify_portrait_id,
      }
      // 权限被改宽（组/其他可读写）时按 0600 重写，与其它状态文件保持一致。
      if (fileMode(file) !== 0o600) saveJson(file, identity)
      return identity
    }
    const fresh = newSodaDeviceIdentity()
    saveJson(file, fresh)
    return fresh
  })
}

/** 取码响应里的 `is_frontier` 原样透传给轮询；上游没给或格式不明时沿用历史取值 true。 */
function sodaFrontierFlag(value: unknown): boolean {
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return value !== 0
  if (typeof value === 'string') {
    const text = value.trim().toLowerCase()
    if (text === 'true' || text === '1') return true
    if (text === 'false' || text === '0') return false
  }
  return true
}

/**
 * 网易云 unikey 门禁：真实 api-enhanced 桥下发的是带连字符的标准 UUID
 * （例如 a42623d5-31f4-4ff4-b302-a7f8de94bd4f），因此必须放行 `-` 与 `_`。
 */
const NETEASE_UNIKEY = /^[A-Za-z0-9_-]{8,128}$/

export function isNeteaseUnikey(value: unknown): value is string {
  return typeof value === 'string' && NETEASE_UNIKEY.test(value)
}

function bizTraceId(): string {
  return randomBytes(4).toString('hex')
}

function decodePng(dataUrl: string, what: string): void {
  check(dataUrl.startsWith('data:image/png;base64,'), `${what}不是 PNG data URL，拒绝展示`)
  const bytes = Buffer.from(dataUrl.slice('data:image/png;base64,'.length), 'base64')
  check(bytes.length > 64 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47, `${what}不是合法 PNG`)
}

function asObject(value: unknown, what: string): Record<string, unknown> {
  check(value && typeof value === 'object' && !Array.isArray(value), `${what}不是对象，拒绝继续`)
  return value as Record<string, unknown>
}

// ───────────────────────── 网易云（本地 api-enhanced 桥） ─────────────────────────

async function startNetease(): Promise<QrHandle> {
  assertBridgeTrusted('netease', NETEASE_BASE)
  const client = new HttpClient({ base: NETEASE_BASE, headers: { Referer: 'https://music.163.com/' }, timeoutMs: 20_000 })
  const keyPayload = asObject(await client.get('/login/qr/key'), '网易云二维码 key 响应')
  const keyData = asObject(keyPayload.data, '网易云二维码 key 数据')
  const unikey = keyData.unikey
  check(typeof unikey === 'string' && isNeteaseUnikey(unikey), '网易云未下发可用的 unikey')
  const createPayload = asObject(await client.get('/login/qr/create', { key: unikey, qrimg: 'true' }), '网易云二维码响应')
  const createData = asObject(createPayload.data, '网易云二维码数据')
  const image = createData.qrimg
  check(typeof image === 'string', '网易云未下发二维码图片')
  decodePng(image, '网易云二维码')
  const now = Date.now()
  return {
    platform: 'netease',
    key: unikey,
    image,
    url: null,
    createdAt: now,
    expiresAt: now + QR_TTL_MS.netease,
    message: '请用网易云音乐 App 扫码并确认登录',
    netease: { cookie: null },
  }
}

async function pollNetease(handle: QrHandle): Promise<QrPoll> {
  const client = new HttpClient({ base: NETEASE_BASE, headers: { Referer: 'https://music.163.com/' }, timeoutMs: 20_000 })
  const payload = asObject(await client.get('/login/qr/check', { key: handle.key }), '网易云扫码状态响应')
  const code = payload.code
  check(typeof code === 'number', '网易云扫码状态缺少 code')
  if (code === 800) return { status: 'expired', message: '二维码已过期，请重新生成' }
  if (code === 801) return { status: 'waiting', message: '等待扫码' }
  if (code === 802) return { status: 'scanned', message: '已扫码，请在手机上确认' }
  if (code !== 803) return { status: 'failed', message: `网易云扫码失败（code=${String(code)}）` }
  const bodyCookie = typeof payload.cookie === 'string' ? payload.cookie : ''
  const cookie = bodyCookie.includes('MUSIC_U=') ? bodyCookie : client.cookieHeader()
  check(cookie.includes('MUSIC_U='), '网易云已确认但未拿到 MUSIC_U，会话不可用')
  if (handle.netease) handle.netease.cookie = cookie
  return { status: 'confirmed', message: '登录成功', cookie }
}

// ───────────────────────── 汽水（护照扫码） ─────────────────────────

type PassportResult = { payload: Record<string, unknown> }

async function passportDirect(
  session: SodaPassportSession,
  jar: Map<string, string>,
  method: 'GET' | 'POST',
  path: string,
  extra: Record<string, string>,
  form: Record<string, string> | null,
): Promise<PassportResult> {
  const biz = bizTraceId()
  const client = new HttpClient({
    base: SODA_API,
    jar,
    headers: {
      Accept: 'application/json, text/javascript',
      'User-Agent': SODA_PASSPORT_UA,
      'x-tt-passport-verify-portrait': session.verify_portrait_id,
      'x-tt-passport-trace-id': biz,
    },
    params: () => sodaPassportParams(session, biz),
    timeoutMs: 30_000,
  })
  const payload =
    method === 'GET'
      ? await client.get(path, extra)
      : await client.post(path, extra, form ? { kind: 'form', value: form } : undefined)
  return { payload: asObject(payload, '汽水护照响应') }
}

/** 本地桥模式：请求交给跑着官方安全组件的页面代发，Cookie 留在那个上下文里。 */
async function passportBridge(
  endpoint: string,
  session: SodaPassportSession,
  jar: Map<string, string>,
  method: 'GET' | 'POST',
  path: string,
  extra: Record<string, string>,
  form: Record<string, string> | null,
): Promise<PassportResult> {
  const biz = bizTraceId()
  const params = new URLSearchParams({ ...sodaPassportParams(session, biz), ...extra })
  const url = `${SODA_API}${path}?${params.toString()}`
  const headers: Record<string, string> = {
    Accept: 'application/json, text/javascript',
    'User-Agent': SODA_PASSPORT_UA,
    'x-tt-passport-verify-portrait': session.verify_portrait_id,
    'x-tt-passport-trace-id': biz,
  }
  let body: string | null = null
  if (form) {
    body = new URLSearchParams(form).toString()
    headers['Content-Type'] = 'application/x-www-form-urlencoded'
    headers['x-ss-stub'] = createHash('md5').update(body).digest('hex').toUpperCase()
  }
  let response: Response
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ method, url, headers, body, msToken: session.ms_token }),
      redirect: 'error',
      signal: AbortSignal.timeout(300_000),
    })
  } catch (error) {
    throw new Failure(`汽水扫码本地桥不可用：${(error as Error).message}`)
  }
  check(response.ok, `汽水扫码本地桥返回 HTTP ${response.status}`)
  const result = asObject(await response.json(), '汽水扫码本地桥响应')
  check(result.ok === true, `汽水扫码本地桥拒绝请求：${String(result.error ?? '未知原因')}`)
  jar.clear()
  for (const item of Array.isArray(result.cookies) ? result.cookies : []) {
    const pair = asObject(item, '汽水扫码本地桥 Cookie')
    if (typeof pair.name === 'string' && typeof pair.value === 'string') jar.set(pair.name, pair.value)
  }
  const text = typeof result.body === 'string' ? result.body : ''
  check(text.trim().length > 0, '汽水扫码本地桥返回空响应，不能当作未登录')
  let payload: unknown
  try {
    payload = JSON.parse(text)
  } catch {
    throw new Failure('汽水扫码本地桥返回的不是 JSON')
  }
  return { payload: asObject(payload, '汽水护照响应') }
}

async function sodaPassport(
  handle: QrHandle,
  method: 'GET' | 'POST',
  path: string,
  extra: Record<string, string>,
  form: Record<string, string> | null,
  attemptJar?: Map<string, string>,
): Promise<PassportResult> {
  const soda = handle.soda
  check(soda, '汽水扫码会话缺失')
  const jar = attemptJar ?? soda.jar
  return soda.bridge
    ? passportBridge(soda.bridge, soda.session, jar, method, path, extra, form)
    : passportDirect(soda.session, jar, method, path, extra, form)
}

const SODA_LOGIN_HOSTS = new Set(['api.qishui.com', 'bff-pc.qishui.com', 'auth.zijieapi.com'])
const SODA_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])

function sodaLoginUrl(value: string, base?: URL): URL | null {
  try {
    const url = new URL(value, base)
    return url.protocol === 'https:' && !url.port && !url.username && !url.password && SODA_LOGIN_HOSTS.has(url.hostname)
      ? url : null
  } catch {
    return null
  }
}

type SodaSetCookie = { name: string; value: string; domain: string | null; expired: boolean }

/**
 * 按 RFC 6265 解析一条 Set-Cookie：
 * - 属性名与等号两侧允许空白（`Domain = other.invalid` 必须被识别，不能漏识别而退化成 host-only）；
 * - 同名属性后出现者覆盖先出现者：多个 Domain 取最后一个，空值按 RFC 忽略该属性；
 * - Max-Age 优先于 Expires；`Max-Age<=0`（含负数）或 Expires 早于当前时间都是撤销；
 *   非数字的 Max-Age、解析失败的 Expires 按 RFC 忽略该属性。
 */
function parseSodaSetCookie(raw: string): SodaSetCookie | null {
  const [pair = '', ...attributes] = raw.split(';')
  const index = pair.indexOf('=')
  if (index <= 0) return null
  const name = pair.slice(0, index).trim()
  if (!name) return null
  const value = pair.slice(index + 1).trim()
  let domain: string | null = null
  let maxAge: number | null = null
  let expires: number | null = null
  for (const attribute of attributes) {
    const eq = attribute.indexOf('=')
    const key = (eq < 0 ? attribute : attribute.slice(0, eq)).trim().toLowerCase()
    const text = eq < 0 ? '' : attribute.slice(eq + 1).trim()
    if (key === 'domain') {
      if (text !== '') domain = text.toLowerCase().replace(/^\./, '')
    } else if (key === 'max-age') {
      if (/^-?\d+$/.test(text)) maxAge = Number(text)
    } else if (key === 'expires') {
      const parsed = Date.parse(text)
      if (text !== '' && !Number.isNaN(parsed)) expires = parsed
    }
  }
  const expired = maxAge !== null ? maxAge <= 0 : expires !== null && expires <= Date.now()
  return { name, value, domain, expired }
}

/** RFC 6265 域匹配：host 等于 domain，或 host 以 "." + domain 结尾。 */
function sodaDomainMatches(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`)
}

/**
 * 这条 Set-Cookie 能不能进 api.qishui.com 的扁平罐子（只看域名规则，与状态码无关）：
 * - 带 Domain 时先按 RFC 6265 校验：Domain 必须域匹配下发它的那一跳，否则整条 Cookie 作废
 *   （不得因为没识别出属性而退化成 host-only）；
 * - 同源跳（api.qishui.com）：host-only、Domain=qishui.com、Domain=api.qishui.com 都有效；
 * - 其它白名单跳：只有显式 Domain=qishui.com、且该跳自身就在 qishui.com 域下才有效
 *   （bff-pc.qishui.com 可以，auth.zijieapi.com 不能替 qishui.com 下发 Cookie）；
 *   跨源的 host-only Cookie 一律不进罐子。
 */
function sodaCookieAllowed(url: URL, sameOrigin: boolean, domain: string | null): boolean {
  if (domain !== null && !sodaDomainMatches(url.hostname, domain)) return false
  if (sameOrigin) return domain === null || domain === 'qishui.com' || domain === url.hostname
  return domain === 'qishui.com' && url.hostname.endsWith('.qishui.com')
}

/** Follow each approved hop explicitly. The flat passport jar belongs to its original origin only. */
async function finishSodaRedirect(rawUrl: string, jar: Map<string, string>): Promise<{ cookie: string } | { reason: string }> {
  const origin = new URL(SODA_API).origin
  // The caller supplies the attempt-local jar, never the handle's shared jar.
  const client = new HttpClient({ base: SODA_API, jar })
  const signal = AbortSignal.timeout(15_000)
  let url = sodaLoginUrl(rawUrl)
  for (let hop = 0; hop < 5; hop += 1) {
    if (!url) return { reason: '已拒绝不在 HTTPS 白名单内的确认跳转' }
    const sameOrigin = url.origin === origin
    const headers: Record<string, string> = { 'User-Agent': SODA_PASSPORT_UA }
    if (sameOrigin && jar.size > 0) headers.Cookie = client.cookieHeader()
    let response: Response
    try {
      response = await fetch(url, { headers, redirect: 'manual', signal })
      await response.body?.cancel()
    } catch {
      return { reason: '确认跳转请求失败或超时' }
    }
    // 先按域名规则收本跳的 Set-Cookie（跳转链与终点都算，终点 4xx/5xx 也算），再看状态码：
    // 登录态常常只随跳转链或终点响应头下发，而终点本身没有网页（next 指向 api.qishui.com 根路径 → 404）。
    for (const raw of response.headers.getSetCookie()) {
      const parsed = parseSodaSetCookie(raw)
      if (!parsed || !sodaCookieAllowed(url, sameOrigin, parsed.domain)) continue
      // Max-Age<=0 或 Expires 已过期是撤销：必须把这个键从罐子里删掉，绝不能当有效会话。
      if (parsed.expired) client.setCookie(parsed.name, '')
      else client.setCookie(parsed.name, parsed.value)
    }
    const cookie = client.cookieHeader()
    if (response.ok) {
      if (!hasSodaSession(cookie)) return { reason: '确认跳转未返回有效会话 Cookie' }
      return { cookie }
    }
    if (SODA_REDIRECT_STATUSES.has(response.status)) {
      const location = response.headers.get('location')
      if (!location) return { reason: '确认跳转缺少 Location' }
      url = sodaLoginUrl(location, url)
      continue
    }
    // 终点既非 2xx 也非重定向（典型就是 404）：同源罐子里已经有有效会话就算登录成功，否则才判失败。
    if (hasSodaSession(cookie)) return { cookie }
    return { reason: `确认跳转返回 HTTP ${response.status}` }
  }
  return { reason: '确认跳转次数超限' }
}

async function startSoda(): Promise<QrHandle> {
  // 设备身份跨二维码、跨重启复用：每次取码都换新身份会在扫码确认阶段被上游判 error_code=7。
  const session = newSodaPassportSession(await loadSodaDeviceIdentity())
  const jar = new Map<string, string>()
  const bridge = process.env.MUSICPILOT_SODA_PASSPORT_BRIDGE ?? null
  const handle: QrHandle = {
    platform: 'soda',
    key: '',
    image: null,
    url: null,
    createdAt: Date.now(),
    expiresAt: Date.now() + QR_TTL_MS.soda,
    message: '请用汽水音乐 App 扫码并确认登录',
    soda: { session, jar, bridge, cooldownUntil: 0, isFrontier: true },
  }
  const { payload } = await sodaPassport(handle, 'GET', '/passport/web/get_qrcode/', {
    next: SODA_API,
    need_logo: 'false',
    need_short_url: 'false',
    is_new_login: '1',
  }, null)
  const data = asObject(payload.data ?? {}, '汽水二维码数据')
  if (handle.soda) handle.soda.isFrontier = sodaFrontierFlag(data.is_frontier)
  const token = typeof data.token === 'string' ? data.token.trim() : ''
  const errorCode = Number(data.error_code ?? 0)
  check(payload.message === 'success' && errorCode === 0 && token.length > 0, `汽水二维码创建失败（error_code=${String(data.error_code ?? '空')}）`)
  session.token = token
  const expire = Number(data.expire_time ?? 0)
  session.expire_time = Number.isFinite(expire) ? expire : 0
  handle.key = token
  handle.expiresAt = session.expire_time > 1e12 ? session.expire_time : session.expire_time > 1e9 ? session.expire_time * 1000 : handle.createdAt + QR_TTL_MS.soda
  const qrUrl = typeof data.qrcode_index_url === 'string' ? data.qrcode_index_url : ''
  if (qrUrl && sodaLoginUrl(qrUrl)) handle.url = qrUrl
  if (typeof data.qrcode === 'string' && data.qrcode.trim()) {
    const pngPrefix = 'data:image/png;base64,'
    const value = data.qrcode.trim()
    const image = value.startsWith(pngPrefix) ? value : `${pngPrefix}${value}`
    try {
      decodePng(image, '汽水二维码图片')
      handle.image = image
      handle.url = null
    } catch (error) {
      if (!handle.url) throw error
    }
  }
  check(handle.image || handle.url, '汽水未返回可用的官方二维码图片或地址，拒绝重写')
  return handle
}

function sodaFailureSummary(description: unknown): string {
  // Classify a bounded prefix; never interpolate free-form upstream text or credentials.
  const text = typeof description === 'string' ? description.slice(0, 160) : ''
  if (/验证失败|认证失败/.test(text)) return '验证失败'
  if (/访问太频繁|操作频繁/.test(text)) return '访问过于频繁'
  if (/参数错误|参数无效/.test(text)) return '请求参数无效'
  if (/系统繁忙|服务繁忙/.test(text)) return '服务繁忙，请稍后重试'
  return '上游拒绝扫码请求'
}

async function pollSoda(handle: QrHandle): Promise<QrPoll> {
  const session = handle.soda?.session
  check(session && session.token, '汽水扫码会话缺少 token，请重新生成二维码')
  const soda = handle.soda
  check(soda, '汽水扫码会话缺失')
  // 冷却期门禁：上游限流后必须等满冷却，冷却期内绝不向上游发请求（否则只会把限流越拖越久）。
  const coolingMs = soda.cooldownUntil - Date.now()
  if (coolingMs > 0) {
    const seconds = Math.ceil(coolingMs / 1000)
    return {
      status: 'waiting',
      message: `汽水上游限流冷却中，还需 ${String(seconds)} 秒（冷却期内不再向上游发请求）`,
      retryAfterMs: coolingMs,
      cooling: true,
    }
  }
  // HTTP/JSON 失败不得污染同一 handle；历史登录 Cookie 不作为当前确认的凭证。
  const attemptJar = new Map(soda.jar)
  for (const key of SODA_SESSION_KEYS) attemptJar.delete(key)
  const { payload } = await sodaPassport(handle, 'POST', '/passport/web/check_qrconnect/', {}, {
    need_logo: 'false',
    need_short_url: 'false',
    // 取码响应给什么就原样透传什么；只有明确为 false 才发 false（老句柄或上游缺字段时仍发 true）。
    is_frontier: soda.isFrontier === false ? 'false' : 'true',
    token: session.token,
    is_new_login: '1',
    next: SODA_API,
  }, attemptJar)
  const data = asObject(payload.data ?? {}, '汽水扫码状态数据')
  const rawStatus = typeof data.status === 'string' || typeof data.status === 'number' ? String(data.status) : ''
  const errorCode = Number(data.error_code ?? 0)
  // 本地桥返回的是整个浏览器快照：只把本轮新出现或变化的会话 Cookie 当作凭证。
  if (soda.bridge) {
    const previous = soda.jar
    soda.jar = new Map(attemptJar)
    for (const key of SODA_SESSION_KEYS) {
      if (attemptJar.get(key) === previous.get(key)) attemptJar.delete(key)
    }
  } else {
    soda.jar = new Map(attemptJar)
    for (const key of SODA_SESSION_KEYS) soda.jar.delete(key)
  }
  if (errorCode === 2 || ['expired', 'expire', 'timeout'].includes(rawStatus)) {
    return { status: 'expired', message: '二维码已过期，请重新生成' }
  }
  if (errorCode === 7) {
    soda.cooldownUntil = Date.now() + SODA_RATE_LIMIT_COOLDOWN_MS
    const seconds = Math.round(SODA_RATE_LIMIT_COOLDOWN_MS / 1000)
    return {
      status: 'waiting',
      message: `汽水上游限流（error_code=7），已进入 ${String(seconds)} 秒冷却，冷却期内不再轮询上游`,
      retryAfterMs: SODA_RATE_LIMIT_COOLDOWN_MS,
      cooling: true,
    }
  }
  if (errorCode === 2046) {
    return {
      status: 'failed',
      message: '汽水要求二次验证（error_code=2046）。本版本未实现验证窗口，请改用本地桥签名页（MUSICPILOT_SODA_PASSPORT_BRIDGE）或稍后重试。',
    }
  }
  const redirectUrl = typeof data.redirect_url === 'string' ? data.redirect_url : ''
  if (rawStatus === 'confirmed' || rawStatus === '3' || redirectUrl) {
    // Never surface an arbitrary upstream string (it may contain a token or personal data).
    const safeStatus = /^(?:\d{1,3}|confirmed|scanned|waiting|new|success)$/.test(rawStatus) ? rawStatus : rawStatus ? '已脱敏' : '空'
    const failure = (reason: string): QrPoll => ({ status: 'failed', message: `汽水未取得有效会话 Cookie（rawStatus=${safeStatus}）：${reason}` })
    if (errorCode !== 0 || payload.message !== 'success') return failure('上游同时报告了异常状态')
    if (rawStatus !== 'confirmed' && rawStatus !== '3') return failure('上游提供了跳转地址，但未确认登录')
    if (redirectUrl) {
      if (soda.bridge) return failure('本地桥的确认跳转无法在桥外安全复核')
      const result = await finishSodaRedirect(redirectUrl, attemptJar)
      return 'cookie' in result ? { status: 'confirmed', message: '登录成功', cookie: result.cookie } : failure(result.reason)
    }
    const cookie = new HttpClient({ base: SODA_API, jar: attemptJar }).cookieHeader()
    if (hasSodaSession(cookie)) return { status: 'confirmed', message: '登录成功', cookie }
    return failure('本轮未返回有效会话 Cookie，也未提供确认跳转地址')
  }
  if (errorCode !== 0) {
    const safeCode = Number.isSafeInteger(errorCode) ? errorCode : '无效'
    return { status: 'failed', message: `汽水扫码失败（error_code=${safeCode}）：${sodaFailureSummary(data.description)}` }
  }
  if (rawStatus === 'scanned' || rawStatus === '2') return { status: 'scanned', message: '已扫码，请在手机上确认' }
  return { status: 'waiting', message: '等待扫码' }
}

// ───────────────────────── QQ（ptlogin2 → 本地桥写入票据） ─────────────────────────

async function startQq(): Promise<QrHandle> {
  assertBridgeTrusted('qq', QQ_BASE)
  const { key, image } = await createQqQr()
  const now = Date.now()
  return {
    platform: 'qq',
    key,
    image,
    url: null,
    createdAt: now,
    expiresAt: now + QR_TTL_MS.qq,
    message: '请用 QQ 扫码并确认登录',
    qq: { bridgeCookie: null },
  }
}

async function pollQq(handle: QrHandle): Promise<QrPoll> {
  const state = await checkQqQr(handle.key)
  if (state.status !== 'confirmed') {
    return state.status === 'expired'
      ? { status: 'expired', message: '二维码已过期，请重新生成' }
      : state.status === 'scanned'
        ? { status: 'scanned', message: '已扫码，请在手机上确认' }
        : { status: 'waiting', message: '等待扫码' }
  }
  const jar = new Map<string, string>()
  const client = qqClient('', jar)
  const result = asObject(await client.post('/api/qq/login/cookie', undefined, { kind: 'json', value: { cookie: state.cookie } }), 'QQ 桥写入票据响应')
  check(result.error === undefined && result.success !== false, `QQ 桥拒绝登录票据：${String(result.error ?? '未知原因')}`)
  if (handle.qq) handle.qq.bridgeCookie = client.cookieHeader()
  return { status: 'confirmed', message: '登录成功', cookie: state.cookie, nickname: state.nickname }
}

// ───────────────────────── 统一入口 ─────────────────────────

export async function startQr(platform: Platform): Promise<QrHandle> {
  if (platform === 'netease') return startNetease()
  if (platform === 'soda') return startSoda()
  return startQq()
}

export async function pollQr(handle: QrHandle): Promise<QrPoll> {
  if (Date.now() > handle.expiresAt && handle.platform !== 'soda') {
    return { status: 'expired', message: '二维码已过期，请重新生成' }
  }
  if (handle.platform === 'netease') return pollNetease(handle)
  if (handle.platform === 'soda') return pollSoda(handle)
  return pollQq(handle)
}

// ───────────────────────── 会话保存与读取 ─────────────────────────

/**
 * 扫码登录成功后整体覆盖会话文件（保活元数据随之清空）。
 * 与保活的 CAS 写入共用同一把会话作用域锁：正在进行的旧刷新要么先落盘、要么在锁内被发现已换号而放弃，
 * 绝不会在登录之后把旧账号的 Cookie 写回来。
 */
export async function saveSession(
  platform: Platform,
  cookie: string,
  extra: { bridgeCookie?: string; accountId?: string; nickname?: string } = {},
): Promise<StoredSession> {
  check(cookie.trim().length > 0, '会话 Cookie 为空，拒绝保存')
  const session: StoredSession = {
    platform,
    cookie,
    ...(extra.bridgeCookie ? { bridgeCookie: extra.bridgeCookie } : {}),
    ...(extra.accountId ? { accountId: extra.accountId } : {}),
    ...(extra.nickname ? { nickname: extra.nickname } : {}),
    savedAt: Date.now(),
    source: 'qr',
  }
  return withScopeLock(sessionScope(platform), async () => {
    saveJson(sessionFile(platform), session)
    return session
  })
}

export function loadSession(platform: Platform): StoredSession | null {
  const session = loadJson<StoredSession>(sessionFile(platform))
  if (!session) return null
  check(session.platform === platform && typeof session.cookie === 'string' && session.cookie.length > 0, `会话文件与平台不符：${sessionFile(platform)}`)
  return session
}

export function requireSession(platform: Platform): StoredSession {
  const session = loadSession(platform)
  check(session, `${platform} 尚未登录，请先执行：npm run cli -- login ${platform}`)
  return session
}

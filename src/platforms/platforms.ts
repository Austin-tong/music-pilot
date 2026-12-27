// 平台端点、请求参数与客户端工厂。所有 base 地址都可用环境变量覆盖（离线自测用回环地址）。
import { readFileSync, readdirSync, readlinkSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { randomBytes } from 'node:crypto'
import { AuthFailure, HttpClient, type Signer } from './httpc.ts'
import { Failure, check, type Platform } from '../core/core.ts'

export const SODA_API = process.env.MUSICPILOT_SODA_BASE ?? 'https://api.qishui.com'
/**
 * 汽水搜索走安卓端接口，路径固定为 `/luna/search/track`（由适配器拼接）。
 * 因此 base 必须是「不含 /luna 的站点根」；这里把用户误填的尾部 /luna 去掉，避免拼出 /luna/luna/...。
 */
export const SODA_SEARCH_API = (process.env.MUSICPILOT_SODA_SEARCH_BASE ?? 'https://api.qishui.com').replace(/\/luna\/*$/, '')
export const NETEASE_BASE = process.env.MUSICPILOT_NETEASE_BASE ?? 'http://127.0.0.1:3000'
export const QQ_BASE = process.env.MUSICPILOT_QQ_BASE ?? 'http://127.0.0.1:3000'

const UA_PC = process.env.MUSICPILOT_SODA_UA ?? 'LunaPC/3.3.0(359450208)'
const UA_ANDROID =
  process.env.MUSICPILOT_SODA_SEARCH_UA ??
  'com.luna.music/100198030 (Linux; U; Android 15; zh_CN_#Hans; ABR-AL80; Build/V417IR;tt-ok/3.12.13.19)'
const UA_WEB = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36'

/** 汽水 PC 端公共参数（与官方客户端一致的字段集合）。 */
export function sodaPcParams(): Record<string, string> {
  const device = deviceStamp()
  return {
    aid: '386088',
    app_name: 'luna_pc',
    region: 'cn',
    geo_region: 'cn',
    os_region: 'cn',
    sim_region: '',
    device_id: device.deviceId,
    cdid: '',
    iid: device.iid,
    version_name: '3.3.0',
    version_code: '30030000',
    channel: 'official',
    build_mode: 'master',
    network_carrier: '',
    ac: 'wifi',
    tz_name: 'Asia/Shanghai',
    resolution: '',
    device_platform: 'windows',
    device_type: 'Windows',
    os_version: 'Windows 11',
    fp: device.fp,
  }
}

/** 汽水 Android 搜索接口公共参数（搜索只有 Android 路径可用）。 */
export function sodaSearchParams(): Record<string, string> {
  return {
    device_platform: 'android',
    os: 'android',
    ssmix: 'a',
    channel: 'xiaomi_8478_64',
    aid: '386088',
    app_name: 'luna',
    version_code: '100198030',
    version_name: '19.8.0',
    manifest_version_code: '100198030',
    update_version_code: '100198030',
    resolution: '1080*1920',
    dpi: '480',
    device_type: 'ABR-AL80',
    device_brand: 'HUAWEI',
    language: 'zh',
    os_api: '35',
    os_version: '15',
    ac: 'wifi',
    device_model: 'ABR-AL80',
    tz_name: 'Asia/Shanghai',
    tz_offset: '28800',
    package: 'com.luna.music',
    sim_region: 'cn',
    iid: '2204957404569386',
    device_id: '2204957404565290',
    _rticket: String(Date.now()),
  }
}

let stamp: { deviceId: string; iid: string; fp: string } | null = null

/** 设备指纹：优先取环境变量（须与签名器一致），否则本进程生成一次。 */
export function deviceStamp(): { deviceId: string; iid: string; fp: string } {
  if (stamp) return stamp
  const ms = String(Date.now())
  stamp = {
    deviceId: process.env.SODA_DEVICE_ID ?? ms,
    iid: process.env.SODA_IID ?? `${ms}1`,
    fp: process.env.SODA_FP ?? ms,
  }
  return stamp
}

/** 汽水应用级签名服务：POST {url,method,body,headers,ts_ms} → {ok,headers,ms_token,a_bogus}。 */
export function sodaSigner(): Signer | undefined {
  const endpoint = process.env.QISHUI_SIGNER_URL
  if (!endpoint) return undefined
  const token = process.env.QISHUI_SIGNER_TOKEN
  return async (req) => {
    let response: Response
    try {
      response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ url: req.url, method: req.method, body: req.body, headers: req.headers, ts_ms: req.tsMs }),
        redirect: 'error',
        signal: AbortSignal.timeout(20_000),
      })
    } catch (error) {
      throw new Failure(`汽水签名服务不可用，写请求已拒绝（未发出任何写入）：${(error as Error).message}`)
    }
    if (!response.ok) throw new Failure(`汽水签名服务返回 HTTP ${response.status}，写请求已拒绝（未发出任何写入）`)
    let payload: Record<string, unknown>
    try {
      payload = (await response.json()) as Record<string, unknown>
    } catch {
      throw new Failure('汽水签名服务返回的不是 JSON，写请求已拒绝（未发出任何写入）')
    }
    check(payload.ok === true, `汽水签名服务拒绝签名：${String(payload.error ?? '未知原因')}（未发出任何写入）`)
    const nested = (payload.headers ?? {}) as Record<string, unknown>
    const flat: Record<string, string> = {}
    for (const [key, value] of Object.entries(payload)) {
      if (key === 'headers' || key === 'ok') continue
      if (typeof value === 'string' && value) flat[key] = value
    }
    for (const [key, value] of Object.entries(nested)) {
      if (typeof value === 'string' && value) flat[key] = value
    }
    const signed: Record<string, string> = {}
    for (const [key, value] of Object.entries(flat)) {
      if (key === 'ms_token' || key === 'a_bogus') continue
      signed[key] = value
    }
    const hasHelios = Object.keys(signed).some((key) => key.toLowerCase() === 'x-helios')
    check(hasHelios, '汽水签名服务未返回 x-helios，写请求已拒绝（未发出任何写入）')
    const extra = new URLSearchParams()
    if (flat.ms_token) extra.set('ms_token', flat.ms_token)
    if (flat.a_bogus) extra.set('a_bogus', flat.a_bogus)
    if ([...extra].length > 0) {
      const url = new URL(req.url)
      for (const [key, value] of extra) url.searchParams.set(key, value)
      signed.url = url.toString()
    }
    return signed
  }
}

export function sodaRequireSigner(): boolean {
  return (process.env.MUSICPILOT_SODA_REQUIRE_SIGNER ?? '1') !== '0'
}

export function sodaClient(cookie: string): HttpClient {
  const signer = sodaSigner()
  return new HttpClient({
    base: SODA_API,
    platform: 'soda',
    cookie,
    headers: {
      Accept: 'application/json, text/javascript',
      'User-Agent': UA_PC,
      'x-luna-background-type': 'foreground',
      'x-luna-is-background-req': '0',
      'x-luna-is-local-user': '1',
    },
    params: sodaPcParams,
    signer,
    requireSignatureForPost: sodaRequireSigner(),
    bodyStub: true,
    timeoutMs: 20_000,
  })
}

export function sodaSearchClient(cookie: string): HttpClient {
  return new HttpClient({
    base: SODA_SEARCH_API,
    platform: 'soda',
    cookie,
    headers: { 'User-Agent': UA_ANDROID, 'content-type': 'application/json; charset=UTF-8' },
    params: sodaSearchParams,
    timeoutMs: 20_000,
  })
}

export function neteaseClient(cookie: string): HttpClient {
  return new HttpClient({
    base: NETEASE_BASE,
    platform: 'netease',
    cookie,
    headers: { Referer: 'https://music.163.com/', 'User-Agent': UA_WEB, Accept: 'application/json' },
    timeoutMs: 20_000,
  })
}

/** QQ 走本地桥（simple-music）；Cookie 罐由调用方持有，登录票据写入后复用。 */
export function qqClient(cookie: string, jar?: Map<string, string>): HttpClient {
  return new HttpClient({
    base: QQ_BASE,
    platform: 'qq',
    cookie,
    jar,
    headers: { Referer: 'https://y.qq.com/', 'User-Agent': UA_WEB, Accept: 'application/json' },
    timeoutMs: 30_000,
  })
}

/** 汽水/网易云/QQ 的写请求体都是 JSON；这里统一成 HttpClient 的 Body。 */
export function jsonBody(value: unknown): { kind: 'json'; value: unknown } {
  return { kind: 'json', value }
}

// ───────────────────────── 本地桥可信性检查（沿用 cn.1 的 bridge.ts 思路） ─────────────────────────

export function recognised(platform: Platform, repo: unknown): boolean {
  const expected = platform === 'qq' ? 'yyyangshenghao/simple-music' : 'neteasecloudmusicapienhanced/api-enhanced'
  if (typeof repo !== 'string') return false
  return repo.toLowerCase().replace(/^git\+/, '').replace(/\.git$/, '') === `https://github.com/${expected}`
}

/**
 * 只信任本机回环端口上、且仓库与运行入口都可核对的桥进程。
 * 返回 `pid-inode`，无法确认时返回 undefined（调用方据此决定拒绝或告警）。
 */
export function bridgeOwner(platform: Platform, port: number): string | undefined {
  if (process.platform !== 'linux') return undefined
  try {
    const hex = port.toString(16).toUpperCase().padStart(4, '0')
    const rows = readFileSync('/proc/net/tcp', 'utf8')
      .trim()
      .split('\n')
      .map((line) => line.trim().split(/\s+/))
      .filter((row) => row[1] === `0100007F:${hex}` && row[3] === '0A')
    if (rows.length !== 1 || Number(rows[0][7]) !== process.getuid?.()) return undefined
    for (const pid of readdirSync('/proc').filter((name) => /^\d+$/.test(name))) {
      try {
        const root = `/proc/${pid}`
        if (statSync(root).uid !== process.getuid?.() || readlinkSync(`${root}/exe`) !== process.execPath) continue
        const holds = readdirSync(`${root}/fd`).some((fd) => {
          try {
            return readlinkSync(`${root}/fd/${fd}`) === `socket:[${rows[0][9]}]`
          } catch {
            return false
          }
        })
        if (!holds) continue
        const cwd = readlinkSync(`${root}/cwd`)
        const file = `${cwd}/package.json`
        if ([cwd, file].some((path) => statSync(path).mode & 0o022)) continue
        const pkg = JSON.parse(readFileSync(file, 'utf8')) as { repository?: { url?: string } | string }
        const repo = typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url
        if (!recognised(platform, repo)) continue
        const entry = readFileSync(`${root}/cmdline`, 'utf8').split('\0')[1]
        if (!entry || !resolve(cwd, entry).startsWith(`${cwd}/`)) continue
        return `${pid}-${rows[0][9]}`
      } catch {
        // 进程在扫描期间退出，继续看下一个。
      }
    }
  } catch {
    return undefined
  }
  return undefined
}

export type TrustMode = 'off' | 'warn' | 'enforce'

export function trustMode(): TrustMode {
  const value = (process.env.MUSICPILOT_TRUST_BRIDGE ?? 'warn').toLowerCase()
  return value === '1' || value === 'enforce' ? 'enforce' : value === '0' || value === 'off' ? 'off' : 'warn'
}

export function supportsBridgeOwnerCheck(): boolean {
  return process.platform === 'linux'
}

export function isLoopbackBase(base: string): boolean {
  try {
    const { hostname } = new URL(base)
    return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]'
  } catch {
    return false
  }
}

const nonLinuxTrustNoted = new Set<string>()

/** 发任何带凭证的请求之前调用：把不可信的本地桥挡在凭证之外。 */
export function assertBridgeTrusted(platform: Platform, base: string): void {
  const mode = trustMode()
  if (mode === 'off') return
  let url: URL
  try {
    url = new URL(base)
  } catch {
    throw new Failure(`桥地址不合法：${base}`)
  }
  if (!isLoopbackBase(base)) return
  if (!supportsBridgeOwnerCheck()) {
    const key = `${platform}:${base}`
    if (!nonLinuxTrustNoted.has(key)) {
      nonLinuxTrustNoted.add(key)
      process.stderr.write(`[提示] 当前平台不支持 /proc 进程归属校验，已放行本机回环 ${platform} 桥（${base}）；如不希望提示可设置 MUSICPILOT_TRUST_BRIDGE=off\n`)
    }
    return
  }
  const port = Number(url.port || '80')
  const owner = bridgeOwner(platform, port)
  if (owner) return
  const message = `本地 ${platform} 桥（${base}）无法确认为可信进程（未找到可核对的仓库与入口）`
  if (mode === 'enforce') throw new Failure(`${message}，已拒绝发送任何凭证。可用 MUSICPILOT_TRUST_BRIDGE=warn 降级为告警。`)
  process.stderr.write(`[警告] ${message}；如确认无误可设置 MUSICPILOT_TRUST_BRIDGE=off\n`)
}

/** 汽水护照（扫码）会话：一整套设备身份必须全程一致。 */
export type SodaPassportSession = {
  device_id: string
  install_id: string
  ms_token: string
  verify_portrait_id: string
  token: string
  expire_time: number
  created_ms: number
}

/**
 * 设备身份：只含随机串，不含任何凭证。
 * 上游按 `device_id` 风控：同一身份持续使用才会被当作可信设备；每个二维码都换一套新身份，
 * 扫码确认阶段容易被判 `error_code=7`。因此必须跨二维码、跨重启复用同一套身份（落盘见 `login.ts`）。
 */
export type SodaDeviceIdentity = Pick<SodaPassportSession, 'device_id' | 'install_id' | 'ms_token' | 'verify_portrait_id'>

function digits(length: number): string {
  let out = String(1 + Math.floor(Math.random() * 8))
  while (out.length < length) out += String(Math.floor(Math.random() * 10))
  return out
}

export function newSodaDeviceIdentity(): SodaDeviceIdentity {
  const block = (n: number) => digits(n)
  return {
    device_id: digits(16),
    install_id: digits(15),
    ms_token: `${randomBytes(66).toString('hex').slice(0, 88)}==`,
    verify_portrait_id: `${block(8)}-${block(4)}-${block(4)}-${block(4)}-${block(11)}.login`,
  }
}

/**
 * 落盘设备身份的严格格式：必须与 `newSodaDeviceIdentity()` 的产出形状逐字符一致。
 * 宁可整份重建，也绝不把截断（例如只剩 16 位的 ms_token）或畸形（例如 20 个连字符加 `.login`）
 * 的值原样复用、发给上游。
 */
const SODA_DEVICE_ID = /^[1-9]\d{15}$/
const SODA_INSTALL_ID = /^[1-9]\d{14}$/
const SODA_MS_TOKEN = /^[0-9a-f]{88}==$/
const SODA_VERIFY_PORTRAIT_ID = /^[1-9]\d{7}-[1-9]\d{3}-[1-9]\d{3}-[1-9]\d{3}-[1-9]\d{10}\.login$/

/** 校验落盘的设备身份：任何一项缺失、类型不对或格式/长度不符都视为无效，宁可重新生成也不把半截身份发给上游。 */
export function isSodaDeviceIdentity(value: unknown): value is SodaDeviceIdentity {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const item = value as Record<string, unknown>
  return (
    typeof item.device_id === 'string' &&
    SODA_DEVICE_ID.test(item.device_id) &&
    typeof item.install_id === 'string' &&
    SODA_INSTALL_ID.test(item.install_id) &&
    typeof item.ms_token === 'string' &&
    SODA_MS_TOKEN.test(item.ms_token) &&
    typeof item.verify_portrait_id === 'string' &&
    SODA_VERIFY_PORTRAIT_ID.test(item.verify_portrait_id)
  )
}

/** 每次取码只换 `token`/`expire_time`/`created_ms`，设备身份默认沿用传入的那一套。 */
export function newSodaPassportSession(device: SodaDeviceIdentity = newSodaDeviceIdentity()): SodaPassportSession {
  return {
    device_id: device.device_id,
    install_id: device.install_id,
    ms_token: device.ms_token,
    verify_portrait_id: device.verify_portrait_id,
    token: '',
    expire_time: 0,
    created_ms: Date.now(),
  }
}

export function sodaPassportParams(session: SodaPassportSession, bizTraceId: string): Record<string, string> {
  return {
    passport_jssdk_version: '2.4.13',
    passport_jssdk_type: 'normal',
    is_from_ttaccountsdk: '1',
    aid: '386088',
    language: 'zh',
    account_sdk_source: 'web',
    p_js_v: '2.4.13',
    p_js_t: 'pro',
    p_zt: '3.3.5',
    p_ver: '1.0.29',
    request_host: 'app%3A%2F%2Fresources',
    p_bd: '1.0.0.41',
    biz_trace_id: bizTraceId,
    is_new_login: '1',
    is_from_iesaccountsaas: '1',
    device_id: session.device_id,
    install_id: session.install_id,
    did: session.device_id,
    iid: session.install_id,
    device_platform: 'PC',
    version_code: '3.5.2',
    account_sdk_source_info: '00',
    msToken: session.ms_token,
  }
}

/**
 * 护照（扫码）请求的 UA：与上游 libresoda 实测可用的口径一致（`LunaPC/3.0.0(290101097)`）。
 * 只用于取码 / 轮询 / 确认跳转；读写接口的 UA 仍是 `UA_PC` / `UA_ANDROID`。
 */
export const SODA_PASSPORT_UA = 'LunaPC/3.0.0(290101097)'

/** 汽水登录态至少需要一个名称精确匹配、值非空的会话 Cookie。 */
export const SODA_SESSION_KEYS = ['sessionid', 'sessionid_ss', 'sid_guard', 'sid_tt'] as const

export function hasSodaSession(cookie: string): boolean {
  return cookie.split(';').some((pair) => {
    const [name, ...value] = pair.split('=')
    return SODA_SESSION_KEYS.some((key) => key === name?.trim()) && value.join('=').trim().length > 0
  })
}

export { AuthFailure }

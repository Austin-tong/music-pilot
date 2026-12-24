// QQ 音乐扫码登录：ptlogin2 二维码 → graph.qq.com 授权 → musicu.fcg 换音乐票据。
// 全流程只用 QQ 自己的公开登录域，逐跳校验主机名，手动处理跳转，不跟随任意外链。
import { randomUUID } from 'node:crypto'
import { Failure, check } from '../core/core.ts'

const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36'
const QQ_APP_ID = '716027609'
const QQ_3RD_AID = '100497308'
const TIMEOUT_MS = 15_000
const ALLOWED_HOSTS = new Set(['ssl.ptlogin2.qq.com', 'ptlogin2.qq.com', 'graph.qq.com', 'u.y.qq.com'])
const CHECK_SIG_HOST = /^(?:[a-z0-9-]+\.)*(?:ptlogin2\.qq\.com|qq\.com)$/i

export type QqQrState =
  | { status: 'waiting' }
  | { status: 'scanned' }
  | { status: 'expired' }
  | { status: 'confirmed'; cookie: string; nickname: string }

/** QQ 系 hash33：ptqrtoken 用 seed 0，g_tk 用 seed 5381。 */
export function qqHash33(text: string, seed = 0): number {
  let hash = seed
  for (let i = 0; i < text.length; i++) hash = ((hash << 5) + hash + text.charCodeAt(i)) >>> 0
  return hash & 0x7fffffff
}

type Jar = Record<string, string>

function assertHost(url: string): URL {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new Failure('QQ 登录返回了非法地址')
  }
  if (!ALLOWED_HOSTS.has(parsed.hostname)) throw new Failure(`QQ 登录跳到了非白名单主机：${parsed.hostname}`)
  return parsed
}

async function request(url: string, init: RequestInit, timeoutMs = TIMEOUT_MS): Promise<Response> {
  assertHost(url)
  try {
    return await fetch(url, {
      redirect: 'manual',
      ...init,
      headers: { 'User-Agent': UA, ...((init.headers as Record<string, string> | undefined) ?? {}) },
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (error) {
    throw new Failure(`QQ 登录请求失败：${(error as Error).message}`)
  }
}

function absorb(response: Response, base: Jar = {}): Jar {
  const jar: Jar = { ...base }
  const list = typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : []
  for (const raw of list) {
    const pair = raw.split(';')[0] ?? ''
    const index = pair.indexOf('=')
    if (index <= 0) continue
    const name = pair.slice(0, index).trim()
    const value = pair.slice(index + 1).trim()
    if (name && value) jar[name] = value
  }
  return jar
}

const cookieHeader = (jar: Jar): string =>
  Object.entries(jar)
    .map(([key, value]) => `${key}=${value}`)
    .join('; ')

/** 生成二维码：key 是 qrsig（同时是轮询凭证），image 是 PNG data URL。 */
export async function createQqQr(): Promise<{ key: string; image: string }> {
  const url =
    `https://ssl.ptlogin2.qq.com/ptqrshow?appid=${QQ_APP_ID}&e=2&l=M&s=3&d=72&v=4` +
    `&t=${Math.random()}&daid=383&pt_3rd_aid=${QQ_3RD_AID}`
  const response = await request(url, { headers: { Referer: 'https://xui.ptlogin2.qq.com/' } })
  const qrsig = absorb(response).qrsig
  check(response.ok, `QQ 二维码接口返回 HTTP ${response.status}`)
  check(qrsig && /^[A-Za-z0-9_-]{8,256}$/.test(qrsig), 'QQ 二维码接口未下发 qrsig，无法轮询')
  const bytes = new Uint8Array(await response.arrayBuffer())
  check(
    bytes.length > 64 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47,
    'QQ 二维码不是 PNG 图片，拒绝展示',
  )
  return { key: qrsig, image: `data:image/png;base64,${Buffer.from(bytes).toString('base64')}` }
}

type MusicCredential = Record<string, unknown>

const asText = (value: unknown): string =>
  typeof value === 'string' || typeof value === 'number' ? String(value).trim() : ''

async function musicLogin(module: string, method: string, param: Record<string, unknown>): Promise<MusicCredential> {
  const response = await request('https://u.y.qq.com/cgi-bin/musicu.fcg', {
    method: 'POST',
    headers: { Referer: 'https://y.qq.com/', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      comm: { g_tk: 5381, platform: 'yqq', ct: 24, cv: 0, tmeLoginType: 2 },
      req: { module, method, param },
    }),
  })
  check(response.ok, `QQ 音乐票据接口返回 HTTP ${response.status}`)
  const text = await response.text()
  check(text.trim().length > 0, 'QQ 音乐票据接口返回空响应，不能当作登录失败以外的任何结论')
  let payload: { req?: { code?: number; data?: MusicCredential } }
  try {
    // Node 的 JSON.parse 回调第三个参数带原始字面量；@types/node 的签名未包含它，故显式放宽类型。
    type Reviver = (this: unknown, key: string, value: unknown, context?: { source?: string }) => unknown
    const reviver: Reviver = (_key, value, context) =>
      typeof value === 'number' && context && typeof context.source === 'string' && /^[0-9]{16,}$/.test(context.source)
        ? context.source
        : value
    payload = JSON.parse(text, reviver as (this: unknown, key: string, value: unknown) => unknown) as {
      req?: { code?: number; data?: MusicCredential }
    }
  } catch {
    throw new Failure('QQ 音乐票据接口返回的不是 JSON')
  }
  const data = payload.req?.data
  check(payload.req?.code === 0, `QQ 音乐票据接口拒绝（code=${String(payload.req?.code ?? '空')}）`)
  check(data && asText(data.musickey) && (asText(data.str_musicid) || asText(data.musicid)), 'QQ 音乐票据不完整')
  return data as MusicCredential
}

/** 票据 → 与网页登录同形态的 Cookie（login_type=1 + uin + qm_keyst/qqmusic_key）。 */
export function qqCredentialCookie(credential: MusicCredential): string {
  const uin = asText(credential.str_musicid) || asText(credential.musicid)
  const key = asText(credential.musickey)
  const jar: Jar = {
    login_type: '1',
    uin,
    qm_keyst: key,
    qqmusic_key: key,
    psrf_qqopenid: asText(credential.openid),
    psrf_qqrefresh_token: asText(credential.refresh_token),
  }
  if (asText(credential.refresh_key)) jar.psrf_musickey_createtime = String(Math.floor(Date.now() / 1000))
  return Object.entries(jar)
    .filter(([, value]) => value)
    .map(([name, value]) => `${name}=${value}`)
    .join('; ')
}

/** 轮询一次二维码状态。confirmed 时带回可直接交给本地桥的 Cookie。 */
export async function checkQqQr(qrsig: string): Promise<QqQrState> {
  check(/^[A-Za-z0-9_-]{8,256}$/.test(qrsig), 'QQ 二维码凭证不合法')
  const params = new URLSearchParams({
    u1: 'https://graph.qq.com/oauth2.0/login_jump',
    ptqrtoken: String(qqHash33(qrsig)),
    ptredirect: '0',
    h: '1',
    t: '1',
    g: '1',
    from_ui: '1',
    ptlang: '2052',
    action: `0-0-${Date.now()}`,
    js_ver: '20102616',
    js_type: '1',
    pt_uistyle: '40',
    aid: QQ_APP_ID,
    daid: '383',
    pt_3rd_aid: QQ_3RD_AID,
    has_onekey: '1',
  })
  const response = await request(`https://ssl.ptlogin2.qq.com/ptqrlogin?${params.toString()}`, {
    headers: { Referer: 'https://xui.ptlogin2.qq.com/', Cookie: `qrsig=${qrsig}` },
  })
  check(response.ok, `QQ 轮询接口返回 HTTP ${response.status}`)
  const body = await response.text()
  const inner = /ptuiCB\((.*)\)/.exec(body)?.[1] ?? ''
  const args = [...inner.matchAll(/'((?:\\.|[^'])*)'/g)].map((match) => match[1] ?? '')
  const code = args[0] ?? ''
  if (code === '65') return { status: 'expired' }
  if (code === '67') return { status: 'scanned' }
  if (code !== '0') return { status: 'waiting' }

  const jump = args[2] ?? ''
  check(jump.startsWith('https://'), 'QQ 登录跳转地址不是 https，拒绝继续')
  const jumpHost = new URL(jump).hostname
  check(CHECK_SIG_HOST.test(jumpHost), `QQ 登录跳转主机不可信：${jumpHost}`)
  let jar = absorb(response, { qrsig })
  let sig: Response
  try {
    sig = await fetch(jump, {
      redirect: 'manual',
      headers: { 'User-Agent': UA, Referer: 'https://xui.ptlogin2.qq.com/', Cookie: cookieHeader(jar) },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
  } catch (error) {
    throw new Failure(`QQ 登录换取 p_skey 失败：${(error as Error).message}`)
  }
  jar = absorb(sig, jar)
  const pskey = jar.p_skey
  check(pskey, 'QQ 登录未拿到 p_skey，无法继续换取音乐票据')

  const form = new URLSearchParams({
    response_type: 'code',
    client_id: QQ_3RD_AID,
    redirect_uri: 'https://y.qq.com/portal/wx_redirect.html?login_type=1&surl=https://y.qq.com/',
    scope: 'get_user_info,get_app_friends',
    state: 'state',
    switch: '',
    from_ptlogin: '1',
    src: '1',
    update_auth: '1',
    openapi: '1010_1030',
    g_tk: String(qqHash33(pskey, 5381)),
    auth_time: String(Date.now()),
    ui: randomUUID(),
  })
  const auth = await request('https://graph.qq.com/oauth2.0/authorize', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Referer: 'https://xui.ptlogin2.qq.com/',
      Cookie: cookieHeader(jar),
    },
    body: form.toString(),
  })
  const location = auth.headers.get('location') ?? ''
  const authCode = /[?&]code=([^&]+)/.exec(location)?.[1]
  check(authCode, `QQ 授权未返回 code（HTTP ${auth.status}），登录未完成`)

  const credential = await musicLogin('QQConnectLogin.LoginServer', 'QQLogin', { code: authCode })
  return {
    status: 'confirmed',
    cookie: qqCredentialCookie(credential),
    nickname: asText(credential.nick) || args[5] || '',
  }
}

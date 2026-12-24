// 唯一出口的 HTTP 客户端：Cookie 罐、零信任失败处理、可选应用级签名。
// 规则：网络错误、401/403、非 2xx、空响应体、非 JSON 一律抛 Failure，绝不返回空结果。
import { createHash } from 'node:crypto'
import { Failure, check, type Platform } from '../core/core.ts'

/**
 * 鉴权失效（401/403、会话过期、账号漂移）。
 * 必须带平台归属：上层（watch）只能暂停并标记「这一家」过期，
 * 绝不允许因为某个接口 401 就把无关方向（例如另一家平台的方向）连坐跳过。
 * platform 为 null 表示「确实无法定位」——调用方必须保守处理，但同样不得连坐无关平台。
 */
export class AuthFailure extends Failure {
  readonly platform: Platform | null

  constructor(message: string, platform: Platform | null = null) {
    super(message)
    this.name = 'AuthFailure'
    this.platform = platform
  }
}

/**
 * 结果未知的失败：请求可能已经送达并生效（网络中断、超时、5xx、空响应体、非 JSON）。
 * 写入路径遇到它时绝不允许「回读查无就重发」——那会把用户手动移出的曲目重新写回去。
 * 只能保持 pending，等待人工核对。
 */
export class UncertainFailure extends Failure {}

/**
 * 明确未落库的失败：请求确实没有被平台执行，因此可以安全地重发。
 * 只允许两类来源：
 *   1) 写请求尚未发出（本地校验、缺签名服务、签名器报错、账号复核失败）；
 *   2) 写请求已发出，但平台明确拒绝且未执行（HTTP 4xx、401/403、明确的拒绝业务码）。
 * 绝不能由「200 {} / 残缺包络 / 写后查号失败」产生——那三种情况下写入可能已经生效，
 * 必须归为 UncertainFailure 并冻结 pending（I1/I2）。
 */
export class RejectedFailure extends Failure {}

/**
 * 写路径上的鉴权失效：平台明确拒绝且未执行（可安全重发），但必须保留平台归属，
 * 让上层只把这一家标记为过期，而不是连坐其他平台。
 */
export class AuthRejectedFailure extends RejectedFailure {
  readonly platform: Platform | null

  constructor(message: string, platform: Platform | null = null) {
    super(message)
    this.name = 'AuthRejectedFailure'
    this.platform = platform
  }
}

/** 取出错误（及其 cause 链）里携带的失效平台；不是鉴权失效或无法定位时返回 null。 */
export function authPlatformOf(error: unknown): Platform | null {
  if (error instanceof AuthFailure || error instanceof AuthRejectedFailure) return error.platform
  const cause = error instanceof Error ? (error as Error & { cause?: unknown }).cause : undefined
  if (cause !== undefined && cause !== null && cause !== error) return authPlatformOf(cause)
  return null
}

/** 是否鉴权失效（含写路径的 AuthRejectedFailure 与被包在 cause 里的情况）。 */
export function isAuthFailure(error: unknown): boolean {
  if (error instanceof AuthFailure || error instanceof AuthRejectedFailure) return true
  const cause = error instanceof Error ? (error as Error & { cause?: unknown }).cause : undefined
  if (cause !== undefined && cause !== null && cause !== error) return isAuthFailure(cause)
  return false
}

/**
 * 读路径限流：目标平台明确表示「操作频繁」（HTTP 405 / 429）。
 * 只在 GET（无副作用的读取）上抛出：调用方必须退避重试，
 * 绝不能把它当成「搜不到 / 空列表」，也绝不能据此写任何东西。
 * 写路径（POST）仍按 RejectedFailure / UncertainFailure 分类，限流判定不改变 I1/I2。
 */
export class RateLimitedFailure extends Failure {
  readonly status: number
  /** 服务端 Retry-After 头给出的等待毫秒数（没有则为 null）。 */
  readonly retryAfterMs: number | null

  constructor(status: number, retryAfterMs: number | null, message: string) {
    super(message)
    this.name = 'RateLimitedFailure'
    this.status = status
    this.retryAfterMs = retryAfterMs
  }
}

/** 汽水写接口需要的应用级签名（x-helios / x-medusa）。未配置时调用方必须拒绝写入。 */
export type Signer = (req: {
  url: string
  method: string
  body: string
  headers: Record<string, string>
  tsMs: number
}) => Promise<Record<string, string>>

export type QueryValue = string | number | boolean | undefined | Array<string | number>
export type Query = Record<string, QueryValue>

export type Body =
  | { kind: 'json'; value: unknown }
  | { kind: 'form'; value: Record<string, string> }
  | { kind: 'raw'; value: string; contentType: string }

export type ClientOptions = {
  base: string
  headers?: Record<string, string>
  /** 每次请求都会带上的公共查询参数。 */
  params?: () => Record<string, string>
  cookie?: string
  /** 与其他客户端共享的 Cookie 罐（汽水扫码的 create 与轮询必须共用）。 */
  jar?: Map<string, string>
  timeoutMs?: number
  signer?: Signer
  /** 为 true 时，写请求（POST）必须先过签名器，否则直接拒绝。 */
  requireSignatureForPost?: boolean
  /** 为 true 时，POST 请求体自动带上 X-SS-STUB（大写 MD5），汽水签名覆盖它。 */
  bodyStub?: boolean
  /** 本客户端属于哪个平台：401/403 抛出的 AuthFailure 会带上它，供上层精准定位失效平台。 */
  platform?: Platform
}

const DEFAULT_TIMEOUT = 15000

function parseJson(text: string): unknown {
  try {
    // 超长整数（汽水 19 位 ID）不能丢精度：命中时保留原始字面量。
    return JSON.parse(text, (_key: string, value: unknown, context?: { source?: string }) => {
      if (typeof value === 'number' && context && typeof context.source === 'string' && /^-?\d{16,}$/.test(context.source)) {
        return context.source
      }
      return value
    })
  } catch {
    throw new Failure('响应不是合法 JSON，拒绝继续')
  }
}

export class HttpClient {
  readonly base: string
  private readonly headers: Record<string, string>
  private readonly params: (() => Record<string, string>) | undefined
  private readonly timeoutMs: number
  private readonly signer: Signer | undefined
  private readonly requireSignatureForPost: boolean
  private readonly bodyStub: boolean
  private readonly jar: Map<string, string>
  /** 本客户端所属平台（用于给鉴权失效错误打上平台归属）。 */
  readonly platform: Platform | null

  constructor(options: ClientOptions) {
    this.base = options.base.replace(/\/+$/, '')
    this.platform = options.platform ?? null
    this.headers = { ...(options.headers ?? {}) }
    this.params = options.params
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT
    this.signer = options.signer
    this.requireSignatureForPost = options.requireSignatureForPost ?? false
    this.bodyStub = options.bodyStub ?? false
    this.jar = options.jar ?? new Map<string, string>()
    if (options.cookie) this.setCookieString(options.cookie)
  }

  /** 当前 Cookie 罐内容（用于保存会话）。 */
  cookieHeader(): string {
    return [...this.jar].map(([name, value]) => `${name}=${value}`).join('; ')
  }

  hasCookie(name: string): boolean {
    return this.jar.has(name)
  }

  cookieValue(name: string): string | undefined {
    return this.jar.get(name)
  }

  setCookie(name: string, value: string): void {
    if (!name) return
    if (value === '') this.jar.delete(name)
    else this.jar.set(name, value)
  }

  setCookieString(raw: string): void {
    for (const piece of raw.split(';')) {
      const index = piece.indexOf('=')
      if (index <= 0) continue
      this.setCookie(piece.slice(0, index).trim(), piece.slice(index + 1).trim())
    }
  }

  private absorb(headers: Headers): void {
    const list = typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : []
    for (const raw of list) {
      const pair = raw.split(';')[0] ?? ''
      const index = pair.indexOf('=')
      if (index <= 0) continue
      this.setCookie(pair.slice(0, index).trim(), pair.slice(index + 1).trim())
    }
  }

  private url(path: string, query?: Query): string {
    const search = new URLSearchParams()
    for (const [key, value] of Object.entries(this.params ? this.params() : {})) search.append(key, value)
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value === undefined) continue
      if (Array.isArray(value)) for (const item of value) search.append(key, String(item))
      else search.append(key, String(value))
    }
    const text = search.toString()
    return `${this.base}${path}${text ? `?${text}` : ''}`
  }

  async get(path: string, query?: Query, extraHeaders?: Record<string, string>): Promise<unknown> {
    return this.send('GET', path, query, undefined, extraHeaders)
  }

  async post(path: string, query?: Query, body?: Body, extraHeaders?: Record<string, string>): Promise<unknown> {
    return this.send('POST', path, query, body, extraHeaders)
  }

  private async send(
    method: 'GET' | 'POST',
    path: string,
    query: Query | undefined,
    body: Body | undefined,
    extraHeaders: Record<string, string> | undefined,
  ): Promise<unknown> {
    let url = this.url(path, query)
    const headers: Record<string, string> = { ...this.headers, ...(extraHeaders ?? {}) }
    const cookie = this.cookieHeader()
    if (cookie) headers.Cookie = cookie
    let payload: string | undefined
    if (body) {
      if (body.kind === 'json') {
        payload = JSON.stringify(body.value)
        headers['Content-Type'] = 'application/json; charset=utf-8'
      } else if (body.kind === 'form') {
        payload = new URLSearchParams(body.value).toString()
        headers['Content-Type'] = 'application/x-www-form-urlencoded'
      } else {
        payload = body.value
        headers['Content-Type'] = body.contentType
      }
      if (this.bodyStub) headers['X-SS-STUB'] = createHash('md5').update(payload).digest('hex').toUpperCase()
    }
    if (method === 'POST' && this.requireSignatureForPost) {
      // 签名这一步还在发请求之前：失败即「请求未发出」，属于明确未落库。
      if (!this.signer) throw new RejectedFailure('未配置汽水应用级签名服务（QISHUI_SIGNER_URL），写请求已拒绝，未发出任何写入')
      let signed: Record<string, string>
      try {
        signed = await this.signer({ url, method, body: payload ?? '', headers, tsMs: Date.now() })
      } catch (error) {
        throw new RejectedFailure(`汽水签名服务失败，写请求未发出：${(error as Error).message}`)
      }
      for (const [key, value] of Object.entries(signed)) {
        // 签名器可能回传 URL（带 _signature 之类参数）与额外请求头。
        if (key.toLowerCase() === 'url' && typeof value === 'string' && value.startsWith('http')) url = value
        else headers[key] = value
      }
    }
    let response: Response
    try {
      response = await fetch(url, {
        method,
        headers,
        body: payload,
        redirect: 'error',
        signal: AbortSignal.timeout(this.timeoutMs),
      })
    } catch (error) {
      // 请求已经发出（或正在发出）就断开：无法区分「没送达」与「已送达但响应丢了」。
      throw new UncertainFailure(`网络请求失败（未确认是否送达）：${(error as Error).message}`)
    }
    this.absorb(response.headers)
    if (response.status === 401 || response.status === 403) {
      // 明确被拒：请求没有被执行，可以安全地重发。
      // 必须带上平台归属：只有这一家失效，绝不能连坐其他平台的方向。
      throw new AuthFailure(`授权被拒或已过期，请重新扫码登录（${method} ${path}）`, this.platform)
    }
    if (response.status >= 500) {
      throw new UncertainFailure(`HTTP ${response.status}，服务端异常（未确认是否送达）`)
    }
    // 读取请求被限流（网易云 /cloudsearch 会回 405「操作频繁」，通用限流为 429）：
    // 这是「本次没搜成」，不是「搜不到」，必须退避重试而不是当作空结果。
    if (method === 'GET' && (response.status === 405 || response.status === 429)) {
      const header = response.headers.get('retry-after')
      const seconds = header ? Number(header) : Number.NaN
      const retryAfterMs = Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 1000) : null
      throw new RateLimitedFailure(
        response.status,
        retryAfterMs,
        `HTTP ${response.status}，读取被平台限流（操作频繁），本次请求未执行：必须退避重试，不能当作空结果`,
      )
    }
    // 其余非 2xx（4xx）= 平台明确拒绝，请求没有被执行：明确未落库。
    if (!response.ok) throw new RejectedFailure(`HTTP ${response.status}，平台明确拒绝（请求未被执行）`)
    let text: string
    try {
      text = await response.text()
    } catch (error) {
      throw new UncertainFailure(`读取响应失败（未确认是否送达）：${(error as Error).message}`)
    }
    if (text.trim().length === 0) {
      throw new UncertainFailure('响应体为空，不能当作空列表（未确认是否送达）')
    }
    try {
      return parseJson(text)
    } catch (error) {
      throw new UncertainFailure(`响应不是合法 JSON，拒绝继续（未确认是否送达）：${(error as Error).message}`)
    }
  }
}

/** 把平台返回的 {code, message} 风格包络统一校验：任何错误码都拒绝继续。 */
export function envelope(value: unknown, what: string): Record<string, unknown> {
  check(value !== null && typeof value === 'object' && !Array.isArray(value), `${what} 返回的不是对象`)
  const record = value as Record<string, unknown>
  if (record.success === false) throw new Failure(`${what} 返回 success=false`)
  if (record.error !== undefined && record.error !== null && record.error !== '') {
    throw new Failure(`${what} 返回错误：${typeof record.error === 'string' ? record.error : JSON.stringify(record.error)}`)
  }
  const code = record.code
  if (code !== undefined && code !== null && code !== 200 && code !== 0) {
    throw new Failure(`${what} 返回业务码 ${String(code)}：${String(record.message ?? '')}`)
  }
  return record
}

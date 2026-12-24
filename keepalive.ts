// 三平台登录态保活与自动续期。
// 目标：用户不必每小时或每天重新扫码。
//   · 网易云：本地 api-enhanced 桥提供 /login/refresh（模块 module/login_refresh.js），
//     成功时把新 Cookie 原子写回 state/sessions/netease.json 并记录 lastRefreshedAt。
//   · QQ：simple-music 桥**没有任何续期端点**（只有 /api/qq/login/status 等只读接口），
//     因此这里只做只读探活并记录 lastVerifiedAt，绝不编造不存在的上游接口。
//   · 汽水：只做低频轻量探活（一次 /luna/pc/me），绝不高频刷护照接口防限流。
// 鉴权失效一律标记为「已过期需重登」，绝不把失效当成空列表。
import { PLATFORMS, check, platformLabel, text, type Platform } from './core.ts'
import { AuthFailure } from './httpc.ts'
import { loadSession, patchSession, type StoredSession } from './login.ts'
import { adapterFor } from './adapters.ts'
import { NETEASE_BASE, assertBridgeTrusted, neteaseClient } from './platforms.ts'

/** 默认保活间隔：6 小时。 */
export const DEFAULT_KEEPALIVE_INTERVAL_MS = 6 * 60 * 60 * 1000

/** 读取环境变量 MUSICPILOT_KEEPALIVE_INTERVAL_MS（毫秒）；非法值直接拒绝继续。 */
export function keepaliveIntervalMs(): number {
  const raw = process.env.MUSICPILOT_KEEPALIVE_INTERVAL_MS
  if (raw === undefined || raw.trim() === '') return DEFAULT_KEEPALIVE_INTERVAL_MS
  const value = Number(raw)
  check(Number.isFinite(value) && value >= 0, 'MUSICPILOT_KEEPALIVE_INTERVAL_MS 必须是非负数字（毫秒）')
  return Math.round(value)
}

export type KeepaliveAction = 'refresh' | 'probe' | 'skip'

export type KeepaliveResult = {
  platform: Platform
  label: string
  action: KeepaliveAction
  logged: boolean
  ok: boolean
  /** 会话已被上游判定失效，必须重新扫码。 */
  expired: boolean
  /** 本次是否落盘了新的 Cookie（仅网易云刷新可能为 true）。 */
  changed: boolean
  message: string
  at: number
  lastRefreshedAt: number | null
  lastVerifiedAt: number | null
}

export type KeepaliveOptions = {
  /** 忽略间隔强制执行一次。 */
  force?: boolean
  now?: number
  intervalMs?: number
}

export type SessionLiveness = {
  platform: Platform
  label: string
  logged: boolean
  accountId: string | null
  nickname: string | null
  savedAt: number | null
  lastRefreshedAt: number | null
  lastVerifiedAt: number | null
  expired: boolean
  expiredReason: string | null
  note: string
}

function num(value: number | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/** 只读：读会话文件得到保活状态（不联网），供 doctor / 网页 / watch 展示。 */
export function sessionLiveness(platform: Platform): SessionLiveness {
  const session = loadSession(platform)
  if (!session) {
    return {
      platform,
      label: platformLabel(platform),
      logged: false,
      accountId: null,
      nickname: null,
      savedAt: null,
      lastRefreshedAt: null,
      lastVerifiedAt: null,
      expired: false,
      expiredReason: null,
      note: '未登录',
    }
  }
  const lastRefreshedAt = num(session.lastRefreshedAt)
  const lastVerifiedAt = num(session.lastVerifiedAt)
  const expired = session.expired === true
  return {
    platform,
    label: platformLabel(platform),
    logged: true,
    accountId: session.accountId ?? null,
    nickname: session.nickname ?? null,
    savedAt: num(session.savedAt),
    lastRefreshedAt,
    lastVerifiedAt,
    expired,
    expiredReason: session.expiredReason ?? null,
    note: expired
      ? `已过期需重登：${session.expiredReason ?? '上游判定会话失效'}`
      : lastRefreshedAt !== null
        ? '会话有效（网易云已刷新）'
        : lastVerifiedAt !== null
          ? '会话有效（已探活）'
          : '本地会话存在（尚未保活过）',
  }
}

function result(platform: Platform, at: number, session: StoredSession | null, patch: Partial<KeepaliveResult>): KeepaliveResult {
  return {
    platform,
    label: platformLabel(platform),
    action: 'skip',
    logged: session !== null,
    ok: false,
    expired: session?.expired === true,
    changed: false,
    message: '',
    at,
    lastRefreshedAt: num(session?.lastRefreshedAt),
    lastVerifiedAt: num(session?.lastVerifiedAt),
    ...patch,
  }
}

function markExpired(platform: Platform, at: number, reason: string): void {
  patchSession(platform, { expired: true, expiredAt: at, expiredReason: reason })
}

function clearExpired(
  platform: Platform,
  at: number,
  extra: { cookie?: string; lastRefreshedAt?: number; lastVerifiedAt?: number },
): StoredSession | null {
  return patchSession(platform, {
    expired: undefined,
    expiredAt: undefined,
    expiredReason: undefined,
    ...extra,
  })
}

/** 联网复核账号：鉴权失效或账号漂移都必须停手，绝不能在别的账号上继续读写。 */
async function verifyAccount(platform: Platform, session: StoredSession, cookie: string): Promise<void> {
  const adapter = adapterFor(platform, {
    cookie,
    ...(session.bridgeCookie ? { bridgeCookie: session.bridgeCookie } : {}),
  })
  const account = await adapter.account()
  if (session.accountId && account.id !== session.accountId) {
    throw new AuthFailure(
      `${platformLabel(platform)} 当前账号 ${account.id} 与本地会话账号 ${session.accountId} 不一致，请重新扫码登录`,
      platform,
    )
  }
}

/** 网易云：调桥的 /login/refresh，返回可用的 Cookie（可能是新的，也可能与旧的一致）。 */
async function refreshNeteaseCookie(session: StoredSession): Promise<{ cookie: string; changed: boolean }> {
  assertBridgeTrusted('netease', NETEASE_BASE)
  const client = neteaseClient(session.cookie)
  const payload = await client.get('/login/refresh')
  check(payload !== null && typeof payload === 'object' && !Array.isArray(payload), '网易云会话刷新响应不是对象')
  const record = payload as Record<string, unknown>
  const code = record.code
  if (code === 301 || code === 302 || code === 401) {
    throw new AuthFailure(`网易云会话已过期（code=${String(code)}），请重新扫码登录`, 'netease')
  }
  check(
    code === undefined || code === null || code === 200 || code === 0,
    `网易云会话刷新被拒绝（code=${String(code ?? '空')}）：${text(record.message ?? record.msg ?? '')}`,
  )
  const fromBody = typeof record.cookie === 'string' ? record.cookie.trim() : ''
  // 桥模块在 code=200 时把新 Cookie 拼进 body.cookie；部分部署只通过 Set-Cookie 下发，此时用 Cookie 罐。
  const cookie = fromBody.length > 0 ? fromBody : client.cookieHeader().trim()
  check(cookie.length > 0, '网易云会话刷新未返回任何 Cookie，拒绝把空会话当成有效会话')
  return { cookie, changed: cookie !== session.cookie }
}

export async function keepalivePlatform(platform: Platform, options: KeepaliveOptions = {}): Promise<KeepaliveResult> {
  const at = options.now ?? Date.now()
  const intervalMs = options.intervalMs ?? keepaliveIntervalMs()
  const session = loadSession(platform)
  if (!session) {
    return result(platform, at, null, { action: 'skip', ok: false, message: '未登录，跳过保活' })
  }
  const last = session.lastRefreshedAt ?? session.lastVerifiedAt ?? 0
  if (options.force !== true && at - last < intervalMs) {
    const minutes = Math.max(0, Math.round((at - last) / 60_000))
    return result(platform, at, session, {
      action: 'skip',
      ok: true,
      message: `距上次保活 ${minutes} 分钟，未到间隔（${Math.round(intervalMs / 60_000)} 分钟）`,
    })
  }

  try {
    if (platform === 'netease') {
      const { cookie, changed } = await refreshNeteaseCookie(session)
      // 硬规则：先用新 Cookie 在内存里验号，账号 ID 与本地会话一致才允许落盘。
      // 验号失败/账号不匹配时绝不覆盖原 Cookie、绝不推进 lastRefreshedAt（只由下面的 catch 标记过期）。
      check(
        typeof session.accountId === 'string' && session.accountId.length > 0,
        '本地会话缺少账号 ID，无法校验刷新后的身份：拒绝落盘新 Cookie',
      )
      await verifyAccount('netease', session, cookie)
      // 校验通过后才原子落盘：新 Cookie 与 lastRefreshedAt/已过期清除写在同一次 patchSession 里。
      const saved = clearExpired('netease', at, {
        ...(changed ? { cookie } : {}),
        lastRefreshedAt: at,
        lastVerifiedAt: at,
      })
      return result(platform, at, saved ?? session, {
        action: 'refresh',
        ok: true,
        expired: false,
        changed,
        message: changed ? '网易云会话已刷新并落盘新 Cookie（先验号后落盘）' : '网易云会话刷新成功，Cookie 未变化',
      })
    }
    // QQ 与汽水：只读探活，绝不写任何收藏。
    await verifyAccount(platform, session, session.cookie)
    const saved = clearExpired(platform, at, { lastVerifiedAt: at })
    return result(platform, at, saved ?? session, {
      action: 'probe',
      ok: true,
      expired: false,
      message: platform === 'qq' ? 'QQ 登录态探活通过（桥无续期端点，仅只读核查）' : '汽水登录态探活通过',
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (error instanceof AuthFailure) {
      markExpired(platform, at, message)
      const saved = loadSession(platform)
      return result(platform, at, saved ?? session, {
        action: platform === 'netease' ? 'refresh' : 'probe',
        ok: false,
        expired: true,
        message: `已过期需重登：${message}`,
      })
    }
    // 网络抖动、桥未启动、限流等临时异常：只告警，不标记过期，也不阻塞其他平台。
    return result(platform, at, session, {
      action: platform === 'netease' ? 'refresh' : 'probe',
      ok: false,
      expired: session.expired === true,
      message: `保活失败（临时异常，不判定过期）：${message}`,
    })
  }
}

export async function keepaliveAll(platforms: readonly Platform[] = PLATFORMS, options: KeepaliveOptions = {}): Promise<KeepaliveResult[]> {
  const results: KeepaliveResult[] = []
  for (const platform of platforms) {
    // 逐个平台串行且互不影响：任何一家的失败都不能连带其他家。
    results.push(await keepalivePlatform(platform, options))
  }
  return results
}

/** 供日志展示的一行摘要。 */
export function keepaliveLine(item: KeepaliveResult): string {
  const state = !item.logged ? '未登录' : item.expired ? '已过期需重登' : item.ok ? '正常' : '告警'
  return `${item.label}：${state}（${item.action}）${item.message}`
}

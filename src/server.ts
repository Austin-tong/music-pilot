// 本地网页：二维码扫码、连接状态、汽水选单确认、六向只读预览与同步触发。
// 只监听 127.0.0.1；拒绝非本机 Host 与跨站 Origin，避免浏览器里的其他页面借本机接口写收藏。
import { existsSync, readFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AuthFailure } from './platforms/httpc.ts'
import { DIRECTIONS, Failure, PLATFORMS, isPlatform, platformLabel, type Platform } from './core/core.ts'
import { encode, toSvg } from './platforms/qrcode.ts'
import { QR_POLL_INTERVAL_MS, loadSession, pollQr, saveSession, startQr, type QrHandle } from './platforms/login.ts'
import { adapterFor } from './platforms/adapters.ts'
import { sodaClient } from './platforms/platforms.ts'
import {
  clearSodaSelection,
  confirmSodaPlaylist,
  listSodaPlaylists,
  loadSodaSelection,
  probeSodaSystemFavorites,
  saveSodaSelection,
  selectionLabel,
} from './platforms/soda-select.ts'
import { preview, previewAll, sync } from './core/engine.ts'
import { librarySummary, openLibrary, updateLibraryFromReport } from './watch/library.ts'
import { readSyncRecords } from './watch/records.ts'
import { openCursors } from './watch/watch-cursor.ts'
import { sessionLiveness } from './platforms/keepalive.ts'
import { LLM_DEFAULTS, LLM_PRESETS, llmProbeProvider, loadLlmConfig, publicLlmConfig, resolveLlmConfig, saveLlmConfig } from './core/llm-config.ts'
import { probeLlm } from './core/matcher.ts'

const MAX_BODY = 64 * 1024
const handles = new Map<string, { handle: QrHandle; startedAt: number }>()

const WEB_CONTENT_SECURITY_POLICY =
  "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'"

function resolveWebDir(): string {
  const adjacent = fileURLToPath(new URL('./web', import.meta.url))
  if (existsSync(join(adjacent, 'index.html'))) return adjacent
  return fileURLToPath(new URL('../src/web', import.meta.url))
}

function readWebAsset(file: 'index.html' | 'styles.css' | 'app.js'): string {
  const path = join(resolveWebDir(), file)
  if (!existsSync(path)) throw new Failure(`缺少前端静态资源：${file}`)
  return readFileSync(path, 'utf8')
}

function send(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  })
  res.end(body)
}

function sendStatic(res: ServerResponse, contentType: string, body: string, isHtml = false): void {
  const headers: Record<string, string> = {
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
  }
  if (isHtml) headers['Content-Security-Policy'] = WEB_CONTENT_SECURITY_POLICY
  res.writeHead(200, headers)
  res.end(body)
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buf = chunk as Buffer
    size += buf.length
    if (size > MAX_BODY) throw new Failure('请求体过大')
    chunks.push(buf)
  }
  if (size === 0) return {}
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Failure('请求体不是对象')
    return parsed as Record<string, unknown>
  } catch (error) {
    if (error instanceof Failure) throw error
    throw new Failure('请求体不是合法 JSON')
  }
}

function localOnly(req: IncomingMessage, port: number): void {
  const host = (req.headers.host ?? '').split(':')[0]
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '[::1]') throw new Failure(`拒绝非本机 Host：${req.headers.host ?? '空'}`)
  const origin = req.headers.origin
  if (origin && origin !== `http://127.0.0.1:${port}` && origin !== `http://localhost:${port}`) {
    throw new Failure(`拒绝跨站请求：${origin}`)
  }
}

function requireJson(req: IncomingMessage): void {
  if (req.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
    throw new Failure('大模型配置接口仅接受 application/json')
  }
}

function llmConfigView(config: ReturnType<typeof loadLlmConfig>) {
  let activeModel: string | null = null
  try {
    activeModel = resolveLlmConfig(process.env, config)?.model ?? null
  } catch (error) {
    if (!(error instanceof Failure)) throw error
    // A bad environment fallback must not prevent viewing or saving local settings.
  }
  return { ok: true, config: publicLlmConfig(config), presets: LLM_PRESETS, defaults: LLM_DEFAULTS, activeModel }
}

function platformOf(value: unknown, what = '平台'): Platform {
  if (typeof value !== 'string' || !isPlatform(value)) throw new Failure(`${what} 必须是 soda / netease / qq 之一`)
  return value
}

function parseOnlyIds(value: unknown): string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length === 0) {
    throw new Failure('only 必须是非空字符串数组')
  }
  const ids: string[] = []
  for (const item of value) {
    if (typeof item !== 'string' || item.trim().length === 0) {
      throw new Failure('only 的每一项必须是非空字符串')
    }
    ids.push(item)
  }
  return ids
}

function pruneHandles(): void {
  const now = Date.now()
  for (const [id, entry] of handles) {
    if (now > entry.handle.expiresAt + 60_000) handles.delete(id)
  }
}

async function statusRows(probe: boolean): Promise<Array<Record<string, unknown>>> {
  const rows: Array<Record<string, unknown>> = []
  for (const platform of PLATFORMS) {
    const session = loadSession(platform)
    if (!session) {
      rows.push({ platform, label: platformLabel(platform), logged: false, accountId: null, nickname: null, note: '未登录' })
      continue
    }
    const row: Record<string, unknown> = {
      platform,
      label: platformLabel(platform),
      logged: true,
      accountId: session.accountId ?? null,
      nickname: session.nickname ?? null,
      savedAt: session.savedAt,
      note: '本地会话存在（未联网核对）',
    }
    if (probe) {
      try {
        const adapter = adapterFor(platform, { cookie: session.cookie, bridgeCookie: session.bridgeCookie })
        const account = await adapter.account()
        row.accountId = account.id
        row.nickname = account.name || row.nickname
        row.online = !session.accountId || session.accountId === account.id
        row.note =
          session.accountId && session.accountId !== account.id
            ? `账号已变化：会话记录 ${session.accountId}，当前 ${account.id}。请重新扫码登录，旧账本不会复用。`
            : '联网核对通过'
      } catch (error) {
        row.online = false
        row.note = `联网核对失败：${error instanceof Error ? error.message : String(error)}`
      }
    }
    rows.push(row)
  }
  return rows
}

async function sodaState(): Promise<Record<string, unknown>> {
  const session = loadSession('soda')
  if (!session) return { logged: false, message: '汽水尚未登录' }
  const client = sodaClient(session.cookie)
  const account = await adapterFor('soda', { cookie: session.cookie }).account()
  const probe = await probeSodaSystemFavorites(client, account)
  const candidates = await listSodaPlaylists(client, account)
  const stored = loadSodaSelection(account.id)
  return {
    logged: true,
    account,
    probe,
    candidates,
    selection: stored
      ? { kind: stored.kind, playlistId: stored.playlistId ?? null, name: stored.name ?? null, confirmedAt: stored.confirmedAt, label: stored.kind === 'system' ? '系统「我喜欢」收藏' : `人工确认歌单「${stored.name ?? ''}」（${stored.playlistId ?? ''}）` }
      : null,
  }
}

async function route(req: IncomingMessage, res: ServerResponse, port: number): Promise<void> {
  const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`)
  const path = url.pathname
  const method = req.method ?? 'GET'

  if (method === 'GET' && (path === '/' || path === '/index.html')) {
    return sendStatic(res, 'text/html; charset=utf-8', readWebAsset('index.html'), true)
  }
  if (method === 'GET' && path === '/styles.css') {
    return sendStatic(res, 'text/css; charset=utf-8', readWebAsset('styles.css'))
  }
  if (method === 'GET' && path === '/app.js') {
    return sendStatic(res, 'application/javascript; charset=utf-8', readWebAsset('app.js'))
  }
  if (method === 'GET' && path === '/api/llm/config') {
    return send(res, 200, llmConfigView(loadLlmConfig()))
  }
  if (method === 'POST' && path === '/api/llm/config') {
    requireJson(req)
    return send(res, 200, llmConfigView(await saveLlmConfig(await readBody(req))))
  }
  if (method === 'POST' && path === '/api/llm/test') {
    requireJson(req)
    const body = await readBody(req)
    const provider = body.provider === undefined ? resolveLlmConfig() : llmProbeProvider(body.provider)
    if (!provider) throw new Failure('未配置可用的大模型；请选择 Provider 或检查环境变量')
    const result = await probeLlm(provider)
    return send(res, result.ok ? 200 : 502, result.ok ? result : { ok: false, error: result.message })
  }
  if (method === 'GET' && path === '/api/directions') {
    return send(res, 200, { ok: true, directions: DIRECTIONS.map(([from, to]) => ({ from, to, label: `${platformLabel(from)} → ${platformLabel(to)}` })) })
  }
  if (method === 'GET' && path === '/api/status') {
    return send(res, 200, { ok: true, rows: await statusRows(url.searchParams.get('probe') === '1') })
  }
  if (method === 'GET' && path === '/api/records') {
    try {
      return send(res, 200, { ok: true, ...readSyncRecords() })
    } catch {
      return send(res, 500, { ok: false, error: '暂时无法读取同步记录' })
    }
  }
  // 本地喜欢库概要与曲目映射 + 各平台会话存活/上次保活时间：纯本地只读，不联网、不写任何平台。
  if (method === 'GET' && path === '/api/watch-state') {
    const sessions = PLATFORMS.map((platform) => sessionLiveness(platform))
    if (url.searchParams.get('summary') === '1') return send(res, 200, { ok: true, sessions, lastWatchUpdate: openCursors().updatedAt })
    const library = openLibrary()
    return send(res, 200, { ok: true, library: librarySummary(library), tracks: library.tracks, sessions })
  }
  if (method === 'GET' && path === '/api/soda/state') {
    return send(res, 200, { ok: true, ...(await sodaState()) })
  }
  if (method === 'POST' && path === '/api/soda/select') {
    const body = await readBody(req)
    const session = loadSession('soda')
    if (!session) throw new Failure('汽水尚未登录')
    if (body.clear === true) {
      await clearSodaSelection()
      return send(res, 200, { ok: true, message: '已清除汽水选单确认记录' })
    }
    const client = sodaClient(session.cookie)
    const account = await adapterFor('soda', { cookie: session.cookie }).account()
    if (body.kind === 'system') {
      const probe = await probeSodaSystemFavorites(client, account)
      if (!probe.ok) throw new Failure(`系统「我喜欢」判据不可用（${probe.reason}），拒绝确认；未做任何写入。`)
      await saveSodaSelection(account, { kind: 'system', label: '系统「我喜欢」收藏' })
      return send(res, 200, { ok: true, message: '已确认使用系统「我喜欢」收藏' })
    }
    if (body.kind === 'playlist') {
      const id = typeof body.id === 'string' ? body.id : ''
      const selection = await confirmSodaPlaylist(client, account, id, { verified: body.verified === true })
      return send(res, 200, { ok: true, message: `已人工确认：${selectionLabel(selection)}` })
    }
    throw new Failure('kind 必须是 system / playlist / clear')
  }
  if (method === 'POST' && path === '/api/login/start') {
    const body = await readBody(req)
    const platform = platformOf(body.platform)
    pruneHandles()
    const handle = await startQr(platform)
    const id = randomBytes(12).toString('hex')
    handles.set(id, { handle, startedAt: Date.now() })
    let image = handle.image
    if (!image && handle.url) {
      image = `data:image/svg+xml;base64,${Buffer.from(toSvg(encode(handle.url), { margin: 4 }), 'utf8').toString('base64')}`
    }
    return send(res, 200, {
      ok: true,
      id,
      platform,
      image,
      url: handle.url,
      expiresAt: handle.expiresAt,
      message: handle.message,
      pollIntervalMs: QR_POLL_INTERVAL_MS[platform],
    })
  }
  if (method === 'POST' && path === '/api/login/poll') {
    const body = await readBody(req)
    const id = typeof body.id === 'string' ? body.id : ''
    const entry = handles.get(id)
    if (!entry) throw new Failure('二维码会话不存在或已过期，请重新生成')
    const poll = await pollQr(entry.handle)
    if (poll.status !== 'confirmed') {
      const retryAfterMs = poll.retryAfterMs ?? 0
      return send(res, 200, {
        ok: true,
        status: poll.status,
        message: poll.message,
        retryAfterMs,
        // 冷却剩余秒数：前端据此展示倒计时，冷却期内后端不会向上游发请求。
        retryAfterSeconds: Math.ceil(retryAfterMs / 1000),
        cooling: poll.cooling === true,
      })
    }
    if (!poll.cookie) throw new Failure('扫码已确认但未拿到会话 Cookie，请重新扫码')
    const platform = entry.handle.platform
    const saved = await saveSession(platform, poll.cookie, {
      ...(entry.handle.qq?.bridgeCookie ? { bridgeCookie: entry.handle.qq.bridgeCookie } : {}),
      ...(poll.nickname ? { nickname: poll.nickname } : {}),
    })
    const account = await adapterFor(platform, { cookie: saved.cookie, bridgeCookie: saved.bridgeCookie }).account()
    await saveSession(platform, saved.cookie, {
      ...(saved.bridgeCookie ? { bridgeCookie: saved.bridgeCookie } : {}),
      nickname: poll.nickname ?? account.name,
      accountId: account.id,
    })
    handles.delete(id)
    return send(res, 200, { ok: true, status: 'confirmed', message: `登录成功：${platformLabel(platform)} 账号 ${account.id}`, account })
  }
  if (method === 'POST' && path === '/api/preview') {
    const body = await readBody(req)
    const from = platformOf(body.from, '源平台')
    const to = platformOf(body.to, '目标平台')
    const plan = await preview(from, to, {
      resolve: body.resolve !== false,
      ...(typeof body.searchLimit === 'number' ? { searchLimit: body.searchLimit } : {}),
    })
    return send(res, 200, { ok: true, plan })
  }
  if (method === 'POST' && path === '/api/preview-all') {
    const body = await readBody(req)
    const plans = await previewAll({ resolve: body.resolve !== false })
    return send(res, 200, { ok: true, plans })
  }
  if (method === 'POST' && path === '/api/sync') {
    const body = await readBody(req)
    if (body.confirm !== true) throw new Failure('未确认：同步只会新增目标平台收藏，但必须显式确认（confirm=true）')
    const from = platformOf(body.from, '源平台')
    const to = platformOf(body.to, '目标平台')
    const only = parseOnlyIds(body.only)
    const report = await sync(from, to, {
      ...(typeof body.searchLimit === 'number' ? { searchLimit: body.searchLimit } : {}),
      ...(only ? { only } : {}),
    })
    // 与 CLI（cli.ts cmdSync）保持一致：每次同步结束都原子更新本地统一喜欢库 state/library.json，
    // 任一平台新增喜欢 → 同步到其他平台 + 同步到本地记录。
    const library = await updateLibraryFromReport(report)
    return send(res, 200, { ok: true, report, library: librarySummary(library) })
  }
  send(res, 404, { ok: false, error: `未知接口：${method} ${path}` })
}

export async function startServer(port = 8730): Promise<string> {
  const server = createServer((req, res) => {
    void (async () => {
      try {
        localOnly(req, port)
        await route(req, res, port)
      } catch (error) {
        if (res.headersSent) return
        if (error instanceof AuthFailure) return send(res, 401, { ok: false, error: `鉴权失效：${error.message}` })
        if (error instanceof Failure) return send(res, 400, { ok: false, error: error.message })
        send(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
      }
    })()
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => {
      const address = server.address()
      if (address && typeof address !== 'string') port = address.port
      resolve()
    })
  })
  return `http://127.0.0.1:${port}/`
}

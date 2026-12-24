// 本地网页：二维码扫码、连接状态、汽水选单确认、六向只读预览与同步触发。
// 只监听 127.0.0.1；拒绝非本机 Host 与跨站 Origin，避免浏览器里的其他页面借本机接口写收藏。
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createHash, randomBytes } from 'node:crypto'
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
import { sessionLiveness } from './platforms/keepalive.ts'
import { LLM_DEFAULTS, LLM_PRESETS, llmProbeProvider, loadLlmConfig, publicLlmConfig, resolveLlmConfig, saveLlmConfig } from './core/llm-config.ts'
import { probeLlm } from './core/matcher.ts'

const MAX_BODY = 64 * 1024
const handles = new Map<string, { handle: QrHandle; startedAt: number }>()

function send(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  })
  res.end(body)
}

function sendHtml(res: ServerResponse, html: string): void {
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': `default-src 'none'; script-src 'sha256-${PAGE_SCRIPT_HASH}'; style-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'`,
  })
  res.end(html)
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
  return { ok: true, config: publicLlmConfig(config), presets: LLM_PRESETS, defaults: LLM_DEFAULTS }
}

function platformOf(value: unknown, what = '平台'): Platform {
  if (typeof value !== 'string' || !isPlatform(value)) throw new Failure(`${what} 必须是 soda / netease / qq 之一`)
  return value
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
        row.note =
          session.accountId && session.accountId !== account.id
            ? `账号已变化：会话记录 ${session.accountId}，当前 ${account.id}。请重新扫码登录，旧账本不会复用。`
            : '联网核对通过'
      } catch (error) {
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

  if (method === 'GET' && (path === '/' || path === '/index.html')) return sendHtml(res, PAGE)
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
  // 本地喜欢库概要 + 各平台会话存活/上次保活时间：纯本地只读，不联网、不写任何平台。
  if (method === 'GET' && path === '/api/watch-state') {
    const library = openLibrary()
    return send(res, 200, {
      ok: true,
      library: librarySummary(library),
      sessions: PLATFORMS.map((platform) => sessionLiveness(platform)),
    })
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
    const report = await sync(from, to, {
      ...(typeof body.searchLimit === 'number' ? { searchLimit: body.searchLimit } : {}),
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

const PAGE = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Music Pilot 0.2.3-cn.4 本地控制台</title>
<style>
  :root { color-scheme: light dark; }
  body { font: 15px/1.6 system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif; margin: 0; padding: 24px; max-width: 1100px; }
  h1 { font-size: 20px; margin: 0 0 4px; }
  h2 { font-size: 16px; margin: 28px 0 8px; }
  section { border: 1px solid #8884; border-radius: 10px; padding: 16px; margin-bottom: 16px; }
  table { border-collapse: collapse; width: 100%; font-size: 14px; }
  th, td { border-bottom: 1px solid #8883; padding: 6px 8px; text-align: left; vertical-align: top; }
  button { font: inherit; padding: 6px 12px; border-radius: 8px; border: 1px solid #8886; background: #8881; cursor: pointer; }
  button[disabled] { opacity: .5; cursor: not-allowed; }
  select, input { font: inherit; padding: 5px 8px; border-radius: 8px; border: 1px solid #8886; background: transparent; }
  .row { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
  .muted { color: #8889; font-size: 13px; }
  .bad { color: #c0392b; }
  .ok { color: #1e8449; }
  .warn { color: #b9770e; }
  pre { background: #8881; padding: 10px; border-radius: 8px; overflow: auto; font-size: 13px; }
  img.qr { width: 240px; height: 240px; image-rendering: pixelated; border: 1px solid #8884; border-radius: 8px; background: #fff; }
  .state { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; }
  #llmControls { border: 0; padding: 0; margin: 0; min-width: 0; }
  #llmControls .row, #llmFeedback { margin-top: 12px; }
  #llmFields:not([hidden]) { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 240px), 1fr)); gap: 8px 12px; margin-top: 12px; }
  #llmFields label { display: grid; gap: 4px; min-width: 0; }
  #llmFields input, #llmFields select, #llmControls select { min-width: 0; max-width: 100%; }
  #llmConfig small { display: block; }
</style>
</head>
<body>
<h1>Music Pilot 0.2.3-cn.4 本地控制台</h1>
<div class="muted">只监听本机 127.0.0.1。预览是只读的；同步只会向目标平台新增收藏，绝不删除。</div>

<section>
  <h2>连接状态</h2>
  <div class="row"><button id="refresh">刷新（联网核对账号）</button><span id="statusNote" class="muted"></span></div>
  <table id="statusTable"><thead><tr><th>平台</th><th>状态</th><th>账号</th><th>说明</th></tr></thead><tbody></tbody></table>
</section>

<section>
  <h2>本地喜欢库与登录态保活</h2>
  <div class="muted">只读展示：统一本地喜欢库（state/library.json）概要与各平台会话存活、上次保活时间。后台自动监听请用 npm run cli -- watch。</div>
  <div class="row" style="margin-top:8px"><button id="watchRefresh">刷新（只读本地状态）</button><span id="watchNote" class="muted"></span></div>
  <div id="libraryInfo" class="muted"></div>
  <table id="livenessTable"><thead><tr><th>平台</th><th>会话</th><th>上次保活</th><th>说明</th></tr></thead><tbody></tbody></table>
</section>

<section>
  <h2>扫码登录</h2>
  <div class="row">
    <button data-login="soda">汽水音乐</button>
    <button data-login="netease">网易云音乐</button>
    <button data-login="qq">QQ 音乐</button>
    <button id="loginDiscard" hidden>作废当前二维码</button>
    <span id="loginMsg" class="muted">点击平台按钮生成二维码，用手机客户端扫码。</span>
  </div>
  <div class="row" style="margin-top:8px"><span id="loginState" class="muted"></span></div>
  <div class="row" style="margin-top:12px"><img id="qr" class="qr" alt="二维码" hidden><div id="qrText" class="muted"></div></div>
</section>

<section>
  <h2>汽水「我喜欢」来源</h2>
  <div class="muted">系统判据不可用时，本工具绝不凭歌单名或 is_favorite 自动选中疑似自建歌单。</div>
  <div class="row" style="margin-top:8px"><button id="sodaRefresh">查看判据与本人歌单</button></div>
  <div id="sodaInfo" class="muted"></div>
  <table id="sodaTable" hidden><thead><tr><th>歌单 ID</th><th>名称</th><th>曲目数</th><th>判定</th><th>操作</th></tr></thead><tbody></tbody></table>
</section>

<section id="llmConfig" aria-labelledby="llmHeading">
  <h2 id="llmHeading">大模型选曲配置</h2>
  <p>仅在确定性规则无法区分候选时，把曲目信息和候选列表发给生效的 Provider。</p>
  <p>已启用的本地 Provider 优先。未启用或未选生效项时，使用完整的环境变量配置；两者都不可用时，存疑曲目不会写入。</p>
  <form id="llmForm" autocomplete="off">
    <fieldset id="llmControls" disabled>
      <div class="row">
        <label><input type="checkbox" id="llmEnabled"> 启用大模型选曲</label>
        <label>生效 Provider <select id="llmActive"></select></label>
      </div>
      <div class="row">
        <label>编辑 Provider <select id="llmEditing"></select></label>
        <button type="button" id="llmAdd">新增 Provider</button>
        <button type="button" id="llmDelete">删除所选</button>
      </div>
      <div id="llmFields" hidden>
        <label>快捷预设 <select id="llmPreset"></select></label>
        <label>名称 <input id="llmName" maxlength="100"></label>
        <label>Base URL <input id="llmBase" type="url" maxlength="2048" placeholder="https://api.example.com/v1"></label>
        <label>Model ID <input id="llmModel" maxlength="200"></label>
        <label>API Key <input id="llmKey" type="password" autocomplete="new-password" maxlength="2048" aria-describedby="llmKeyHint"><small id="llmKeyHint"></small></label>
        <label>请求超时（ms） <input id="llmTimeout" type="number" min="1" max="120000"></label>
        <label>重试次数 <input id="llmRetries" type="number" min="0" max="5"></label>
      </div>
      <div class="row">
        <button type="submit" id="llmSave">保存配置</button>
        <button type="button" id="llmTest">测试连通性</button>
        <small>测试所选 Provider，不保存配置。远程服务建议使用 HTTPS。</small>
      </div>
    </fieldset>
  </form>
  <div id="llmFeedback" role="status" aria-live="polite">读取配置中…</div>
</section>

<section>
  <h2>六向只读差异预览</h2>
  <div class="row">
    <select id="from"></select><span>→</span><select id="to"></select>
    <button id="previewOne">预览该方向</button>
    <button id="previewAll">一次预览全部六向</button>
    <label class="muted"><input type="checkbox" id="resolve" checked> 用目标平台搜索补全候选</label>
  </div>
  <div id="previewNote" class="muted"></div>
  <div id="plans"></div>
</section>

<section>
  <h2>单向增量同步（只新增）</h2>
  <div class="row">
    <label><input type="checkbox" id="confirm"> 我确认：只向目标平台新增收藏，绝不删除；不明状态会先回读确认</label>
    <button id="sync">同步上面选中的方向</button>
  </div>
  <div id="syncNote" class="muted"></div>
  <pre id="syncOut" hidden></pre>
</section>

<script>
const $ = (id) => document.getElementById(id);
const labels = { soda: '汽水音乐', netease: '网易云音乐', qq: 'QQ 音乐' };
const stateText = { present: '目标已有', done: '已同步过', ready: '可新增', pending: '待确认（上次写入结果不明）', suppressed: '已抑制（不再补写）', uncertain: '存疑（不写入）', unmatched: '目标找不到', unresolved: '未搜索', blocked: '跨源拦截（另一来源写入结果未知）' };
const stateClass = { present: 'ok', done: 'ok', ready: 'ok', pending: 'warn', suppressed: 'warn', uncertain: 'bad', unmatched: 'bad', unresolved: 'muted', blocked: 'warn' };

async function api(path, options = {}) {
  const res = await fetch(path, { ...options, headers: { 'Content-Type': 'application/json', ...(options.headers || {}) } });
  const data = await res.json().catch(() => ({ ok: false, error: 'HTTP ' + res.status }));
  if (!res.ok || data.ok === false) throw new Error(data.error || ('HTTP ' + res.status));
  return data;
}

let llmConfig;
let llmDefaults;
let llmPresets;
let editingId = '';
const llmInputs = { llmName: 'name', llmBase: 'baseUrl', llmModel: 'model', llmKey: 'apiKey', llmTimeout: 'timeoutMs', llmRetries: 'maxRetries' };

function llmOptions(id, rows, placeholder, selected) {
  const select = $(id);
  select.replaceChildren(new Option(placeholder, ''));
  for (const row of rows) select.add(new Option(row.name || '未命名 Provider', row.id));
  select.value = selected || '';
}

function editingProvider() {
  return llmConfig.providers.find(p => p.id === editingId);
}

function renderLlm() {
  const provider = editingProvider();
  $('llmEnabled').checked = llmConfig.enabled;
  llmOptions('llmActive', llmConfig.providers, '未选择', llmConfig.activeId);
  llmOptions('llmEditing', llmConfig.providers, '未选择', editingId);
  llmOptions('llmPreset', llmPresets, '选择后填充', '');
  $('llmFields').hidden = !provider;
  $('llmDelete').disabled = $('llmTest').disabled = !provider;
  $('llmAdd').disabled = llmConfig.providers.length >= 20;
  for (const [id, key] of Object.entries(llmInputs)) {
    $(id).disabled = !provider;
    $(id).value = provider?.[key] ?? '';
  }
  $('llmKeyHint').textContent = provider?.keyMask
    ? '已保存 ' + provider.keyMask + '；留空保留。更换服务前请确认该密钥适用。'
    : '未保存密钥；本地服务不要求鉴权时可留空。';
}

function applyLlmView(data) {
  llmConfig = data.config;
  llmConfig.providers = data.config.providers.map(p => ({ ...p, keyMask: p.apiKey, apiKey: '' }));
  llmDefaults = data.defaults;
  llmPresets = data.presets;
  if (!editingProvider()) editingId = llmConfig.activeId || llmConfig.providers[0]?.id || '';
  renderLlm();
}

function llmMessage(text, state) {
  $('llmFeedback').textContent = text;
  $('llmFeedback').className = state || '';
}

async function loadLlm() {
  try {
    applyLlmView(await api('/api/llm/config'));
    llmMessage('');
    $('llmControls').disabled = false;
  } catch (error) { llmMessage(error.message, 'bad'); }
}

function providerPayload({ keyMask, hasKey, ...provider }) { return provider; }

async function submitLlm(test) {
  $('llmControls').disabled = true;
  llmMessage(test ? '正在连接所选模型…' : '正在保存…');
  try {
    const body = test ? { provider: providerPayload(editingProvider()) }
      : { ...llmConfig, providers: llmConfig.providers.map(providerPayload) };
    const data = await api('/api/llm/' + (test ? 'test' : 'config'), { method: 'POST', body: JSON.stringify(body) });
    if (!test) applyLlmView(data);
    llmMessage(test ? data.message : '已保存。下一次预览或同步使用最新配置。', 'ok');
  } catch (error) { llmMessage(error.message, 'bad'); }
  finally { $('llmControls').disabled = false; }
}

for (const [id, key] of Object.entries(llmInputs)) {
  $(id).oninput = () => {
    const input = $(id);
    editingProvider()[key] = input.type === 'number' ? input.valueAsNumber : input.value;
    if (key === 'name') llmOptions('llmActive', llmConfig.providers, '未选择', llmConfig.activeId);
    if (key === 'name') llmOptions('llmEditing', llmConfig.providers, '未选择', editingId);
  };
}
$('llmEnabled').onchange = () => { llmConfig.enabled = $('llmEnabled').checked; };
$('llmActive').onchange = () => { llmConfig.activeId = $('llmActive').value || null; };
$('llmEditing').onchange = () => { editingId = $('llmEditing').value; renderLlm(); };
$('llmPreset').onchange = () => {
  const preset = llmPresets.find(p => p.id === $('llmPreset').value);
  if (preset) {
    Object.assign(editingProvider(), { name: preset.name, baseUrl: preset.baseUrl, model: preset.model });
    renderLlm();
  }
};
$('llmAdd').onclick = () => {
  editingId = crypto.randomUUID();
  llmConfig.providers.push({ id: editingId, name: '新 Provider', protocol: 'openai-compatible', baseUrl: '', apiKey: '', model: '', ...llmDefaults });
  if (llmConfig.providers.length === 1) llmConfig.activeId = editingId;
  renderLlm();
  $('llmPreset').focus();
  llmMessage('新增项尚未保存。');
};
$('llmDelete').onclick = () => {
  const removingActive = llmConfig.activeId === editingId;
  llmConfig.providers = llmConfig.providers.filter(p => p.id !== editingId);
  if (removingActive) {
    llmConfig.activeId = null;
    llmConfig.enabled = false;
  }
  editingId = llmConfig.providers[0]?.id || '';
  renderLlm();
  llmMessage(removingActive ? '已移除生效项并关闭启用开关，保存后生效。' : '已移除所选项，保存后生效。');
};
$('llmForm').onsubmit = (event) => { event.preventDefault(); void submitLlm(false); };
$('llmTest').onclick = () => { if ($('llmBase').reportValidity()) void submitLlm(true); };

function fillSelects() {
  for (const id of ['from', 'to']) {
    const el = $(id);
    el.innerHTML = '';
    for (const key of Object.keys(labels)) {
      const opt = document.createElement('option');
      opt.value = key;
      opt.textContent = labels[key];
      el.appendChild(opt);
    }
  }
  $('from').value = 'soda';
  $('to').value = 'netease';
}

async function refreshStatus(probe) {
  $('statusNote').textContent = '读取中…';
  try {
    const data = await api('/api/status' + (probe ? '?probe=1' : ''));
    const body = $('statusTable').querySelector('tbody');
    body.innerHTML = '';
    for (const row of data.rows) {
      const tr = document.createElement('tr');
      tr.innerHTML = '<td>' + row.label + '</td><td class="' + (row.logged ? 'ok' : 'bad') + '">' + (row.logged ? '已保存会话' : '未登录') + '</td><td class="state">' + (row.accountId ?? '—') + '</td><td>' + row.note + '</td>';
      body.appendChild(tr);
    }
    $('statusNote').textContent = probe ? '已联网核对' : '仅本地会话（点刷新可联网核对）';
  } catch (error) {
    $('statusNote').innerHTML = '<span class="bad">' + error.message + '</span>';
  }
}

let loginTimer = null;
let loginTicker = null;
// 当前正在轮询的二维码会话；非空时平台按钮被禁用，避免误点把正在确认的二维码作废。
let loginSession = null;
function setLoginButtons(disabled) {
  for (const btn of document.querySelectorAll('[data-login]')) btn.disabled = disabled;
  $('loginDiscard').hidden = !disabled;
}
function endLogin(message, bad) {
  clearTimeout(loginTimer);
  clearInterval(loginTicker);
  loginTimer = null;
  loginTicker = null;
  loginSession = null;
  setLoginButtons(false);
  $('loginState').textContent = '';
  if (message !== undefined) {
    if (bad) $('loginMsg').innerHTML = '<span class="bad">' + message + '</span>';
    else $('loginMsg').textContent = message;
  }
}
// 每秒刷新一次有效期与轮询状态（纯本地倒计时，不打接口）。
function renderLoginState() {
  if (!loginSession) return;
  const left = Math.max(0, Math.ceil((loginSession.expiresAt - Date.now()) / 1000));
  const cooling = Math.max(0, Math.ceil((loginSession.coolingUntil - Date.now()) / 1000));
  const parts = ['二维码有效期剩余 ' + left + ' 秒'];
  if (cooling > 0) parts.push('上游限流冷却中，还需 ' + cooling + ' 秒（冷却期内后端不向上游发请求）');
  else if (loginSession.nextPollAt) parts.push('下次轮询 ' + Math.max(0, Math.ceil((loginSession.nextPollAt - Date.now()) / 1000)) + ' 秒后（每 ' + Math.round(loginSession.intervalMs / 1000) + ' 秒一轮）');
  parts.push('状态：' + loginSession.status);
  $('loginState').textContent = parts.join('；');
  if (left === 0) endLogin('二维码已过期，请重新生成', true);
}
function scheduleLoginPoll(delayMs) {
  clearTimeout(loginTimer);
  loginSession.nextPollAt = Date.now() + delayMs;
  loginTimer = setTimeout(pollLogin, delayMs);
}
async function pollLogin() {
  if (!loginSession) return;
  const id = loginSession.id;
  try {
    const poll = await api('/api/login/poll', { method: 'POST', body: JSON.stringify({ id }) });
    if (!loginSession || loginSession.id !== id) return;
    loginSession.status = poll.status;
    loginSession.coolingUntil = poll.cooling ? Date.now() + (poll.retryAfterMs || 0) : 0;
    $('loginMsg').textContent = poll.message;
    if (poll.status === 'confirmed') { $('qr').hidden = true; endLogin(poll.message, false); await refreshStatus(true); return; }
    if (poll.status === 'expired' || poll.status === 'failed') { endLogin(poll.message, true); return; }
    // 冷却期按后端给的剩余秒数等待，绝不继续高频打接口。
    const wait = Math.max(loginSession.intervalMs, poll.retryAfterMs || 0);
    scheduleLoginPoll(wait);
    renderLoginState();
  } catch (error) {
    endLogin(error.message, true);
  }
}
async function startLogin(platform) {
  if (loginSession) return; // 按钮已禁用；双保险：已有生效二维码时不再生成新的。
  $('loginMsg').textContent = '正在生成二维码…';
  $('qr').hidden = true;
  $('qrText').textContent = '';
  try {
    const data = await api('/api/login/start', { method: 'POST', body: JSON.stringify({ platform }) });
    if (data.image) { $('qr').src = data.image; $('qr').hidden = false; }
    $('qrText').textContent = data.url ? ('二维码地址：' + data.url) : '';
    $('loginMsg').textContent = data.message + '（有效期至 ' + new Date(data.expiresAt).toLocaleTimeString() + '）';
    loginSession = {
      id: data.id,
      platform,
      expiresAt: data.expiresAt,
      intervalMs: data.pollIntervalMs || 6000,
      coolingUntil: 0,
      nextPollAt: 0,
      status: 'waiting',
    };
    setLoginButtons(true);
    clearInterval(loginTicker);
    loginTicker = setInterval(renderLoginState, 1000);
    renderLoginState();
    scheduleLoginPoll(loginSession.intervalMs);
  } catch (error) {
    endLogin(error.message, true);
  }
}

async function sodaRefresh() {
  $('sodaInfo').textContent = '读取中…';
  $('sodaTable').hidden = true;
  try {
    const data = await api('/api/soda/state');
    if (!data.logged) { $('sodaInfo').textContent = data.message; return; }
    const probe = data.probe;
    $('sodaInfo').innerHTML = '账号 <span class="state">' + data.account.id + '</span>；系统「我喜欢」判据：' +
      (probe.ok ? '<span class="ok">可用</span>' : '<span class="bad">不可用（' + probe.reason + '）</span>') +
      '；当前确认：' + (data.selection ? data.selection.label : '<span class="warn">未确认（预览与同步都会零写入中止）</span>');
    const body = $('sodaTable').querySelector('tbody');
    body.innerHTML = '';
    for (const c of data.candidates) {
      const tr = document.createElement('tr');
      const verdict = c.suspect ? '<span class="bad">疑似自建：' + c.reasons.join('；') + '（永不自动选中）</span>' : '<span class="ok">普通歌单</span>';
      tr.innerHTML = '<td class="state">' + c.id + '</td><td>' + c.name + '</td><td>' + (c.trackCount ?? '未知') + '</td><td>' + verdict + '</td><td></td>';
      const btn = document.createElement('button');
      btn.textContent = c.suspect ? '我已人工核对，确认选它' : '确认选它';
      btn.onclick = async () => {
        try {
          const res = await api('/api/soda/select', { method: 'POST', body: JSON.stringify({ kind: 'playlist', id: c.id, verified: c.suspect }) });
          $('sodaInfo').innerHTML = '<span class="ok">' + res.message + '</span>';
          await sodaRefresh();
        } catch (error) { $('sodaInfo').innerHTML = '<span class="bad">' + error.message + '</span>'; }
      };
      tr.lastElementChild.appendChild(btn);
      body.appendChild(tr);
    }
    $('sodaTable').hidden = false;
  } catch (error) {
    $('sodaInfo').innerHTML = '<span class="bad">' + error.message + '</span>';
  }
}

function renderPlan(plan) {
  const wrap = document.createElement('div');
  const counts = Object.entries(plan.counts).filter(([, n]) => n > 0).map(([k, n]) => stateText[k] + ' ' + n).join('，');
  wrap.innerHTML = '<h3>' + labels[plan.from] + ' → ' + labels[plan.to] + '</h3><div class="muted">源 ' + plan.sourceSelection + '；目标 ' + plan.targetSelection + '；源 ' + plan.items.length + ' 首。' + (counts || '无差异') + '</div>';
  const table = document.createElement('table');
  table.innerHTML = '<thead><tr><th>状态</th><th>源曲目</th><th>目标候选</th><th>原因</th></tr></thead>';
  const body = document.createElement('tbody');
  for (const item of plan.items) {
    const tr = document.createElement('tr');
    tr.innerHTML = '<td class="' + (stateClass[item.state] || '') + '">' + (stateText[item.state] || item.state) + '</td><td>' + item.source.title + ' / ' + item.source.artist + '</td><td>' + (item.target ? (item.target.title + ' / ' + item.target.artist) : '—') + '</td><td class="muted">' + item.reason + '</td>';
    body.appendChild(tr);
  }
  table.appendChild(body);
  wrap.appendChild(table);
  return wrap;
}

async function runPreview(all) {
  $('previewNote').textContent = '只读预览中（不写任何平台）…';
  $('plans').innerHTML = '';
  try {
    const body = all ? { resolve: $('resolve').checked } : { from: $('from').value, to: $('to').value, resolve: $('resolve').checked };
    const data = await api(all ? '/api/preview-all' : '/api/preview', { method: 'POST', body: JSON.stringify(body) });
    const plans = all ? data.plans : [data.plan];
    for (const plan of plans) $('plans').appendChild(renderPlan(plan));
    $('previewNote').textContent = '完成：' + plans.length + ' 个方向，全部只读，未发出任何写入请求。';
  } catch (error) {
    $('previewNote').innerHTML = '<span class="bad">' + error.message + '</span>';
  }
}

async function runSync() {
  if (!$('confirm').checked) { $('syncNote').innerHTML = '<span class="bad">请先勾选确认。</span>'; return; }
  $('syncNote').textContent = '同步中…';
  $('syncOut').hidden = true;
  try {
    const data = await api('/api/sync', { method: 'POST', body: JSON.stringify({ from: $('from').value, to: $('to').value, confirm: true }) });
    const r = data.report;
    $('syncNote').innerHTML = (r.aborted ? '<span class="bad">已中止：' + r.abortReason + '</span>' : '<span class="ok">完成</span>') +
      '；新增 ' + r.written.length + '，回读确认 ' + r.confirmedByReadback.length + '，抑制 ' + r.suppressed.length + '，待确认 ' + r.pending.length + '，跳过 ' + r.skipped.length + '。';
    $('syncOut').textContent = JSON.stringify(r, null, 2);
    $('syncOut').hidden = false;
  } catch (error) {
    $('syncNote').innerHTML = '<span class="bad">' + error.message + '</span>';
  }
}

async function refreshWatchState() {
  $('watchNote').textContent = '读取中…';
  try {
    const data = await api('/api/watch-state');
    const lib = data.library;
    $('libraryInfo').textContent = '曲目 ' + lib.tracks + ' 首；多平台已铺开 ' + lib.multiPlatform + ' 首；仅单平台 ' + lib.singlePlatform + ' 首；汽水 ' + lib.byPlatform.soda + ' / 网易云 ' + lib.byPlatform.netease + ' / QQ ' + lib.byPlatform.qq + '；最近更新 ' + (lib.updatedAt ? new Date(lib.updatedAt).toLocaleString() : '尚未写入');
    const body = $('livenessTable').querySelector('tbody');
    body.innerHTML = '';
    for (const row of data.sessions) {
      const tr = document.createElement('tr');
      const at = row.lastRefreshedAt ?? row.lastVerifiedAt;
      const state = !row.logged ? '<span class="bad">未登录</span>' : row.expired ? '<span class="bad">已过期需重登</span>' : '<span class="ok">存活</span>';
      tr.innerHTML = '<td>' + row.label + '</td><td>' + state + '</td><td class="state">' + (at ? new Date(at).toLocaleString() : '尚未保活') + '</td><td>' + row.note + '</td>';
      body.appendChild(tr);
    }
    $('watchNote').textContent = '已读取本地状态（未联网）。';
  } catch (error) {
    $('watchNote').innerHTML = '<span class="bad">' + error.message + '</span>';
  }
}

fillSelects();
refreshStatus(false);
refreshWatchState();
loadLlm();
$('refresh').onclick = () => refreshStatus(true);
$('watchRefresh').onclick = refreshWatchState;
for (const btn of document.querySelectorAll('[data-login]')) btn.onclick = () => startLogin(btn.dataset.login);
$('loginDiscard').onclick = () => { $('qr').hidden = true; endLogin('已作废当前二维码，可重新选择平台生成。', false); };
$('sodaRefresh').onclick = sodaRefresh;
$('previewOne').onclick = () => runPreview(false);
$('previewAll').onclick = () => runPreview(true);
$('sync').onclick = runSync;
</script>
</body>
</html>
`

// The console contains a password field: injected HTML must not be able to execute scripts.
const PAGE_SCRIPT_HASH = createHash('sha256').update(PAGE.slice(PAGE.indexOf('<script>') + 8, PAGE.indexOf('</script>'))).digest('base64')

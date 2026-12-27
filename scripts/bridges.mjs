import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, openSync, closeSync, readdirSync, readFileSync, readlinkSync, realpathSync,
  renameSync, rmSync, rmdirSync, statSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { neteaseEdits } from '../patches/netease-proxy.mjs'
import { qqEdits } from '../patches/qq-search-cookie.mjs'

export const repo = fileURLToPath(new URL('..', import.meta.url))
const host = '127.0.0.1'
const neteasePackage = '@neteasecloudmusicapienhanced/api'
const neteaseVersion = '4.42.0'
const qqRepo = 'https://github.com/Yyyangshenghao/simple-music.git'
const qqCommit = '784a45c3981d362747e6c4f0f76085663c6b015a'
const tsxVersion = '4.22.4'
const tsxLoader = '.music-pilot-loader/node_modules/tsx/dist/loader.mjs'
const nonceKey = 'MUSICPILOT_BRIDGE_INSTANCE'

function numberEnv(env, name, fallback, max) {
  const raw = env[name] ?? String(fallback)
  if (!/^\d+$/.test(raw) || Number(raw) < 1 || Number(raw) > max) throw new Error(`${name} 必须为 1–${max} 的整数`)
  return Number(raw)
}

export function bridgeConfig(env = process.env) {
  const root = resolve(env.MUSICPILOT_BRIDGES_DIR || join(env.XDG_DATA_HOME || join(homedir(), '.local/share'), 'music-pilot-bridges'))
  // Do not change pre-existing, manually installed bridges in the same base directory.
  const managed = join(root, 'managed-v1')
  const neteasePort = numberEnv(env, 'MUSICPILOT_NETEASE_PORT', 3000, 65535)
  const qqPort = numberEnv(env, 'MUSICPILOT_QQ_PORT', 3300, 65535)
  if (neteasePort === qqPort) throw new Error('网易云桥与 QQ 桥不能使用同一个端口')
  const timeout = numberEnv(env, 'MUSICPILOT_BRIDGE_TIMEOUT_MS', 60000, 600000)
  const services = [
    { name: 'netease', port: neteasePort, cwd: join(managed, 'netease/node_modules', neteasePackage), entry: 'app.js' },
    { name: 'qq', port: qqPort, cwd: join(managed, 'qq'), entry: 'server/index.ts', loader: tsxLoader },
  ].map(service => {
    const run = join(managed, 'run', `${service.name}-${service.port}`)
    return { ...service, timeout, run, pidFile: join(run, 'bridge.pid'), base: `http://${host}:${service.port}` }
  })
  return { managed, services }
}

const isFile = path => {
  try { return statSync(path).isFile() } catch (error) { if (error?.code === 'ENOENT') return false; throw error }
}
const installed = service => isFile(join(service.cwd, service.entry)) && (!service.loader || isFile(join(service.cwd, service.loader)))
const makeDir = path => mkdirSync(path, { recursive: true, mode: 0o700 })

// Atomic mkdir serializes setup per installation and start/stop per service/port.
// Never automatically break a lock: after an abrupt kill, report its path for manual inspection.
async function locked(path, fn, signal, timeout = 60000) {
  makeDir(dirname(path))
  const deadline = Date.now() + timeout
  while (true) {
    signal?.throwIfAborted()
    try { mkdirSync(path, { mode: 0o700 }); break } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      if (Date.now() >= deadline) throw new Error(`桥操作锁未释放：${path}（确认没有管理命令在运行后再移除）`)
      await pause(100, undefined, { signal })
    }
  }
  try { return await fn() } finally { rmdirSync(path) }
}

export function runChild(command, args, options = {}) {
  const { signal, ...spawnOptions } = options
  signal?.throwIfAborted()
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: 'inherit', ...spawnOptions })
    const abort = () => child.kill('SIGTERM')
    signal?.addEventListener('abort', abort, { once: true })
    child.once('error', reject)
    child.once('close', (code, killedBy) => {
      signal?.removeEventListener('abort', abort)
      if (signal?.aborted) reject(signal.reason)
      else if (code === 0) resolve()
      else reject(new Error(`${command} ${args.join(' ')} 退出：${killedBy ?? code}`))
    })
  })
}

function applyEdits(cwd, edits) {
  const files = new Map()
  for (const [file, before, after] of edits) {
    const path = join(cwd, file)
    const source = files.get(path) ?? readFileSync(path, 'utf8')
    if (source.split(after).length === 2) continue
    if (source.split(before).length !== 2) throw new Error(`补丁无法唯一匹配：${path}`)
    files.set(path, source.replace(before, () => after))
  }
  for (const [path, contents] of files) {
    const tmp = `${path}.${randomUUID()}.tmp`
    try {
      writeFileSync(tmp, contents, { flag: 'wx', mode: statSync(path).mode & 0o777 })
      renameSync(tmp, path)
    } finally { rmSync(tmp, { force: true }) }
  }
}

export async function setupBridges(config, signal) {
  await locked(join(config.managed, 'setup.lock'), async () => {
    for (const service of config.services) {
      signal?.throwIfAborted()
      const netease = service.name === 'netease'
      const destination = join(config.managed, service.name)
      const edits = netease ? neteaseEdits : qqEdits
      if (installed(service)) {
        applyEdits(service.cwd, edits)
        console.log(`${service.name} 桥已安装：${service.cwd}`)
        continue
      }
      const stage = mkdtempSync(join(config.managed, '.setup-'))
      const options = { cwd: stage, signal }
      try {
        if (netease) {
          writeFileSync(join(stage, 'package.json'), '{"private":true}\n')
          await runChild('npm', ['install', '--save-exact', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', `${neteasePackage}@${neteaseVersion}`], options)
          const cwd = join(stage, 'node_modules', neteasePackage)
          if (!isFile(join(cwd, service.entry))) throw new Error('网易云安装缺少运行入口')
          applyEdits(cwd, edits)
        } else {
          await runChild('git', ['init', '--quiet'], options)
          await runChild('git', ['remote', 'add', 'origin', qqRepo], options)
          await runChild('git', ['fetch', '--quiet', '--depth=1', 'origin', qqCommit], options)
          await runChild('git', ['checkout', '--quiet', '--detach', qqCommit], options)
          await runChild('npm', ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], options)
          const loaderDir = join(stage, '.music-pilot-loader')
          makeDir(loaderDir)
          writeFileSync(join(loaderDir, 'package.json'), '{"private":true}\n')
          await runChild('npm', ['install', '--save-exact', '--ignore-scripts', '--no-audit', '--no-fund', `tsx@${tsxVersion}`], { ...options, cwd: loaderDir })
          if (!isFile(join(stage, service.entry)) || !isFile(join(stage, tsxLoader))) throw new Error('QQ 安装缺少运行入口或 TS 加载器')
          applyEdits(stage, edits)
        }
        signal?.throwIfAborted()
        // Publish only complete installs; never overwrite someone else's files.
        renameSync(stage, destination)
        console.log(`${service.name} 桥安装完成：${service.cwd}`)
      } finally { rmSync(stage, { recursive: true, force: true }) }
    }
  }, signal)
}

// No proxy, redirects, login routes or credentials in readiness probes. QQ's
// QR endpoint rejects GET at the method guard before it does anything upstream.
function healthy(service, signal, timeout = 500) {
  return new Promise(resolve => {
    const qq = service.name === 'qq'
    const req = request({ host, port: service.port, method: 'GET', agent: false, signal,
      path: qq ? '/api/qq/login/qr' : '/' }, res => {
      const json = res.headers['content-type']?.startsWith('application/json')
      resolve(qq ? res.statusCode === 405 && json === true : res.statusCode >= 200 && res.statusCode < 300)
      res.destroy()
    })
    const timer = setTimeout(() => req.destroy(), timeout)
    req.once('error', () => resolve(false))
    req.once('close', () => clearTimeout(timer))
    req.end()
  })
}

const isLinux = process.platform === 'linux'

function bootId() { return readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() }

function processStat(pid) {
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
  return { state: fields[0], started: fields[19] }
}

function processMissing(pid) {
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return error?.code === 'ESRCH'
  }
}

function psProcessInfo(pid) {
  let out
  try {
    out = execFileSync('ps', ['-ww', '-p', String(pid), '-o', 'uid=,stat=,lstart=,args='], {
      encoding: 'utf8',
      env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'EACCES') {
      throw new Error(`无法执行 ps 校验进程 ${pid}：${error.message}`, { cause: error })
    }
    if (processMissing(pid)) return undefined
    throw new Error(`无法通过 ps 查询进程 ${pid}：${error?.message ?? String(error)}`, { cause: error })
  }
  if (!out) return undefined
  const match = out.match(/^(\d+)\s+(\S+)\s+([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+([\s\S]+)$/)
  if (!match) throw new Error(`无法解析 ps 输出（PID ${pid}）：${out}`)
  return { uid: Number(match[1]), state: match[2], started: match[3].replace(/\s+/g, ' '), args: match[4].trim() }
}

function processStartMeta(pid) {
  if (isLinux) return { started: processStat(pid).started, boot: bootId() }
  const info = psProcessInfo(pid)
  if (!info || info.state.includes('Z')) return undefined
  return { started: info.started }
}

function owned(service, record) {
  if (!record || record.port !== service.port ||
      (record.service !== undefined && record.service !== service.name) ||
      !Number.isSafeInteger(record.pid) || record.pid <= 1 || !/^[a-f0-9-]{36}$/.test(record.nonce)) return false
  const execPath = typeof record.execPath === 'string' && record.execPath ? record.execPath : process.execPath
  if (isLinux) {
    const root = `/proc/${record.pid}`
    try {
      const stat = processStat(record.pid)
      const env = readFileSync(`${root}/environ`, 'utf8').split('\0')
      const expectedRealExec = typeof record.realExecPath === 'string' && record.realExecPath
        ? record.realExecPath
        : realpathSync(execPath)
      return stat.state !== 'Z' && stat.started === record.started && record.boot === bootId() &&
        statSync(root).uid === process.getuid?.() && readlinkSync(`${root}/exe`) === expectedRealExec &&
        readlinkSync(`${root}/cwd`) === realpathSync(service.cwd) &&
        readFileSync(`${root}/cmdline`, 'utf8') === `${execPath}\0${service.entry}\0` &&
        env.includes(`${nonceKey}=${record.nonce}`) && env.includes(`PORT=${service.port}`) && env.includes(`HOST=${host}`)
    } catch { return false }
  }
  const info = psProcessInfo(record.pid)
  if (!info || info.state.includes('Z')) return false
  if (typeof process.getuid === 'function' && info.uid !== process.getuid()) return false
  if (typeof record.started !== 'string' || !record.started || info.started !== record.started) return false
  const expected = [`${execPath} ${service.entry}`]
  if (typeof record.realExecPath === 'string' && record.realExecPath) {
    expected.push(`${record.realExecPath} ${service.entry}`)
  } else {
    try { expected.push(`${realpathSync(execPath)} ${service.entry}`) } catch { /* ignore */ }
  }
  return expected.includes(info.args)
}

function ownsListener(service, record) {
  if (!isLinux) return owned(service, record)
  const port = service.port.toString(16).toUpperCase().padStart(4, '0')
  const tcp = readFileSync('/proc/net/tcp', 'utf8').split('\n').map(row => row.trim().split(/\s+/))
  const listener = tcp.find(row => row[1] === `0100007F:${port}` && row[3] === '0A')
  if (!listener) return false
  const fds = `/proc/${record.pid}/fd`
  try {
    return readdirSync(fds).some(fd => {
      try { return readlinkSync(join(fds, fd)) === `socket:[${listener[9]}]` } catch { return false }
    })
  } catch { return false }
}

function writeRecord(service, record) {
  const tmp = `${service.pidFile}.${record.nonce}.tmp`
  try {
    writeFileSync(tmp, `${JSON.stringify(record)}\n`, { flag: 'wx', mode: 0o600 })
    renameSync(tmp, service.pidFile)
  } finally { rmSync(tmp, { force: true }) }
}

function readRecord(service) {
  try { return JSON.parse(readFileSync(service.pidFile, 'utf8')) } catch (error) {
    if (error?.code === 'ENOENT') return undefined
    throw new Error(`无法读取桥 PID 文件：${service.pidFile}`, { cause: error })
  }
}

async function stopRecord(service, record) {
  if (owned(service, record)) {
    for (const [signal, timeout] of [['SIGTERM', 3000], ['SIGKILL', 1000]]) {
      if (!owned(service, record)) break
      try { process.kill(record.pid, signal) } catch (error) { if (error?.code !== 'ESRCH') throw error }
      const deadline = Date.now() + timeout
      while (owned(service, record) && Date.now() < deadline) await pause(50)
    }
    if (owned(service, record)) throw new Error(`无法停止 ${service.name} 桥 PID ${record.pid}`)
  }
  if (readRecord(service)?.nonce === record.nonce) rmSync(service.pidFile, { force: true })
}

async function ensureService(service, signal) {
  const reuse = () => console.log(`${service.name} 桥已就绪，复用 ${service.base}`)
  if (await healthy(service, signal)) { reuse(); return }
  return locked(join(service.run, 'operation.lock'), async () => {
    if (await healthy(service, signal)) { reuse(); return }
    signal?.throwIfAborted()
    if (!installed(service)) throw new Error(`${service.name} 桥未安装，请先运行 npm run setup:bridges，或 npm start -- --auto-setup`)
    const previous = readRecord(service)
    if (owned(service, previous)) throw new Error(`${service.name} 已启动但没有响应；请查看 ${join(service.run, 'bridge.log')}`)
    if (previous !== undefined) rmSync(service.pidFile, { force: true })
    const nonce = randomUUID()
    const tmp = join(service.run, 'tmp')
    const log = join(service.run, 'bridge.log')
    makeDir(tmp)
    const fd = openSync(log, 'a', 0o600)
    const env = { ...process.env, HOST: host, PORT: String(service.port), TMPDIR: tmp, [nonceKey]: nonce }
    // Put the loader in NODE_OPTIONS so argv[1] is the actual bridge entry,
    // as required by the existing credential trust check.
    if (service.loader) env.NODE_OPTIONS = `${env.NODE_OPTIONS ?? ''} --import=./${service.loader}`.trim()
    let child
    try {
      child = spawn(process.execPath, [service.entry], { cwd: service.cwd, env, stdio: ['ignore', fd, fd], detached: true })
    } finally { closeSync(fd) }
    let record
    let launched = false
    try {
      await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject) })
      launched = true
      const meta = processStartMeta(child.pid)
      if (!meta) throw new Error('桥进程启动后立即退出')
      let realExecPath
      try { realExecPath = realpathSync(process.execPath) } catch { /* ignore */ }
      record = {
        pid: child.pid,
        port: service.port,
        service: service.name,
        nonce,
        execPath: process.execPath,
        ...(realExecPath ? { realExecPath } : {}),
        ...meta,
      }
      writeRecord(service, record)
      const deadline = Date.now() + service.timeout
      do {
        signal?.throwIfAborted()
        if (!owned(service, record)) throw new Error('桥进程已退出或无法确认归属')
        if (await healthy(service, signal, Math.max(1, Math.min(500, deadline - Date.now()))) && ownsListener(service, record)) {
          signal?.throwIfAborted()
          if (!owned(service, record)) throw new Error('桥进程已退出或无法确认归属')
          child.unref()
          console.log(`${service.name} 桥已启动：${service.base}（PID ${record.pid}）`)
          return { service, record }
        }
        const remaining = deadline - Date.now()
        if (remaining > 0) await pause(Math.min(150, remaining), undefined, { signal })
      } while (Date.now() < deadline)
      throw new Error('等待桥就绪超时')
    } catch (error) {
      if (record) await stopRecord(service, record)
      else if (launched && child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
      throw new Error(`${service.name} 启动失败：${error.message}；日志 ${log}`, { cause: error })
    }
  }, signal, service.timeout)
}

export async function stopStarted(started) {
  const results = await Promise.allSettled(started.map(({ service, record }) =>
    locked(join(service.run, 'operation.lock'), () => stopRecord(service, record), undefined, service.timeout)))
  const errors = results.filter(result => result.status === 'rejected').map(result => result.reason.message)
  if (errors.length) throw new Error(errors.join('；'))
}

export async function ensureBridges(config, { autoSetup = false, signal } = {}) {
  const started = []
  try {
    // Preflight before starting either child, so a missing bridge never leaves a partial stack.
    const health = await Promise.all(config.services.map(service => healthy(service, signal)))
    signal?.throwIfAborted()
    const missing = config.services.filter((service, index) => !health[index] && !installed(service))
    if (missing.length) {
      if (autoSetup) await setupBridges(config, signal)
      else throw new Error(`${missing.map(service => service.name).join('、')} 桥未安装，请先运行 npm run setup:bridges，或 npm start -- --auto-setup`)
    }
    for (const service of config.services) {
      const result = await ensureService(service, signal)
      if (result) started.push(result)
    }
    signal?.throwIfAborted()
    return started
  } catch (error) {
    try { await stopStarted(started) } catch (cleanup) { throw new Error(`${error.message}；清理失败：${cleanup.message}`) }
    throw error
  }
}

export function shutdownSignals() {
  const controller = new AbortController()
  let code
  const handler = signal => {
    code ??= signal === 'SIGINT' ? 130 : 143
    controller.abort(new Error(`收到 ${signal}`))
  }
  process.on('SIGINT', handler)
  process.on('SIGTERM', handler)
  return { signal: controller.signal, get code() { return code }, close() {
    process.off('SIGINT', handler)
    process.off('SIGTERM', handler)
  } }
}

async function main(args) {
  const [command, ...flags] = args
  if (!['setup', 'start', 'stop', 'status', 'ensure'].includes(command) ||
      (flags.length && !(command === 'ensure' && flags.length === 1 && flags[0] === '--auto-setup'))) {
    throw new Error('用法：node scripts/bridges.mjs setup|start|stop|status|ensure [--auto-setup]')
  }
  const config = bridgeConfig()
  const shutdown = shutdownSignals()
  try {
    if (command === 'setup') await setupBridges(config, shutdown.signal)
    else if (command === 'start' || command === 'ensure') await ensureBridges(config, { autoSetup: flags.length > 0, signal: shutdown.signal })
    else if (command === 'stop') {
      for (const service of config.services) {
        if (!isFile(service.pidFile)) continue
        await locked(join(service.run, 'operation.lock'), async () => {
          const record = readRecord(service)
          if (!record) return
          const managed = owned(service, record)
          await stopRecord(service, record)
          console.log(managed ? `${service.name} 托管桥已停止` : `${service.name} PID 记录已失效；未发送信号`)
        }, shutdown.signal, service.timeout)
      }
    } else {
      for (const service of config.services) {
        const ready = await healthy(service, shutdown.signal)
        const managed = owned(service, readRecord(service))
        console.log(`${service.name} ${service.base}：${ready ? (managed ? '托管运行中' : '外部服务运行中') : (managed ? '托管进程未就绪' : installed(service) ? '已安装，未运行' : '未安装')}`)
      }
    }
  } finally {
    if (shutdown.code) process.exitCode = shutdown.code
    shutdown.close()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch(error => {
    console.error(error.message)
    process.exitCode ||= 1
  })
}

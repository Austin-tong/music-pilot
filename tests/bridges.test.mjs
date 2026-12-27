import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, request } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { after, test } from 'node:test'
import { bridgeConfig } from '../scripts/bridges.mjs'
import { assertBridgeTrusted, bridgeOwner, supportsBridgeOwnerCheck } from '../src/platforms/platforms.ts'

const repo = fileURLToPath(new URL('..', import.meta.url))
const root = mkdtempSync(join(tmpdir(), 'musicpilot-bridges-test-'))
const active = new Set()
const configs = []
const fakeBridge = `
  const { createServer } = require('node:http');
  const server = createServer((req, res) => {
    if (req.url === '/api/qq/login/qr' && req.method === 'GET') {
      res.writeHead(405, { 'content-type': 'application/json' });
    } else { res.writeHead(200); }
    res.end(String(process.pid));
  });
  server.listen(Number(process.env.PORT), process.env.HOST);
  process.on('SIGTERM', () => server.close());
` // The two fake bridges use the actual paths and argv, but don't import third-party code.
const fakeConsole = `
  if (process.argv.slice(2).join(' ') !== 'serve --port 8730') process.exit(98)
  console.log('console-env ' + JSON.stringify([process.env.MUSICPILOT_NETEASE_BASE,
    process.env.MUSICPILOT_QQ_BASE, process.env.MUSICPILOT_TRUST_BRIDGE]))
  if (!process.env.TEST_CONSOLE_ONCE) setInterval(() => {}, 60000)
`
const consoleTermMarker = 'test console received SIGTERM'

function put(path, contents) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, contents)
}

async function fixture(name) {
  const dir = join(root, name)
  const ports = await Promise.all([freePort(), freePort()])
  const env = { ...process.env, HOME: join(dir, 'home'), XDG_DATA_HOME: join(dir, 'xdg'),
    MUSICPILOT_BRIDGES_DIR: join(dir, 'bridges'), MUSICPILOT_STATE: join(dir, 'state'),
    MUSICPILOT_NETEASE_PORT: String(ports[0]), MUSICPILOT_QQ_PORT: String(ports[1]),
    MUSICPILOT_BRIDGE_TIMEOUT_MS: '3500', npm_config_offline: 'true', NODE_OPTIONS: '',
    MUSICPILOT_NETEASE_BASE: 'http://external.invalid/netease', MUSICPILOT_QQ_BASE: 'http://external.invalid/qq' }
  delete env.MUSICPILOT_TRUST_BRIDGE
  mkdirSync(dir, { recursive: true })
  cpSync(join(repo, 'scripts'), join(dir, 'scripts'), { recursive: true })
  cpSync(join(repo, 'patches'), join(dir, 'patches'), { recursive: true })
  cpSync(join(repo, 'package.json'), join(dir, 'package.json'))
  const config = bridgeConfig(env)
  configs.push({ dir, env, config })
  put(join(dir, 'dist/cli.js'), fakeConsole)
  return { dir, env, ...config }
}

function fakeInstall(service) {
  const url = service.name === 'qq' ? 'https://github.com/Yyyangshenghao/simple-music.git' :
    'https://github.com/NeteaseCloudMusicApiEnhanced/api-enhanced.git'
  put(join(service.cwd, 'package.json'), JSON.stringify({ repository: { url }, type: 'commonjs' }))
  put(join(service.cwd, service.entry), fakeBridge)
  if (service.loader) put(join(service.cwd, service.loader), '')
}

function launch(command, args, env, cwd) {
  const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
  let output = ''
  active.add(child)
  const done = new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', (code, signal) => { active.delete(child); resolve({ code, signal, output }) })
  })
  for (const pipe of [child.stdout, child.stderr]) pipe.on('data', data => { output += data })
  return { child, done, get output() { return output } }
}
const node = (fx, ...args) => launch(process.execPath, args, fx.env, fx.dir)
const manager = (fx, ...args) => node(fx, 'scripts/bridges.mjs', ...args)

async function freePort() {
  const server = createServer()
  await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject))
  const { port } = server.address()
  await new Promise(resolve => server.close(resolve))
  return port
}

function probe(service) {
  return new Promise(resolve => {
    const req = request(`${service.base}${service.name === 'qq' ? '/api/qq/login/qr' : '/'}`, { agent: false, timeout: 500 }, res => {
      let data = ''
      res.on('data', chunk => { data += chunk })
      res.on('end', () => resolve(Number(data)))
    })
    req.on('timeout', () => req.destroy())
    req.on('error', () => resolve(undefined))
    req.end()
  })
}

async function until(get, description) {
  const deadline = Date.now() + 9000
  do {
    const value = await get()
    if (value) return value
    await pause(40)
  } while (Date.now() < deadline)
  assert.fail(description)
}

async function consoleReady(proc) {
  return until(() => proc.output.match(/console-env (\[[^\n]+\])/)?.[1], `console did not start: ${proc.output}`)
}

function withTrustMode(mode, fn) {
  const prev = process.env.MUSICPILOT_TRUST_BRIDGE
  process.env.MUSICPILOT_TRUST_BRIDGE = mode
  try { return fn() } finally {
    if (prev === undefined) delete process.env.MUSICPILOT_TRUST_BRIDGE
    else process.env.MUSICPILOT_TRUST_BRIDGE = prev
  }
}

after(async () => {
  for (const child of active) child.kill('SIGTERM')
  // Let normal SIGTERM cleanup finish before independent stop attempts.
  await Promise.all([...active].map(child => new Promise(resolve => child.once('close', resolve))))
  for (const fx of configs) await manager(fx, 'stop').done
  rmSync(root, { recursive: true, force: true })
})

test('missing bridges fail closed before console, with explicit setup instructions', { timeout: 12000 }, async () => {
  const fx = await fixture('missing')
  const result = await node(fx, 'scripts/start.mjs').done
  assert.equal(result.code, 1, result.output)
  assert.match(result.output, /npm run setup:bridges/)
  assert.doesNotMatch(result.output, /console-env/)
  assert.equal(existsSync(fx.managed), false)
})

test('npm start -- --no-bridges builds if necessary without managing bridges', { timeout: 12000 }, async () => {
  const fx = await fixture('no-bridges')
  rmSync(join(fx.dir, 'dist/cli.js'))
  const pkg = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8'))
  pkg.scripts.build = 'node fixture-build.cjs'
  put(join(fx.dir, 'package.json'), JSON.stringify(pkg))
  put(join(fx.dir, 'fixture-build.cjs'), `require('node:fs').writeFileSync('dist/cli.js', ${JSON.stringify(fakeConsole)})`)
  const result = await launch('npm', ['start', '--', '--no-bridges'], { ...fx.env, TEST_CONSOLE_ONCE: '1' }, fx.dir).done
  assert.equal(result.code, 0, result.output)
  assert.match(result.output, /fixture-build\.cjs/)
  const [netease, qq] = fx.services
  assert.deepEqual(JSON.parse(result.output.match(/console-env (\[[^\n]+\])/)[1]), [netease.base, qq.base, 'enforce'])
  assert.equal(existsSync(fx.managed), false)
})

test('npm start preserves explicit MUSICPILOT_TRUST_BRIDGE override and assertBridgeTrusted allows loopback bridges', { timeout: 12000 }, async () => {
  const fx = await fixture('trust-override')
  const [netease, qq] = fx.services
  const result = await launch('npm', ['start', '--', '--no-bridges'],
    { ...fx.env, MUSICPILOT_TRUST_BRIDGE: 'off', TEST_CONSOLE_ONCE: '1' }, fx.dir).done
  assert.equal(result.code, 0, result.output)
  assert.deepEqual(JSON.parse(result.output.match(/console-env (\[[^\n]+\])/)[1]), [netease.base, qq.base, 'off'])
  assert.throws(() => withTrustMode('enforce', () => assertBridgeTrusted('netease', 'not-a-url')), /桥地址不合法/)
  if (!supportsBridgeOwnerCheck()) {
    assert.doesNotThrow(() => withTrustMode('enforce', () => assertBridgeTrusted('netease', netease.base)))
    assert.doesNotThrow(() => withTrustMode('warn', () => assertBridgeTrusted('qq', qq.base)))
  }
})

test('SIGTERM to the npm run serve PID reaches the console without bridge management', { timeout: 12000 }, async () => {
  const fx = await fixture('serve')
  put(join(fx.dir, 'dist/cli.js'), `${fakeConsole}
    process.on('SIGTERM', () => { console.log(${JSON.stringify(consoleTermMarker)}); process.exit(0) })
    console.log('console-pid ' + process.pid)
  `)
  const proc = launch('npm', ['run', 'serve'], fx.env, fx.dir)
  const pid = Number(await until(() => proc.output.match(/console-pid (\d+)/)?.[1], 'serve did not start'))
  try {
    process.kill(proc.child.pid, 'SIGTERM')
    await until(() => proc.output.includes(consoleTermMarker), 'console did not receive SIGTERM from npm')
    assert.equal((await proc.done).code, 0)
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
    assert.equal(existsSync(fx.managed), false)
  } finally {
    // Reap the known fixture child even when the regression leaves it running.
    if (!proc.output.includes(consoleTermMarker)) {
      try { process.kill(pid, 'SIGTERM') } catch (error) { if (error.code !== 'ESRCH') throw error }
    }
  }
})

test('reuse external bridge, start installed QQ, and stop only this run’s bridge on SIGTERM', { timeout: 15000 }, async () => {
  const fx = await fixture('mixed')
  const [netease, qq] = fx.services
  fakeInstall(netease)
  fakeInstall(qq)
  const external = launch(process.execPath, [netease.entry], { ...fx.env, PORT: String(netease.port), HOST: '127.0.0.1' }, netease.cwd)
  assert.equal(await until(() => probe(netease), 'external bridge unavailable'), external.child.pid)
  const proc = launch('npm', ['start'], fx.env, fx.dir)
  assert.deepEqual(JSON.parse(await consoleReady(proc)), [netease.base, qq.base, 'enforce'])
  const qqPid = await probe(qq)
  assert.equal(JSON.parse(readFileSync(qq.pidFile, 'utf8')).pid, qqPid)
  if (supportsBridgeOwnerCheck()) {
    assert.ok(bridgeOwner('qq', qq.port)?.startsWith(`${qqPid}-`), 'managed QQ must pass the credential trust check')
  }
  assert.doesNotThrow(() => withTrustMode('enforce', () => assertBridgeTrusted('qq', qq.base)))
  assert.equal(existsSync(netease.pidFile), false)
  const again = await manager(fx, 'ensure').done
  assert.equal(again.code, 0, again.output)
  assert.equal(await probe(qq), qqPid)
  proc.child.kill('SIGTERM')
  assert.equal((await proc.done).code, 143)
  assert.equal(await probe(qq), undefined)
  assert.equal(existsSync(qq.pidFile), false)
  assert.equal(await probe(netease), external.child.pid)
  external.child.kill('SIGTERM')
  await external.done
})

test('standalone start persists; stop rejects a stale PID for an identical external command', { timeout: 15000 }, async () => {
  const fx = await fixture('standalone')
  const [netease, qq] = fx.services
  fakeInstall(netease)
  fakeInstall(qq)
  const started = await manager(fx, 'start').done
  assert.equal(started.code, 0, started.output)
  const pid = await probe(netease)
  assert.ok(pid)
  if (supportsBridgeOwnerCheck()) {
    assert.ok(bridgeOwner('netease', netease.port)?.startsWith(`${pid}-`))
  }
  assert.doesNotThrow(() => withTrustMode('enforce', () => assertBridgeTrusted('netease', netease.base)))
  assert.match((await manager(fx, 'status').done).output, /qq .*托管运行中/)
  const old = JSON.parse(readFileSync(netease.pidFile, 'utf8'))
  assert.equal((await manager(fx, 'stop').done).code, 0)
  assert.equal(await probe(netease), undefined)
  assert.equal(await probe(qq), undefined)
  const external = launch(process.execPath, [netease.entry], { ...fx.env, PORT: String(netease.port), HOST: '127.0.0.1' }, netease.cwd)
  assert.equal(await until(() => probe(netease), 'external bridge unavailable'), external.child.pid)
  // Stale record whose PID was reused by an unrelated external process with a different start timestamp.
  put(netease.pidFile, JSON.stringify({ ...old, pid: external.child.pid, started: 'stale-start-timestamp' }))
  let stopped = await manager(fx, 'stop').done
  assert.equal(stopped.code, 0, stopped.output)
  assert.match(stopped.output, /未发送信号/)
  assert.equal(await probe(netease), external.child.pid)
  if (supportsBridgeOwnerCheck()) {
    const stat = readFileSync(`/proc/${external.child.pid}/stat`, 'utf8')
    // On Linux, even a record matching the live PID, boot, starttime, cwd and command
    // of an unrelated process must not authorize a signal without our nonce.
    put(netease.pidFile, JSON.stringify({ ...old, pid: external.child.pid, started: stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] }))
    stopped = await manager(fx, 'stop').done
    assert.equal(stopped.code, 0, stopped.output)
    assert.match(stopped.output, /未发送信号/)
    assert.equal(await probe(netease), external.child.pid)
  }
  external.child.kill('SIGTERM')
  await external.done
})

test('a PID file copied to another port cannot stop the original managed bridge', { timeout: 15000 }, async () => {
  const fx = await fixture('cross-port')
  const [netease, qq] = fx.services
  fakeInstall(netease)
  fakeInstall(qq)
  const started = await manager(fx, 'start').done
  assert.equal(started.code, 0, started.output)
  const record = JSON.parse(readFileSync(netease.pidFile, 'utf8'))
  assert.equal(record.port, netease.port)
  assert.equal(await probe(netease), record.pid)
  let port
  do { port = await freePort() } while (port === netease.port || port === qq.port)
  const env = { ...fx.env, MUSICPILOT_NETEASE_PORT: String(port), MUSICPILOT_QQ_PORT: String(netease.port) }
  const [other, otherQq] = bridgeConfig(env).services
  assert.equal(other.cwd, netease.cwd)
  const cases = supportsBridgeOwnerCheck() ? [record, { ...record, port }] : [record]
  for (const copied of cases) {
    put(other.pidFile, JSON.stringify(copied))
    const stopped = await manager({ ...fx, env }, 'stop').done
    assert.equal(stopped.code, 0, stopped.output)
    assert.match(stopped.output, /netease PID 记录已失效；未发送信号/)
    assert.equal(await probe(netease), record.pid)
    assert.equal(existsSync(netease.pidFile), true)
  }
  put(otherQq.pidFile, JSON.stringify({ ...record, port: otherQq.port }))
  const crossServiceStop = await manager({ ...fx, env }, 'stop').done
  assert.equal(crossServiceStop.code, 0, crossServiceStop.output)
  assert.match(crossServiceStop.output, /qq PID 记录已失效；未发送信号/)
  assert.equal(await probe(netease), record.pid)
  assert.equal(existsSync(netease.pidFile), true)
  assert.equal((await manager(fx, 'stop').done).code, 0)
  assert.equal(await probe(netease), undefined)
})

test('a readiness timeout rolls back both the failed bridge and the earlier successful launch', { timeout: 15000 }, async () => {
  const fx = await fixture('timeout')
  fx.env.MUSICPILOT_BRIDGE_TIMEOUT_MS = '700'
  const [netease, qq] = fx.services
  fakeInstall(netease)
  fakeInstall(qq)
  put(join(qq.cwd, qq.entry), 'setInterval(() => {}, 60000)')
  const result = await node(fx, 'scripts/start.mjs').done
  assert.equal(result.code, 1, result.output)
  assert.match(result.output, /等待桥就绪超时/)
  assert.doesNotMatch(result.output, /console-env/)
  assert.equal(await probe(netease), undefined)
  assert.equal(existsSync(netease.pidFile), false)
  assert.equal(existsSync(qq.pidFile), false)
})

test('SIGINT while the second bridge is still starting cleans up both children', { timeout: 15000 }, async () => {
  const fx = await fixture('interrupt')
  const [netease, qq] = fx.services
  fakeInstall(netease)
  fakeInstall(qq)
  put(join(qq.cwd, qq.entry), 'setInterval(() => {}, 60000)')
  const proc = node(fx, 'scripts/start.mjs')
  await until(() => existsSync(qq.pidFile), 'QQ should be pending at the point of interruption')
  assert.ok(await probe(netease))
  proc.child.kill('SIGINT')
  const result = await proc.done
  assert.equal(result.code, 130, result.output)
  assert.doesNotMatch(result.output, /console-env/)
  assert.equal(await probe(netease), undefined)
  assert.equal(existsSync(netease.pidFile), false)
  assert.equal(existsSync(qq.pidFile), false)
})

test('stop still terminates a managed bridge recorded under a different TZ', { timeout: 15000 }, async () => {
  const fx = await fixture('cross-tz')
  const [netease, qq] = fx.services
  fakeInstall(netease)
  fakeInstall(qq)
  const started = await manager({ ...fx, env: { ...fx.env, TZ: 'UTC' } }, 'start').done
  assert.equal(started.code, 0, started.output)
  const neteasePid = await probe(netease)
  const qqPid = await probe(qq)
  assert.ok(neteasePid && qqPid)
  const stopped = await manager({ ...fx, env: { ...fx.env, TZ: 'Asia/Shanghai' } }, 'stop').done
  assert.equal(stopped.code, 0, stopped.output)
  assert.match(stopped.output, /netease 托管桥已停止/)
  assert.match(stopped.output, /qq 托管桥已停止/)
  assert.doesNotMatch(stopped.output, /未发送信号/)
  assert.equal(await probe(netease), undefined)
  assert.equal(await probe(qq), undefined)
  assert.equal(existsSync(netease.pidFile), false)
  assert.equal(existsSync(qq.pidFile), false)
})

test('doctor reports non-loopback bridge addresses as non-loopback rather than loopback-allowed', { timeout: 15000 }, async () => {
  const fx = await fixture('doctor-trust')
  const [netease] = fx.services
  const env = {
    ...fx.env,
    MUSICPILOT_TRUST_BRIDGE: 'enforce',
    MUSICPILOT_NETEASE_BASE: netease.base,
    MUSICPILOT_QQ_BASE: 'https://external.invalid',
  }
  assert.doesNotThrow(() => withTrustMode('enforce', () => assertBridgeTrusted('qq', 'https://external.invalid')))
  const proc = launch(process.execPath, [join(repo, 'src/cli.ts'), 'doctor', '--json'], env, fx.dir)
  const result = await proc.done
  assert.equal(result.code, 0, result.output)
  const jsonStart = result.output.indexOf('{')
  assert.ok(jsonStart >= 0, `doctor --json produced no JSON: ${result.output}`)
  const parsed = JSON.parse(result.output.slice(jsonStart))
  const neteaseRow = parsed.platforms.find(item => item.platform === 'netease')
  const qqRow = parsed.platforms.find(item => item.platform === 'qq')
  assert.ok(neteaseRow && qqRow)
  assert.equal(neteaseRow.local, true)
  assert.equal(qqRow.local, false)
  assert.doesNotMatch(qqRow.trust, /本机回环放行/)
  assert.match(qqRow.trust, /非回环/)
  if (!supportsBridgeOwnerCheck()) {
    assert.match(neteaseRow.trust, /本机回环放行.*enforce/)
  }
})

test('stop using a different Node executable path still stops managed bridges', { timeout: 15000 }, async () => {
  const fx = await fixture('different-node')
  const [netease, qq] = fx.services
  fakeInstall(netease)
  fakeInstall(qq)
  const started = await manager(fx, 'start').done
  assert.equal(started.code, 0, started.output)
  assert.ok(await probe(netease))
  assert.ok(await probe(qq))
  const neteaseRecord = JSON.parse(readFileSync(netease.pidFile, 'utf8'))
  assert.equal(neteaseRecord.execPath, process.execPath)
  const altNode = join(fx.dir, 'alt-node')
  cpSync(process.execPath, altNode)
  const stopped = await launch(altNode, ['scripts/bridges.mjs', 'stop'], fx.env, fx.dir).done
  assert.equal(stopped.code, 0, stopped.output)
  assert.match(stopped.output, /netease 托管桥已停止/)
  assert.match(stopped.output, /qq 托管桥已停止/)
  assert.doesNotMatch(stopped.output, /未发送信号/)
  assert.equal(await probe(netease), undefined)
  assert.equal(await probe(qq), undefined)
  assert.equal(existsSync(netease.pidFile), false)
  assert.equal(existsSync(qq.pidFile), false)
  const status = await manager(fx, 'status').done
  assert.equal(status.code, 0, status.output)
  assert.match(status.output, /netease .*已安装，未运行/)
  assert.match(status.output, /qq .*已安装，未运行/)
})

test('stop fails without deleting PID files when ps is unavailable, then succeeds after recovery', { timeout: 15000, skip: supportsBridgeOwnerCheck() }, async () => {
  const fx = await fixture('missing-ps')
  const [netease, qq] = fx.services
  fakeInstall(netease)
  fakeInstall(qq)
  const started = await manager(fx, 'start').done
  assert.equal(started.code, 0, started.output)
  const neteasePid = await probe(netease)
  const qqPid = await probe(qq)
  assert.ok(neteasePid && qqPid)
  const emptyPathDir = join(fx.dir, 'empty-bin')
  mkdirSync(emptyPathDir, { recursive: true })
  const failedStop = await manager({ ...fx, env: { ...fx.env, PATH: emptyPathDir } }, 'stop').done
  assert.notEqual(failedStop.code, 0, failedStop.output)
  assert.match(failedStop.output, /ps/)
  assert.equal(existsSync(netease.pidFile), true)
  assert.equal(existsSync(qq.pidFile), true)
  assert.equal(await probe(netease), neteasePid)
  assert.equal(await probe(qq), qqPid)
  const recoveredStop = await manager(fx, 'stop').done
  assert.equal(recoveredStop.code, 0, recoveredStop.output)
  assert.match(recoveredStop.output, /netease 托管桥已停止/)
  assert.match(recoveredStop.output, /qq 托管桥已停止/)
  assert.equal(await probe(netease), undefined)
  assert.equal(await probe(qq), undefined)
  assert.equal(existsSync(netease.pidFile), false)
  assert.equal(existsSync(qq.pidFile), false)
})

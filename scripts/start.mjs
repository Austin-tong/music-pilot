import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { bridgeConfig, ensureBridges, repo, runChild, shutdownSignals, stopStarted } from './bridges.mjs'

function serve(cli, env, signal) {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, 'serve', '--port', '8730'], { cwd: repo, env, stdio: 'inherit' })
    const abort = () => child.kill('SIGTERM')
    signal.addEventListener('abort', abort, { once: true })
    child.once('error', reject)
    child.once('close', (code, killedBy) => {
      signal.removeEventListener('abort', abort)
      resolve(code ?? (killedBy === 'SIGINT' ? 130 : killedBy === 'SIGTERM' ? 143 : 1))
    })
  })
}

async function main(flags) {
  const noBridges = flags.includes('--no-bridges')
  const autoSetup = flags.includes('--auto-setup')
  if (flags.length > 1 || (flags.length && !noBridges && !autoSetup)) {
    throw new Error('用法：npm start -- [--no-bridges | --auto-setup]')
  }
  const shutdown = shutdownSignals()
  const { signal } = shutdown
  const cli = join(repo, 'dist/cli.js')
  let started = []
  try {
    if (!existsSync(cli)) await runChild('npm', ['run', 'build'], { cwd: repo, signal })
    if (!existsSync(cli)) throw new Error(`编译未生成 ${cli}`)
    const config = bridgeConfig()
    if (!noBridges) started = await ensureBridges(config, { autoSetup, signal })
    const env = { ...process.env, MUSICPILOT_NETEASE_BASE: config.services[0].base,
      MUSICPILOT_QQ_BASE: config.services[1].base,
      MUSICPILOT_TRUST_BRIDGE: process.env.MUSICPILOT_TRUST_BRIDGE || 'enforce' }
    process.exitCode = await serve(cli, env, signal)
  } catch (error) {
    if (!signal.aborted) throw error
  } finally {
    try { await stopStarted(started) } finally {
      if (shutdown.code) process.exitCode = shutdown.code
      shutdown.close()
    }
  }
}

main(process.argv.slice(2)).catch(error => {
  console.error(error.message)
  process.exitCode ||= 1
})

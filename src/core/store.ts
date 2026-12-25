// 本地状态目录：会话、汽水选单确认、账本、同步锁。全部原子写入，权限 0600。
import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Failure, sha256 } from './core.ts'

// Both src/core and dist/core are two levels below the repository root.
export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
export const STATE = process.env.MUSICPILOT_STATE ?? join(ROOT, 'state')

export function statePath(...parts: string[]): string {
  return join(STATE, ...parts)
}

function ensureDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
}

/** 原子写：临时文件 → fsync → rename，避免崩溃留下半截状态。 */
export function saveJson(file: string, value: unknown, mode = 0o600): void {
  const dir = dirname(file)
  ensureDir(dir)
  const temp = `${file}.tmp`
  const handle = openSync(temp, 'w', mode)
  try {
    try {
      writeFileSync(handle, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
      fsyncSync(handle)
    } finally {
      closeSync(handle)
    }
    // 临时文件若已存在（上次崩溃残留，或被别处以更宽的权限预建），openSync 的 mode 不会生效，
    // rename 会原样继承旧权限；显式 chmod 保证最终文件严格是 mode（状态文件一律 0600）。
    chmodSync(temp, mode)
    renameSync(temp, file)
  } catch (error) {
    // 不留下可能含凭据的临时文件，清理失败也应保留原错误。
    try { unlinkSync(temp) } catch { /* best effort */ }
    throw error
  }
}

export function loadJson<T>(file: string): T | null {
  if (!existsSync(file)) return null
  try {
    const text = readFileSync(file, 'utf8')
    if (!text.trim()) return null
    return JSON.parse(text) as T
  } catch {
    throw new Failure(`本地状态文件损坏，已拒绝继续：${file}`)
  }
}

export function stateExists(file: string): boolean {
  return existsSync(file)
}

/** 账本作用域：源/目标平台、账号与选单一变，作用域就变（不变量 I5 的落地方式）。 */
export function scopeOf(parts: readonly string[]): string {
  return sha256(JSON.stringify(parts)).slice(0, 32)
}

export function ledgerFile(scope: string): string {
  return statePath('ledgers', `${scope}.json`)
}

export function sessionFile(platform: string): string {
  return statePath('sessions', `${platform}.json`)
}

export function selectionFile(): string {
  return statePath('selections', 'soda.json')
}

export function fileMode(file: string): number | null {
  try {
    return statSync(file).mode & 0o777
  } catch {
    return null
  }
}

// ───────────────────────── 同一作用域的同步互斥（I1） ─────────────────────────
/** 锁文件最长存活时间：超过即视为陈旧锁（持有者已崩溃）。 */
const LOCK_STALE_MS = 10 * 60 * 1000

export type LockHandle = { release: () => void }

function lockDir(): string {
  const dir = statePath('locks')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  return dir
}

function pidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM 说明进程存在但不属于当前用户。
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/**
 * 跨进程互斥：用 O_EXCL 原子创建锁文件，拿不到就退避重试。
 * 陈旧锁只在两种情况下清理：① 锁文件里的 pid 对应进程已确认死亡；② 锁文件内容损坏、拿不到有效 pid，
 *    且文件修改时间已超过 LOCK_STALE_MS。
 * 持锁进程仍然存活（pidAlive === true）时，绝不因为「看起来太老」就删锁——否则时钟偏移或一次超过
 * 10 分钟的长同步会让第二个活进程闯进来并发重复写（I1）。
 */
export async function acquireLock(scope: string, options: { timeoutMs?: number } = {}): Promise<LockHandle> {
  const timeoutMs = options.timeoutMs ?? 120_000
  const file = join(lockDir(), `${scope}.lock`)
  const deadline = Date.now() + timeoutMs
  let delay = 5
  for (;;) {
    try {
      const handle = openSync(file, 'wx', 0o600)
      try {
        writeSync(handle, JSON.stringify({ pid: process.pid, acquiredAt: Date.now() }))
        fsyncSync(handle)
      } finally {
        closeSync(handle)
      }
      return {
        release: () => {
          try {
            unlinkSync(file)
          } catch {
            // 已被清理，忽略。
          }
        },
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      let stale = false
      let seen = ''
      try {
        seen = readFileSync(file, 'utf8')
        const info = JSON.parse(seen) as { pid?: number; acquiredAt?: number }
        const pid = Number(info.pid)
        if (Number.isSafeInteger(pid) && pid > 0) {
          // 有有效 pid：只看进程死活。进程还活着，锁就有效，acquiredAt 再老也不删。
          stale = !pidAlive(pid)
        } else {
          // 拿不到有效 pid（内容损坏）：只能按文件修改时间兜底清理。
          stale = Date.now() - statSync(file).mtimeMs > LOCK_STALE_MS
        }
      } catch {
        try {
          if (Date.now() - statSync(file).mtimeMs > LOCK_STALE_MS) stale = true
        } catch {
          // 锁文件已被别人释放，直接重试。
          continue
        }
      }
      if (stale) {
        // 只删自己看到的那一份：内容变了说明别人已经换过锁，重新竞争。
        try {
          if (readFileSync(file, 'utf8') === seen || seen === '') unlinkSync(file)
        } catch {
          // 竞争下已被别人删掉。
        }
        continue
      }
      if (Date.now() >= deadline) {
        throw new Failure(`同一作用域的同步正在进行中（锁 ${file}），本次拒绝继续以避免并发重复写`)
      }
      await new Promise<void>((resolve) => setTimeout(resolve, delay))
      delay = Math.min(delay * 2, 200)
    }
  }
}

const inProcessQueues = new Map<string, Promise<unknown>>()

async function withFileLock<T>(scope: string, job: () => Promise<T>, options: { timeoutMs?: number } = {}): Promise<T> {
  const lock = await acquireLock(scope, options)
  try {
    return await job()
  } finally {
    lock.release()
  }
}

/**
 * 同一作用域（scope）串行化：进程内队列 + 跨进程文件锁。
 * 保证任意时刻至多一个 sync 在执行；拿锁之后调用方必须重新 openLedger，禁止两个请求同时读旧账本并发写。
 */
export function withScopeLock<T>(scope: string, job: () => Promise<T>, options: { timeoutMs?: number } = {}): Promise<T> {
  const previous = inProcessQueues.get(scope) ?? Promise.resolve()
  const next = previous.then(
    () => withFileLock(scope, job, options),
    () => withFileLock(scope, job, options),
  )
  inProcessQueues.set(
    scope,
    next.then(
      () => undefined,
      () => undefined,
    ),
  )
  return next
}

/**
 * 与 withScopeLock 同一套「进程内队列 + 跨进程文件锁」，但把锁以句柄形式交给调用方，
 * 便于把一段既有循环整体包进临界区而不必重排成回调。调用方必须在 finally 里 release()。
 */
export async function acquireScopeLock(scope: string, options: { timeoutMs?: number } = {}): Promise<() => void> {
  const previous = inProcessQueues.get(scope) ?? Promise.resolve()
  let releaseQueue: () => void = () => undefined
  const gate = new Promise<void>((resolve) => {
    releaseQueue = resolve
  })
  inProcessQueues.set(scope, gate)
  await previous.catch(() => undefined)
  let lock: { release: () => void }
  try {
    lock = await acquireLock(scope, options)
  } catch (error) {
    // 拿不到文件锁（超时等）：必须放行队列，否则同一进程里排队的下一个请求会永远等下去。
    releaseQueue()
    throw error
  }
  let released = false
  return () => {
    if (released) return
    released = true
    try {
      lock.release()
    } finally {
      releaseQueue()
    }
  }
}

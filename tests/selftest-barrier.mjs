// 自测专用屏障：让某个 CLI 子进程在指定时刻停住，等父进程放行，用来复现跨来源并发窗口。
// 只在自测的并发回归场景里通过 NODE_OPTIONS=--import=./tests/selftest-barrier.mjs 注入，生产路径不加载。
//
// 停住点（MUSICPILOT_BARRIER_FN）：
//   rename（默认）：正在把账本文件 rename 到位（目标路径含 /ledgers），且目标级锁文件已经存在
//     —— 本进程已进入写阶段临界区：跨源账本已扫过，自己的 pending 还没发布。
//     需要 MUSICPILOT_BARRIER_LOCK（目标级锁作用域）。
//   exists：第一次对 /ledgers 下的路径调用 existsSync
//     —— 本进程刚读完目标快照、正要打开自己的账本（计划阶段，尚未取 plan.now、尚未加任何锁）。
//     不需要锁作用域。
// 放行：父进程创建 go 文件（默认 $MUSICPILOT_STATE/barrier-go，可用 MUSICPILOT_BARRIER_GO 覆盖；
//   停住标记同理，默认 barrier-paused，可用 MUSICPILOT_BARRIER_PAUSED 覆盖）；
//   最长等 MUSICPILOT_BARRIER_TIMEOUT_MS（默认 20000ms），超时自行放行，避免场景卡死。
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'

const state = process.env.MUSICPILOT_STATE
const kind = process.env.MUSICPILOT_BARRIER_FN ?? 'rename'
const lockScope = process.env.MUSICPILOT_BARRIER_LOCK
const timeoutMs = Number(process.env.MUSICPILOT_BARRIER_TIMEOUT_MS ?? '20000')

if (state) {
  const pausedFile = process.env.MUSICPILOT_BARRIER_PAUSED ?? `${state}/barrier-paused`
  const goFile = process.env.MUSICPILOT_BARRIER_GO ?? `${state}/barrier-go`
  const originalExists = fs.existsSync
  let armed = true
  /** 写停住标记并自旋等放行；exists 必须是未打补丁的版本，避免递归触发本屏障。 */
  const pause = (exists) => {
    armed = false
    fs.writeFileSync(pausedFile, String(process.pid))
    const deadline = Date.now() + timeoutMs
    while (!exists(goFile) && Date.now() < deadline) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)
    }
  }

  if (kind === 'exists') {
    fs.existsSync = (target) => {
      if (armed && String(target).includes('/ledgers')) pause(originalExists)
      return originalExists(target)
    }
    // store.ts 用的是具名导入 existsSync：必须把 CJS 导出同步回 ESM 具名绑定，补丁才生效。
    syncBuiltinESMExports()
  } else if (lockScope) {
    const lockFile = `${state}/locks/${lockScope}.lock`
    const originalRename = fs.renameSync
    fs.renameSync = (from, to) => {
      if (armed && String(to).includes('/ledgers') && originalExists(lockFile)) pause(originalExists)
      return originalRename(from, to)
    }
    // store.ts 用的是具名导入 renameSync：必须把 CJS 导出同步回 ESM 具名绑定，补丁才生效。
    syncBuiltinESMExports()
  }
}

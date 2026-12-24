// 自测专用屏障：让某个 CLI 子进程在「账本落盘」那一刻停住，等父进程放行，用来复现跨来源并发窗口。
// 只在自测的并发回归场景里通过 NODE_OPTIONS=--import=./selftest-barrier.mjs 注入，生产路径不加载。
//
// 停住条件：正在把账本文件 rename 到位（目标路径含 /ledgers），且目标级锁文件已经存在
//   —— 说明本进程已经进入写阶段临界区：跨源账本已扫过，自己的 pending 还没发布。
// 放行：父进程创建 $MUSICPILOT_STATE/barrier-go；最长等 MUSICPILOT_BARRIER_TIMEOUT_MS（默认 20000ms），
//   超时自行放行，避免场景卡死。
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'

const state = process.env.MUSICPILOT_STATE
const lockScope = process.env.MUSICPILOT_BARRIER_LOCK
const timeoutMs = Number(process.env.MUSICPILOT_BARRIER_TIMEOUT_MS ?? '20000')

if (state && lockScope) {
  const lockFile = `${state}/locks/${lockScope}.lock`
  const pausedFile = `${state}/barrier-paused`
  const goFile = `${state}/barrier-go`
  const original = fs.renameSync
  let armed = true
  fs.renameSync = (from, to) => {
    if (armed && String(to).includes('/ledgers') && fs.existsSync(lockFile)) {
      armed = false
      fs.writeFileSync(pausedFile, String(process.pid))
      const deadline = Date.now() + timeoutMs
      while (!fs.existsSync(goFile) && Date.now() < deadline) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)
      }
    }
    return original(from, to)
  }
  // store.ts 用的是具名导入 renameSync：必须把 CJS 导出同步回 ESM 具名绑定，补丁才生效。
  syncBuiltinESMExports()
}

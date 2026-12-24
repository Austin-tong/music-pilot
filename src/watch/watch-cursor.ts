// watch 模式的「每个有向对（src → dst）各自独立的已处理游标」。
// 为什么需要它：统一本地喜欢库（library.ts）只能记录「目标平台上确实有据可查的曲目」。
// 目标无此曲（unmatched）、信息不足（uncertain）这类条目在库里没有目标平台记录，
// 若只靠「库里有没有目标记录」判断是否需要同步，这些曲目会让方向每一轮都被重新触发
// （重复搜索、重复模型调用）。游标把「这一轮已经完整处理过哪些源曲目」按方向持久化下来。
//
// 硬规则：
//   1) 游标按「源平台+源账号 → 目标平台+目标账号」分键：换号即换游标，绝不跨账号继承。
//   2) 只有该方向本轮健康且完整跑完（未中止、未抛错）才推进；中止/失败/鉴权失效一律不推进，
//      下一轮必须补齐此前没同步到该目标的曲目。
//   3) --dry-run 绝不推进、绝不落盘（预览不得污染后续正式执行）。
import { Failure, type Platform } from '../core/core.ts'
import { loadJson, saveJson, scopeOf, statePath, withScopeLock } from '../core/store.ts'

export type WatchCursors = {
  version: 1
  updatedAt: number
  /** 键：cursorKey(...)；值：该方向已完整处理过的源曲目 ID。 */
  cursors: Record<string, string[]>
}

const VERSION = 1 as const

export function cursorFile(): string {
  return statePath('watch-cursors.json')
}

export function cursorKey(from: Platform, fromAccountId: string, to: Platform, toAccountId: string): string {
  return `${from}:${fromAccountId}->${to}:${toAccountId}`
}

function emptyCursors(): WatchCursors {
  return { version: VERSION, updatedAt: 0, cursors: {} }
}

function parseCursors(raw: unknown): WatchCursors {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Failure('watch 游标文件损坏（不是对象）')
  }
  const record = raw as Record<string, unknown>
  if (record.version !== VERSION) throw new Failure(`watch 游标文件版本不受支持：${String(record.version)}`)
  const cursors: Record<string, string[]> = {}
  const source = record.cursors
  if (source !== undefined && source !== null) {
    if (typeof source !== 'object' || Array.isArray(source)) throw new Failure('watch 游标文件损坏（cursors 不是对象）')
    for (const [key, value] of Object.entries(source as Record<string, unknown>)) {
      if (!Array.isArray(value)) throw new Failure(`watch 游标文件损坏（${key} 不是数组）`)
      cursors[key] = value.filter((item): item is string => typeof item === 'string' && item.length > 0)
    }
  }
  return {
    version: VERSION,
    updatedAt: typeof record.updatedAt === 'number' && Number.isFinite(record.updatedAt) ? record.updatedAt : 0,
    cursors,
  }
}

/**
 * 读取游标；文件不存在返回空游标；内容损坏时抛出 Failure（绝不猜、绝不覆盖）。
 * 调用方若选择「损坏即按空游标重跑」，必须自行捕获——写入侧仍由账本与喜欢库幂等保护。
 */
export function openCursors(): WatchCursors {
  const raw = loadJson<unknown>(cursorFile())
  if (raw === null) return emptyCursors()
  return parseCursors(raw)
}

/** 游标文件的锁作用域：所有方向的游标共用一个文件，因此共用一把锁。 */
const CURSOR_SCOPE = scopeOf(['watch-cursors'])

/**
 * 在文件锁内对游标做一次「读—改—写」：锁内重读磁盘最新内容，与本进程内存里的游标按方向取并集后
 * 再原子落盘（0600）。并发的两个 watch（不同方向）必须都走这里——整本覆写会让后写者丢掉先写者
 * 刚推进的方向游标，下一轮就把那批曲目重新搜索一遍。
 * 锁内重读遇到损坏文件一律抛 Failure（绝不猜、绝不覆盖）。
 */
export async function saveCursors(cursors: WatchCursors, now = Date.now()): Promise<void> {
  await withScopeLock(CURSOR_SCOPE, async () => {
    const current = openCursors()
    const merged: Record<string, string[]> = { ...current.cursors }
    for (const [key, ids] of Object.entries(cursors.cursors)) {
      merged[key] = [...new Set([...(merged[key] ?? []), ...ids.filter((id) => id.length > 0)])]
    }
    saveJson(cursorFile(), { version: VERSION, updatedAt: now, cursors: merged }, 0o600)
  })
}

/** 某方向已处理过的源曲目 ID 集合（只读视图）。 */
export function cursorSet(cursors: WatchCursors, key: string): Set<string> {
  return new Set(cursors.cursors[key] ?? [])
}

/** 推进某方向游标：并入本轮完整处理过的源曲目 ID。 */
export function advanceCursor(cursors: WatchCursors, key: string, sourceIds: readonly string[]): void {
  const merged = new Set([...(cursors.cursors[key] ?? []), ...sourceIds.filter((id) => id.length > 0)])
  cursors.cursors[key] = [...merged]
}

// watch 模式的「每个有向对（src → dst）各自独立的已处理游标」。
// 为什么需要它：统一本地喜欢库（library.ts）只能记录「目标平台上确实有据可查的曲目」。
// 默认模式记录基线及后来已完成决策的 ID；显式回填另用旧游标，
// 既不让旧版/回填游标冒充基线，也不让基线挡住显式回填。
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
  /** 旧版兼容：显式回填中已处理的源曲目 ID。 */
  cursors: Record<string, string[]>
  /** 默认模式：键存在即已建基线（即使基线为空），值为基线及已处理的新曲 ID。 */
  baselines?: Record<string, string[]>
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
  return {
    version: VERSION,
    updatedAt: typeof record.updatedAt === 'number' && Number.isFinite(record.updatedAt) ? record.updatedAt : 0,
    cursors: parseIds(record.cursors, 'cursors'),
    ...(record.baselines !== undefined ? { baselines: parseIds(record.baselines, 'baselines') } : {}),
  }
}

function parseIds(raw: unknown, field: string): Record<string, string[]> {
  if (raw === undefined) return {}
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Failure(`watch 游标文件损坏（${field} 不是对象）`)
  }
  const entries: Array<[string, string[]]> = []
  for (const [key, value] of Object.entries(raw)) {
    if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || item.length === 0)) {
      throw new Failure(`watch 游标文件损坏（${field}.${key} 不是有效曲目 ID 数组）`)
    }
    entries.push([key, value.filter((item): item is string => typeof item === 'string')])
  }
  return Object.fromEntries(entries)
}

/**
 * 读取游标；文件不存在返回空游标；内容损坏时抛出 Failure（绝不猜、绝不覆盖）。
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
    const backfill: Record<string, string[]> = { ...current.cursors }
    const baselines: Record<string, string[]> = { ...current.baselines }
    for (const [key, ids] of Object.entries(cursors.cursors)) mergeIds(backfill, key, ids)
    for (const [key, ids] of Object.entries(cursors.baselines ?? {})) {
      if (Object.hasOwn(baselines, key)) mergeIds(baselines, key, ids)
    }
    saveJson(cursorFile(), { version: VERSION, updatedAt: now, cursors: backfill, baselines }, 0o600)
  })
}

/** 并发首轮只采纳第一份基线；合并后一份快照会吞掉两次快照之间的新增。 */
export async function initializeBaseline(key: string, sourceIds: readonly string[], now: number): Promise<boolean> {
  return withScopeLock(CURSOR_SCOPE, async () => {
    const current = openCursors()
    const baselines = current.baselines ?? {}
    if (Object.hasOwn(baselines, key)) return false
    mergeIds(baselines, key, sourceIds)
    saveJson(cursorFile(), { ...current, updatedAt: now, baselines }, 0o600)
    return true
  })
}

export function hasBaseline(cursors: WatchCursors, key: string): boolean {
  return Object.hasOwn(cursors.baselines ?? {}, key)
}

/** 某方向已处理过的源曲目 ID 集合（只读视图）。 */
export function cursorSet(cursors: WatchCursors, key: string, backfill: boolean): Set<string> {
  return new Set((backfill ? cursors.cursors : cursors.baselines)?.[key] ?? [])
}

function mergeIds(target: Record<string, string[]>, key: string, sourceIds: readonly string[]): void {
  target[key] = [...new Set([...(target[key] ?? []), ...sourceIds.filter((id) => id.length > 0)])]
}

/** 收集本轮游标增量，稍后合并落盘；基线只能由 initializeBaseline 创建。 */
export function advanceCursor(cursors: WatchCursors, key: string, sourceIds: readonly string[], backfill: boolean): void {
  mergeIds(backfill ? cursors.cursors : (cursors.baselines ??= {}), key, sourceIds)
}

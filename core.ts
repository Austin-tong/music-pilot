// 基础类型与零信任小工具。本文件不含任何网络或文件写入逻辑。
import { createHash } from 'node:crypto'

/** 所有「拒绝继续」的失败都用它，调用方一律按失败处理，绝不当成空结果。 */
export class Failure extends Error {}

/** 断言：条件不成立就抛 Failure（不会把残缺响应当成空列表）。 */
export function check(ok: unknown, message = '响应不完整或格式不符'): asserts ok {
  if (!ok) throw new Failure(message)
}

export const PLATFORMS = ['soda', 'netease', 'qq'] as const
export type Platform = (typeof PLATFORMS)[number]

export function isPlatform(x: unknown): x is Platform {
  return typeof x === 'string' && (PLATFORMS as readonly string[]).includes(x)
}

export function platformLabel(p: Platform): string {
  return p === 'soda' ? '汽水音乐' : p === 'netease' ? '网易云音乐' : 'QQ 音乐'
}

/** 六个方向的固定顺序，CLI、网页与自测共用同一份。 */
export const DIRECTIONS: ReadonlyArray<readonly [Platform, Platform]> = [
  ['soda', 'netease'], ['netease', 'soda'],
  ['soda', 'qq'], ['qq', 'soda'],
  ['netease', 'qq'], ['qq', 'netease'],
]

export type Track = {
  id: string
  title: string
  artist: string
  ms: number
  album: string
}

/** 归一化：NFKC + 小写 + 只留字母数字（中日韩文字保留），用于跨平台比对。 */
export function norm(value: unknown): string {
  if (typeof value !== 'string') return ''
  return value
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '')
    .trim()
}

/** 艺人字段可能是数组或字符串，统一成「按顺序去重的归一化数组」。 */
export function artistKeys(value: unknown): string[] {
  const raw: string[] = []
  const push = (item: unknown): void => {
    if (typeof item !== 'string') return
    // 同一首歌的艺人常以 / 、 , ; & 与 feat./ft. 连接，这里统一拆开再比对。
    for (const piece of item.split(/[/、,;&]|\bfeat\.?\b|\bft\.?\b|\bfeaturing\b/i)) raw.push(piece)
  }
  if (Array.isArray(value)) for (const item of value) push(item)
  else push(value)
  const out: string[] = []
  for (const item of raw) {
    const key = norm(item)
    if (key && !out.includes(key)) out.push(key)
  }
  return out
}

export function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

export function positiveInt(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) return null
  return value
}

/** 数字型 ID（网易云、汽水）。 */
export function numericId(value: unknown, what = 'ID'): string {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return String(value)
  if (typeof value === 'string' && /^[1-9][0-9]{0,24}$/.test(value)) return value
  throw new Failure(`${what} 不是有效的数字 ID`)
}

/** QQ 歌曲 mid。 */
export function qqMid(value: unknown): string {
  if (typeof value === 'string' && /^[A-Za-z0-9]{1,64}$/.test(value)) return value
  throw new Failure('QQ 歌曲 ID 不是有效的 mid')
}

export function sha256(...parts: string[]): string {
  const hash = createHash('sha256')
  for (const part of parts) hash.update(part).update('\u0000')
  return hash.digest('hex')
}

/** 跨平台「同一首录音」判据：标题与艺人集合都相等，且时长差不超过 3 秒。 */
export function sameRecording(a: Track, b: Track): boolean {
  if (!norm(a.title) || norm(a.title) !== norm(b.title)) return false
  const x = artistKeys(a.artist)
  const y = artistKeys(b.artist)
  if (x.length === 0 || x.length !== y.length) return false
  for (const key of x) if (!y.includes(key)) return false
  if (a.ms > 0 && b.ms > 0 && Math.abs(a.ms - b.ms) > 3000) return false
  return true
}

/** 只读指纹：用于报告与自测断言，不参与任何写入决策。 */
export function trackKey(t: Track): string {
  return `${norm(t.title)}|${artistKeys(t.artist).join('+')}|${Math.round(t.ms / 1000)}`
}

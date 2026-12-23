// 极简 QR 编码器（字节模式，纠错等级 M，版本 1~10）。
// 只为把汽水扫码地址渲染成本地网页里的 SVG，不依赖任何第三方包。
// 已用第三方解码器（jsQR，未随包分发）在版本 1/3/6/9/10、mask 0~7 上逐一回读校验通过；
// 自测里只做结构性断言（尺寸、定位图形、格式位回读），不依赖任何外部解码库。

export type Qr = { size: number; modules: boolean[][]; version: number; mask: number }

type Ecc = { data: number; ec: number; g1: number; d1: number; g2: number; d2: number }

// 纠错等级 M 的分块表（版本 1~10）：数据码字、每块纠错码字、块数与每块数据码字。
const EC_M: Ecc[] = [
  { data: 16, ec: 10, g1: 1, d1: 16, g2: 0, d2: 0 },
  { data: 28, ec: 16, g1: 1, d1: 28, g2: 0, d2: 0 },
  { data: 44, ec: 26, g1: 1, d1: 44, g2: 0, d2: 0 },
  { data: 64, ec: 18, g1: 2, d1: 32, g2: 0, d2: 0 },
  { data: 86, ec: 24, g1: 2, d1: 43, g2: 0, d2: 0 },
  { data: 108, ec: 16, g1: 4, d1: 27, g2: 0, d2: 0 },
  { data: 124, ec: 18, g1: 4, d1: 31, g2: 0, d2: 0 },
  { data: 154, ec: 22, g1: 2, d1: 38, g2: 2, d2: 39 },
  { data: 182, ec: 22, g1: 3, d1: 36, g2: 2, d2: 37 },
  { data: 216, ec: 26, g1: 4, d1: 43, g2: 1, d2: 44 },
]

const ALIGN: number[][] = [
  [], [6, 18], [6, 22], [6, 26], [6, 30],
  [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50],
]

const REMAINDER = [0, 7, 7, 7, 7, 7, 0, 0, 0, 0]

const EXP = new Uint8Array(512)
const LOG = new Uint8Array(256)
{
  let x = 1
  for (let i = 0; i < 255; i++) {
    EXP[i] = x
    LOG[x] = i
    x <<= 1
    if (x & 0x100) x ^= 0x11d
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255]!
}

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0
  return EXP[LOG[a]! + LOG[b]!]!
}

function rsGenerator(degree: number): number[] {
  let poly = [1]
  for (let i = 0; i < degree; i++) {
    const next = new Array<number>(poly.length + 1).fill(0)
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j]!
      next[j + 1] ^= gfMul(poly[j]!, EXP[i]!)
    }
    poly = next
  }
  return poly
}

function rsRemainder(data: number[], ecLen: number): number[] {
  const gen = rsGenerator(ecLen)
  const rem = new Array<number>(ecLen).fill(0)
  for (const byte of data) {
    const factor = byte ^ rem[0]!
    rem.shift()
    rem.push(0)
    for (let i = 0; i < ecLen; i++) rem[i] ^= gfMul(gen[i + 1]!, factor)
  }
  return rem
}

function getBit(value: number, index: number): boolean {
  return ((value >>> index) & 1) !== 0
}

function appendBits(bits: number[], value: number, length: number): void {
  for (let i = length - 1; i >= 0; i--) bits.push(getBit(value, i) ? 1 : 0)
}

function buildCodewords(bytes: Uint8Array, ecc: Ecc, version: number): number[] {
  const countBits = version <= 9 ? 8 : 16
  const bits: number[] = []
  appendBits(bits, 0b0100, 4)
  appendBits(bits, bytes.length, countBits)
  for (const byte of bytes) appendBits(bits, byte, 8)
  const capacity = ecc.data * 8
  if (bits.length > capacity) throw new Error('QR 数据超出容量')
  for (let i = 0; i < 4 && bits.length < capacity; i++) bits.push(0)
  while (bits.length % 8 !== 0) bits.push(0)
  const data: number[] = []
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0
    for (let j = 0; j < 8; j++) byte = (byte << 1) | bits[i + j]!
    data.push(byte)
  }
  let pad = 0xec
  while (data.length < ecc.data) {
    data.push(pad)
    pad = pad === 0xec ? 0x11 : 0xec
  }
  const blocks: Array<{ data: number[]; ec: number[] }> = []
  let offset = 0
  for (let i = 0; i < ecc.g1; i++) {
    const chunk = data.slice(offset, offset + ecc.d1)
    offset += ecc.d1
    blocks.push({ data: chunk, ec: rsRemainder(chunk, ecc.ec) })
  }
  for (let i = 0; i < ecc.g2; i++) {
    const chunk = data.slice(offset, offset + ecc.d2)
    offset += ecc.d2
    blocks.push({ data: chunk, ec: rsRemainder(chunk, ecc.ec) })
  }
  const out: number[] = []
  const maxData = Math.max(...blocks.map((b) => b.data.length))
  for (let i = 0; i < maxData; i++) for (const block of blocks) if (i < block.data.length) out.push(block.data[i]!)
  for (let i = 0; i < ecc.ec; i++) for (const block of blocks) out.push(block.ec[i]!)
  return out
}

const MASKS: Array<(x: number, y: number) => boolean> = [
  (x, y) => (x + y) % 2 === 0,
  (_x, y) => y % 2 === 0,
  (x) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
]

function penalty(modules: boolean[][]): number {
  const n = modules.length
  let score = 0
  const lineScore = (line: boolean[]): number => {
    let total = 0
    let run = 1
    for (let i = 1; i < line.length; i++) {
      if (line[i] === line[i - 1]) run++
      else {
        if (run >= 5) total += 3 + (run - 5)
        run = 1
      }
    }
    if (run >= 5) total += 3 + (run - 5)
    const patternA = [true, false, true, true, true, false, true, false, false, false, false]
    const patternB = [false, false, false, false, true, false, true, true, true, false, true]
    for (let i = 0; i + 11 <= line.length; i++) {
      let a = true
      let b = true
      for (let j = 0; j < 11; j++) {
        if (line[i + j] !== patternA[j]) a = false
        if (line[i + j] !== patternB[j]) b = false
      }
      if (a) total += 40
      if (b) total += 40
    }
    return total
  }
  for (let y = 0; y < n; y++) score += lineScore(modules[y]!)
  for (let x = 0; x < n; x++) {
    const column: boolean[] = []
    for (let y = 0; y < n; y++) column.push(modules[y]![x]!)
    score += lineScore(column)
  }
  for (let y = 0; y + 1 < n; y++) {
    for (let x = 0; x + 1 < n; x++) {
      const v = modules[y]![x]!
      if (v === modules[y]![x + 1] && v === modules[y + 1]![x] && v === modules[y + 1]![x + 1]) score += 3
    }
  }
  let dark = 0
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (modules[y]![x]) dark++
  const total = n * n
  score += 10 * Math.floor(Math.abs((dark * 100) / total - 50) / 5)
  return score
}

export function encode(text: string, options?: { mask?: number }): Qr {
  const bytes = new TextEncoder().encode(text)
  let version = 0
  for (let v = 1; v <= 10; v++) {
    const ecc = EC_M[v - 1]!
    const countBits = v <= 9 ? 8 : 16
    if (4 + countBits + bytes.length * 8 <= ecc.data * 8) {
      version = v
      break
    }
  }
  if (version === 0) throw new Error('二维码内容过长（超过版本 10 容量）')
  const ecc = EC_M[version - 1]!
  const codewords = buildCodewords(bytes, ecc, version)
  const size = 17 + version * 4
  const modules: boolean[][] = Array.from({ length: size }, () => new Array<boolean>(size).fill(false))
  const isFunction: boolean[][] = Array.from({ length: size }, () => new Array<boolean>(size).fill(false))
  const set = (x: number, y: number, dark: boolean): void => {
    if (x < 0 || y < 0 || x >= size || y >= size) return
    modules[y]![x] = dark
    isFunction[y]![x] = true
  }
  for (let i = 0; i < size; i++) {
    set(6, i, i % 2 === 0)
    set(i, 6, i % 2 === 0)
  }
  const finder = (cx: number, cy: number): void => {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const dist = Math.max(Math.abs(dx), Math.abs(dy))
        set(cx + dx, cy + dy, dist !== 2 && dist !== 4)
      }
    }
  }
  finder(3, 3)
  finder(size - 4, 3)
  finder(3, size - 4)
  const centers = ALIGN[version - 1]!
  for (const cy of centers) {
    for (const cx of centers) {
      const first = centers[0]!
      const last = centers[centers.length - 1]!
      if ((cx === first && cy === first) || (cx === first && cy === last) || (cx === last && cy === first)) continue
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) set(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1)
      }
    }
  }
  const drawFormat = (mask: number): void => {
    // 纠错等级 M 的格式位前缀为 0b00。
    const data = (0b00 << 3) | mask
    let rem = data
    for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537)
    const bits = ((data << 10) | rem) ^ 0x5412
    for (let i = 0; i <= 5; i++) set(8, i, getBit(bits, i))
    set(8, 7, getBit(bits, 6))
    set(8, 8, getBit(bits, 7))
    set(7, 8, getBit(bits, 8))
    for (let i = 9; i < 15; i++) set(14 - i, 8, getBit(bits, i))
    for (let i = 0; i < 8; i++) set(size - 1 - i, 8, getBit(bits, i))
    for (let i = 8; i < 15; i++) set(8, size - 15 + i, getBit(bits, i))
    set(8, size - 8, true)
  }
  drawFormat(0)
  if (version >= 7) {
    let rem = version
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25)
    const bits = (version << 12) | rem
    for (let i = 0; i < 18; i++) {
      const bit = getBit(bits, i)
      const a = size - 11 + (i % 3)
      const b = Math.floor(i / 3)
      set(a, b, bit)
      set(b, a, bit)
    }
  }
  const bits: number[] = []
  for (const codeword of codewords) appendBits(bits, codeword, 8)
  for (let i = 0; i < REMAINDER[version - 1]!; i++) bits.push(0)
  let cursor = 0
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5
    for (let vert = 0; vert < size; vert++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j
        const upward = ((right + 1) & 2) === 0
        const y = upward ? size - 1 - vert : vert
        if (isFunction[y]![x]) continue
        modules[y]![x] = cursor < bits.length ? bits[cursor] === 1 : false
        cursor++
      }
    }
  }
  const apply = (mask: number): boolean[][] => {
    const out = modules.map((row) => row.slice())
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        if (isFunction[y]![x]) continue
        if (MASKS[mask]!(x, y)) out[y]![x] = !out[y]![x]
      }
    }
    return out
  }
  let chosen = options?.mask
  let result: boolean[][]
  if (chosen !== undefined) {
    drawFormat(chosen)
    result = apply(chosen)
  } else {
    let best = -1
    for (let mask = 0; mask < 8; mask++) {
      drawFormat(mask)
      const candidate = apply(mask)
      const score = penalty(candidate)
      if (best < 0 || score < best) {
        best = score
        chosen = mask
        result = candidate
      }
    }
    drawFormat(chosen!)
    result = apply(chosen!)
  }
  return { size, modules: result!, version, mask: chosen! }
}

/** 渲染成 SVG（网页直接内联，扫码 App 可识别）。 */
export function toSvg(qr: Qr, options?: { margin?: number; dark?: string; light?: string }): string {
  const margin = options?.margin ?? 4
  const dark = options?.dark ?? '#000000'
  const light = options?.light ?? '#ffffff'
  const total = qr.size + margin * 2
  const parts: string[] = []
  for (let y = 0; y < qr.size; y++) {
    let run = 0
    for (let x = 0; x <= qr.size; x++) {
      const on = x < qr.size && qr.modules[y]![x]
      if (on) run++
      else if (run > 0) {
        parts.push(`M${x - run + margin} ${y + margin}h${run}v1h-${run}z`)
        run = 0
      }
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" width="${total * 4}" height="${total * 4}" shape-rendering="crispEdges"><rect width="${total}" height="${total}" fill="${light}"/><path d="${parts.join('')}" fill="${dark}"/></svg>`
}

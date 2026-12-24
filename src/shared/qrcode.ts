/** Zero-dependency ISO/IEC 18004 QR Code encoder (Byte mode, ECC Level M, Versions 1-10) + compact SVG path builder. */

export interface QrMatrix {
  readonly version: number
  readonly size: number
  readonly modules: readonly (readonly boolean[])[]
}

interface VersionSpecM {
  readonly version: number
  readonly totalCodewords: number
  readonly ecPerBlock: number
  readonly g1Blocks: number
  readonly g1Data: number
  readonly g2Blocks: number
  readonly g2Data: number
  readonly alignCenters: readonly number[]
}

// ISO/IEC 18004 Table 9 (ECC Level M) for Versions 1..10 (supports up to 213 UTF-8 bytes)
const VERSION_SPECS_M: readonly VersionSpecM[] = [
  { version: 1, totalCodewords: 26, ecPerBlock: 10, g1Blocks: 1, g1Data: 16, g2Blocks: 0, g2Data: 0, alignCenters: [] },
  { version: 2, totalCodewords: 44, ecPerBlock: 16, g1Blocks: 1, g1Data: 28, g2Blocks: 0, g2Data: 0, alignCenters: [6, 18] },
  { version: 3, totalCodewords: 70, ecPerBlock: 26, g1Blocks: 1, g1Data: 44, g2Blocks: 0, g2Data: 0, alignCenters: [6, 22] },
  { version: 4, totalCodewords: 100, ecPerBlock: 18, g1Blocks: 2, g1Data: 32, g2Blocks: 0, g2Data: 0, alignCenters: [6, 26] },
  { version: 5, totalCodewords: 134, ecPerBlock: 24, g1Blocks: 2, g1Data: 43, g2Blocks: 0, g2Data: 0, alignCenters: [6, 30] },
  { version: 6, totalCodewords: 172, ecPerBlock: 16, g1Blocks: 4, g1Data: 27, g2Blocks: 0, g2Data: 0, alignCenters: [6, 34] },
  { version: 7, totalCodewords: 196, ecPerBlock: 18, g1Blocks: 4, g1Data: 31, g2Blocks: 0, g2Data: 0, alignCenters: [6, 22, 38] },
  { version: 8, totalCodewords: 242, ecPerBlock: 22, g1Blocks: 2, g1Data: 38, g2Blocks: 2, g2Data: 39, alignCenters: [6, 24, 42] },
  { version: 9, totalCodewords: 292, ecPerBlock: 22, g1Blocks: 3, g1Data: 36, g2Blocks: 2, g2Data: 37, alignCenters: [6, 26, 46] },
  { version: 10, totalCodewords: 346, ecPerBlock: 26, g1Blocks: 4, g1Data: 43, g2Blocks: 1, g2Data: 44, alignCenters: [6, 28, 50] },
]

// GF(256) with primitive polynomial 0x11d (x^8 + x^4 + x^3 + x^2 + 1)
const GF_EXP = new Uint8Array(512)
const GF_LOG = new Uint8Array(256)
{
  let x = 1
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x
    GF_LOG[x] = i
    x <<= 1
    if (x & 0x100) x ^= 0x11d
  }
  for (let i = 255; i < 512; i += 1) {
    GF_EXP[i] = GF_EXP[i - 255]
  }
}

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0
  return GF_EXP[GF_LOG[a] + GF_LOG[b]]
}

function rsGeneratorPoly(degree: number): Uint8Array {
  let poly = new Uint8Array([1])
  for (let i = 0; i < degree; i += 1) {
    const next = new Uint8Array(poly.length + 1)
    const root = GF_EXP[i]
    for (let j = 0; j < poly.length; j += 1) {
      next[j] ^= poly[j]
      next[j + 1] ^= gfMul(poly[j], root)
    }
    poly = next
  }
  return poly
}

function rsComputeEcc(data: Uint8Array, ecLen: number): Uint8Array {
  const gen = rsGeneratorPoly(ecLen)
  const rem = new Uint8Array(ecLen)
  for (let i = 0; i < data.length; i += 1) {
    const factor = data[i] ^ rem[0]
    for (let j = 0; j < ecLen - 1; j += 1) {
      rem[j] = rem[j + 1]
    }
    rem[ecLen - 1] = 0
    if (factor !== 0) {
      for (let j = 0; j < ecLen; j += 1) {
        rem[j] ^= gfMul(gen[j + 1], factor)
      }
    }
  }
  return rem
}

function utf8Bytes(text: string): Uint8Array {
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(text)
  }
  const out: number[] = []
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code < 0x80) out.push(code)
    else if (code < 0x800) out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f))
    else out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f))
  }
  return new Uint8Array(out)
}

function totalDataCapacity(spec: VersionSpecM): number {
  return spec.g1Blocks * spec.g1Data + spec.g2Blocks * spec.g2Data
}

function pickVersionSpec(byteLength: number): VersionSpecM {
  for (const spec of VERSION_SPECS_M) {
    const countBits = spec.version <= 9 ? 8 : 16
    const capBits = totalDataCapacity(spec) * 8
    const neededBits = 4 + countBits + byteLength * 8
    if (neededBits <= capBits) return spec
  }
  throw new Error(`QR payload too long (${byteLength} bytes, max 213 bytes)`)
}

function buildDataCodewords(bytes: Uint8Array, spec: VersionSpecM): Uint8Array {
  const capBytes = totalDataCapacity(spec)
  const capBits = capBytes * 8
  const bits: number[] = []
  const pushBits = (val: number, len: number): void => {
    for (let i = len - 1; i >= 0; i -= 1) {
      bits.push((val >>> i) & 1)
    }
  }

  // Mode indicator: Byte (0100)
  pushBits(0b0100, 4)
  // Character count indicator: 8 bits for v1..9, 16 bits for v10
  pushBits(bytes.length, spec.version <= 9 ? 8 : 16)
  for (let i = 0; i < bytes.length; i += 1) {
    pushBits(bytes[i], 8)
  }
  // Terminator (up to 4 zero bits)
  const term = Math.min(4, capBits - bits.length)
  for (let i = 0; i < term; i += 1) bits.push(0)
  // Pad to byte boundary
  while (bits.length % 8 !== 0) bits.push(0)

  const out = new Uint8Array(capBytes)
  const filledBytes = bits.length / 8
  for (let i = 0; i < filledBytes; i += 1) {
    let b = 0
    for (let j = 0; j < 8; j += 1) b = (b << 1) | bits[i * 8 + j]
    out[i] = b
  }
  const padBytes = [0xec, 0x11]
  let padIdx = 0
  for (let i = filledBytes; i < capBytes; i += 1) {
    out[i] = padBytes[padIdx]
    padIdx ^= 1
  }
  return out
}

function interleaveBlocks(data: Uint8Array, spec: VersionSpecM): Uint8Array {
  const dataBlocks: Uint8Array[] = []
  const ecBlocks: Uint8Array[] = []
  let offset = 0

  for (let i = 0; i < spec.g1Blocks; i += 1) {
    const slice = data.subarray(offset, offset + spec.g1Data)
    offset += spec.g1Data
    dataBlocks.push(slice)
    ecBlocks.push(rsComputeEcc(slice, spec.ecPerBlock))
  }
  for (let i = 0; i < spec.g2Blocks; i += 1) {
    const slice = data.subarray(offset, offset + spec.g2Data)
    offset += spec.g2Data
    dataBlocks.push(slice)
    ecBlocks.push(rsComputeEcc(slice, spec.ecPerBlock))
  }

  const out = new Uint8Array(spec.totalCodewords)
  let pos = 0
  const maxDataLen = Math.max(spec.g1Data, spec.g2Data)
  for (let col = 0; col < maxDataLen; col += 1) {
    for (let b = 0; b < dataBlocks.length; b += 1) {
      if (col < dataBlocks[b].length) {
        out[pos++] = dataBlocks[b][col]
      }
    }
  }
  for (let col = 0; col < spec.ecPerBlock; col += 1) {
    for (let b = 0; b < ecBlocks.length; b += 1) {
      out[pos++] = ecBlocks[b][col]
    }
  }
  return out
}

function makeGrid(size: number): boolean[][] {
  return Array.from({ length: size }, () => Array<boolean>(size).fill(false))
}

function cloneGrid(grid: readonly (readonly boolean[])[]): boolean[][] {
  return grid.map((row) => row.slice())
}

function placeFinder(modules: boolean[][], isFunc: boolean[][], r0: number, c0: number): void {
  const size = modules.length
  for (let dr = -1; dr <= 7; dr += 1) {
    for (let dc = -1; dc <= 7; dc += 1) {
      const r = r0 + dr
      const c = c0 + dc
      if (r < 0 || r >= size || c < 0 || c >= size) continue
      const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6
      const isBorder = dr === 0 || dr === 6 || dc === 0 || dc === 6
      const isCenter = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4
      modules[r][c] = inOuter && (isBorder || isCenter)
      isFunc[r][c] = true
    }
  }
}

function placeAlignment(modules: boolean[][], isFunc: boolean[][], cr: number, cc: number): void {
  for (let dr = -2; dr <= 2; dr += 1) {
    for (let dc = -2; dc <= 2; dc += 1) {
      const dist = Math.max(Math.abs(dr), Math.abs(dc))
      modules[cr + dr][cc + dc] = dist !== 1
      isFunc[cr + dr][cc + dc] = true
    }
  }
}

function computeFormatBitsM(mask: number): number {
  // ECC Level M indicator = 00 (0), combined with 3-bit mask
  const data = (0b00 << 3) | (mask & 0x7)
  let rem = data
  for (let i = 0; i < 10; i += 1) {
    rem = (rem << 1) ^ ((rem >>> 9) * 0x537)
  }
  return ((data << 10) | rem) ^ 0x5412
}

function computeVersionBits(version: number): number {
  let rem = version
  for (let i = 0; i < 12; i += 1) {
    rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25)
  }
  return (version << 12) | rem
}

function writeFormatBits(modules: boolean[][], isFunc: boolean[][], mask: number): void {
  const size = modules.length
  const bits = computeFormatBitsM(mask)
  const bit = (idx: number): boolean => ((bits >>> idx) & 1) !== 0

  // Top-left vertical (bits 0..5, 7, 8)
  for (let i = 0; i <= 5; i += 1) {
    modules[i][8] = bit(i)
    isFunc[i][8] = true
  }
  modules[7][8] = bit(6)
  isFunc[7][8] = true
  modules[8][8] = bit(7)
  isFunc[8][8] = true
  modules[8][7] = bit(8)
  isFunc[8][7] = true
  for (let i = 9; i < 15; i += 1) {
    modules[8][14 - i] = bit(i)
    isFunc[8][14 - i] = true
  }

  // Right horizontal (bits 0..7) and bottom-left vertical (bits 8..14)
  for (let i = 0; i < 8; i += 1) {
    modules[8][size - 1 - i] = bit(i)
    isFunc[8][size - 1 - i] = true
  }
  for (let i = 8; i < 15; i += 1) {
    modules[size - 15 + i][8] = bit(i)
    isFunc[size - 15 + i][8] = true
  }
  // Dark module
  modules[size - 8][8] = true
  isFunc[size - 8][8] = true
}

function writeVersionBits(modules: boolean[][], isFunc: boolean[][], version: number): void {
  if (version < 7) return
  const size = modules.length
  const bits = computeVersionBits(version)
  for (let i = 0; i < 18; i += 1) {
    const dark = ((bits >>> i) & 1) !== 0
    const a = size - 11 + (i % 3)
    const b = Math.floor(i / 3)
    modules[a][b] = dark
    isFunc[a][b] = true
    modules[b][a] = dark
    isFunc[b][a] = true
  }
}

function maskPredicate(mask: number, r: number, c: number): boolean {
  switch (mask) {
    case 0: return (r + c) % 2 === 0
    case 1: return r % 2 === 0
    case 2: return c % 3 === 0
    case 3: return (r + c) % 3 === 0
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0
    case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0
    default: return false
  }
}

function penaltyScore(modules: readonly (readonly boolean[])[]): number {
  const n = modules.length
  let score = 0

  // Rule 1: adjacent runs of 5+ same-color modules (rows and cols)
  for (let r = 0; r < n; r += 1) {
    let runColor = modules[r][0]
    let runLen = 1
    for (let c = 1; c < n; c += 1) {
      if (modules[r][c] === runColor) {
        runLen += 1
        if (runLen === 5) score += 3
        else if (runLen > 5) score += 1
      } else {
        runColor = modules[r][c]
        runLen = 1
      }
    }
  }
  for (let c = 0; c < n; c += 1) {
    let runColor = modules[0][c]
    let runLen = 1
    for (let r = 1; r < n; r += 1) {
      if (modules[r][c] === runColor) {
        runLen += 1
        if (runLen === 5) score += 3
        else if (runLen > 5) score += 1
      } else {
        runColor = modules[r][c]
        runLen = 1
      }
    }
  }

  // Rule 2: 2x2 blocks of same color
  for (let r = 0; r < n - 1; r += 1) {
    for (let c = 0; c < n - 1; c += 1) {
      const v = modules[r][c]
      if (v === modules[r][c + 1] && v === modules[r + 1][c] && v === modules[r + 1][c + 1]) {
        score += 3
      }
    }
  }

  // Rule 3: finder-like 1:1:3:1:1 patterns with 4 light modules on either side
  const isFinderLike = (seq: boolean[]): boolean => {
    const p1 = [true, false, true, true, true, false, true, false, false, false, false]
    const p2 = [false, false, false, false, true, false, true, true, true, false, true]
    return p1.every((v, i) => seq[i] === v) || p2.every((v, i) => seq[i] === v)
  }
  for (let r = 0; r < n; r += 1) {
    for (let c = 0; c <= n - 11; c += 1) {
      const slice: boolean[] = []
      for (let k = 0; k < 11; k += 1) slice.push(modules[r][c + k])
      if (isFinderLike(slice)) score += 40
    }
  }
  for (let c = 0; c < n; c += 1) {
    for (let r = 0; r <= n - 11; r += 1) {
      const slice: boolean[] = []
      for (let k = 0; k < 11; k += 1) slice.push(modules[r + k][c])
      if (isFinderLike(slice)) score += 40
    }
  }

  // Rule 4: dark/light balance
  let dark = 0
  for (let r = 0; r < n; r += 1) {
    for (let c = 0; c < n; c += 1) {
      if (modules[r][c]) dark += 1
    }
  }
  const pct = (dark * 100) / (n * n)
  const k = Math.floor(Math.abs(pct - 50) / 5)
  score += k * 10
  return score
}

export function encodeQrMatrix(text: string): QrMatrix {
  const bytes = utf8Bytes(text)
  const spec = pickVersionSpec(bytes.length)
  const size = spec.version * 4 + 17
  const data = buildDataCodewords(bytes, spec)
  const codewords = interleaveBlocks(data, spec)

  const base = makeGrid(size)
  const isFunc = makeGrid(size)

  // Finder patterns (TL, TR, BL)
  placeFinder(base, isFunc, 0, 0)
  placeFinder(base, isFunc, 0, size - 7)
  placeFinder(base, isFunc, size - 7, 0)

  // Timing patterns
  for (let i = 8; i < size - 8; i += 1) {
    base[6][i] = i % 2 === 0
    isFunc[6][i] = true
    base[i][6] = i % 2 === 0
    isFunc[i][6] = true
  }

  // Alignment patterns
  const centers = spec.alignCenters
  for (let i = 0; i < centers.length; i += 1) {
    for (let j = 0; j < centers.length; j += 1) {
      const r = centers[i]
      const c = centers[j]
      if (
        (i === 0 && j === 0) ||
        (i === 0 && j === centers.length - 1) ||
        (i === centers.length - 1 && j === 0)
      ) {
        continue
      }
      placeAlignment(base, isFunc, r, c)
    }
  }

  // Reserve format & version info regions
  writeFormatBits(base, isFunc, 0)
  writeVersionBits(base, isFunc, spec.version)

  // Place data + ECC bits in standard upward/downward 2-column zigzag
  let bitIdx = 0
  const totalBits = codewords.length * 8
  let upward = true
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5
    for (let step = 0; step < size; step += 1) {
      const r = upward ? size - 1 - step : step
      for (let dx = 0; dx < 2; dx += 1) {
        const c = right - dx
        if (isFunc[r][c]) continue
        let dark = false
        if (bitIdx < totalBits) {
          dark = ((codewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1) !== 0
          bitIdx += 1
        }
        base[r][c] = dark
      }
    }
    upward = !upward
  }

  // Evaluate all 8 masks and pick lowest penalty
  let bestGrid = base
  let bestPenalty = Number.POSITIVE_INFINITY
  for (let mask = 0; mask < 8; mask += 1) {
    const candidate = cloneGrid(base)
    for (let r = 0; r < size; r += 1) {
      for (let c = 0; c < size; c += 1) {
        if (!isFunc[r][c] && maskPredicate(mask, r, c)) {
          candidate[r][c] = !candidate[r][c]
        }
      }
    }
    writeFormatBits(candidate, isFunc, mask)
    const p = penaltyScore(candidate)
    if (p < bestPenalty) {
      bestPenalty = p
      bestGrid = candidate
    }
  }

  return {
    version: spec.version,
    size,
    modules: bestGrid,
  }
}

/** Build a compact SVG `<path d="...">` string for dark modules (with quiet zone margin). */
export function qrMatrixToSvgPath(matrix: QrMatrix, margin = 4): { readonly viewBoxSize: number; readonly path: string } {
  const parts: string[] = []
  for (let r = 0; r < matrix.size; r += 1) {
    const row = matrix.modules[r]
    let c = 0
    while (c < matrix.size) {
      if (!row[c]) {
        c += 1
        continue
      }
      const start = c
      while (c < matrix.size && row[c]) c += 1
      const len = c - start
      parts.push(`M${start + margin},${r + margin}h${len}v1h-${len}z`)
    }
  }
  return {
    viewBoxSize: matrix.size + margin * 2,
    path: parts.join(''),
  }
}

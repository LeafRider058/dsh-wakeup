/** Duration parsing, formatting, and backoff math for dsh-wakeup. */

const UNIT_SECONDS: Record<string, number> = {
  s: 1,
  sec: 1,
  secs: 1,
  second: 1,
  seconds: 1,
  m: 60,
  min: 60,
  mins: 60,
  minute: 60,
  minutes: 60,
  h: 3600,
  hr: 3600,
  hrs: 3600,
  hour: 3600,
  hours: 3600,
  d: 86400,
  day: 86400,
  days: 86400,
}

/**
 * Parse human duration strings like "30s", "15m", "1h30m", "2d 4h", or bare numbers (seconds).
 * Returns positive seconds or null when invalid.
 */
export function parseDurationSec(input: string | number | undefined): number | null {
  if (typeof input === 'number') {
    if (!Number.isFinite(input) || input <= 0) return null
    return Math.round(input)
  }
  if (typeof input !== 'string') return null
  const trimmed = input.trim().toLowerCase()
  if (!trimmed) return null
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const val = Number(trimmed)
    return Number.isFinite(val) && val > 0 ? Math.round(val) : null
  }
  const tokenRe = /(\d+(?:\.\d+)?)\s*([a-z]+)/g
  let matchedLength = 0
  let totalSec = 0
  let m: RegExpExecArray | null
  while ((m = tokenRe.exec(trimmed)) !== null) {
    const num = Number(m[1])
    const unit = UNIT_SECONDS[m[2]]
    if (!Number.isFinite(num) || num < 0 || unit === undefined) return null
    totalSec += num * unit
    matchedLength += m[0].length
  }
  const stripped = trimmed.replace(/\s+/g, '')
  const matchedStripped = trimmed.replace(tokenRe, '').replace(/\s+/g, '')
  if (matchedLength === 0 || stripped.length === 0 || matchedStripped.length > 0) {
    return null
  }
  if (!Number.isFinite(totalSec) || totalSec <= 0) return null
  return Math.round(totalSec)
}

/** Parse ISO timestamp string into epoch ms; returns null if invalid. */
export function parseIsoMs(iso: string | undefined): number | null {
  if (typeof iso !== 'string' || !iso.trim()) return null
  const ms = Date.parse(iso.trim())
  return Number.isFinite(ms) ? ms : null
}

/** Format duration in seconds into concise readable form like "1h 20m", "5m 10s", "45s". */
export function formatDurationSec(seconds: number): string {
  const s = Math.max(0, Math.round(seconds))
  if (s < 60) return `${s}s`
  const days = Math.floor(s / 86400)
  const hours = Math.floor((s % 86400) / 3600)
  const mins = Math.floor((s % 3600) / 60)
  const secs = s % 60
  const parts: string[] = []
  if (days > 0) parts.push(`${days}d`)
  if (hours > 0) parts.push(`${hours}h`)
  if (mins > 0) parts.push(`${mins}m`)
  if (secs > 0 && days === 0 && hours === 0) parts.push(`${secs}s`)
  return parts.join(' ') || '0s'
}

/** Format remaining milliseconds into compact clock/duration string for UI badges. */
export function formatCountdownMs(remainingMs: number): string {
  if (remainingMs <= 0) return '即将唤醒'
  const totalSec = Math.ceil(remainingMs / 1000)
  if (totalSec < 3600) {
    const m = Math.floor(totalSec / 60)
    const s = totalSec % 60
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
  }
  return formatDurationSec(totalSec)
}

/** Compute next delay in seconds for interval / backoff mode, bounded by [minIntervalSec, maxIntervalSec]. */
export function computeNextDelaySec(params: {
  readonly mode: 'once' | 'interval' | 'backoff'
  readonly currentDelaySec: number
  readonly backoffFactor: number
  readonly minIntervalSec: number
  readonly maxIntervalSec: number
}): number {
  const minSec = Math.max(1, Math.round(params.minIntervalSec))
  const maxSec = Math.max(minSec, Math.round(params.maxIntervalSec))
  if (params.mode === 'backoff') {
    const factor = Number.isFinite(params.backoffFactor) && params.backoffFactor > 1 ? params.backoffFactor : 2
    const grown = Math.round(Math.max(minSec, params.currentDelaySec) * factor)
    return Math.min(maxSec, Math.max(minSec, grown))
  }
  return Math.min(maxSec, Math.max(minSec, Math.round(params.currentDelaySec)))
}

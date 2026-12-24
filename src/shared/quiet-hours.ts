/** Quiet-hours evaluation supporting same-day and overnight windows (e.g. 23:00-08:00). */

import type { QuietHoursConfig } from './types.ts'

export function parseHhMmToMinutes(value: string | undefined): number | null {
  if (typeof value !== 'string') return null
  const m = /^(\d{1,2}):(\d{2})$/.exec(value.trim())
  if (!m) return null
  const hh = Number(m[1])
  const mm = Number(m[2])
  if (!Number.isInteger(hh) || !Number.isInteger(mm) || hh < 0 || hh > 23 || mm < 0 || mm > 59) {
    return null
  }
  return hh * 60 + mm
}

export function normalizeHhMm(value: string | undefined, fallback: string): string {
  const mins = parseHhMmToMinutes(value)
  if (mins === null) return fallback
  const hh = Math.floor(mins / 60)
  const mm = mins % 60
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`
}

/** Check whether local clock at `nowMs` falls inside configured quiet hours. */
export function isInQuietHours(config: QuietHoursConfig | undefined, nowMs = Date.now()): boolean {
  if (!config || !config.enabled) return false
  const startMin = parseHhMmToMinutes(config.start)
  const endMin = parseHhMmToMinutes(config.end)
  if (startMin === null || endMin === null || startMin === endMin) return false

  const d = new Date(nowMs)
  const curMin = d.getHours() * 60 + d.getMinutes()
  if (startMin < endMin) {
    return curMin >= startMin && curMin < endMin
  }
  // Overnight span (e.g. 23:00 -> 08:00)
  return curMin >= startMin || curMin < endMin
}

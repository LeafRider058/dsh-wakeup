/** Zero-dependency 5-field local-timezone Cron parser and next-run calculator. */

const ALIASES: Record<string, string> = {
  '@hourly': '0 * * * *',
  '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *',
  '@weekly': '0 0 * * 0',
  '@monthly': '0 0 1 * *',
  '@weekdays': '0 9 * * 1-5',
}

export interface ParsedCron {
  readonly raw: string
  readonly normalized: string
  readonly minutes: ReadonlySet<number>
  readonly hours: ReadonlySet<number>
  readonly daysOfMonth: ReadonlySet<number>
  readonly months: ReadonlySet<number>
  readonly daysOfWeek: ReadonlySet<number>
  readonly domWildcard: boolean
  readonly dowWildcard: boolean
}

function parseField(
  token: string,
  min: number,
  max: number,
  options?: { readonly mapSevenToZero?: boolean },
): { readonly values: Set<number>; readonly wildcard: boolean } {
  const trimmed = token.trim()
  if (!trimmed) throw new Error(`空的 Cron 字段`)
  const wildcard = trimmed === '*'
  const values = new Set<number>()

  for (const part of trimmed.split(',')) {
    const seg = part.trim()
    if (!seg) throw new Error(`无效的 Cron 片段: "${token}"`)

    const slashParts = seg.split('/')
    if (slashParts.length > 2) throw new Error(`无效的步长语法: "${seg}"`)
    const rangePart = slashParts[0]
    const step = slashParts.length === 2 ? Number(slashParts[1]) : 1
    if (!Number.isInteger(step) || step <= 0) {
      throw new Error(`Cron 步长必须是正整数: "${seg}"`)
    }

    let start: number
    let end: number
    if (rangePart === '*') {
      start = min
      end = max
    } else if (rangePart.includes('-')) {
      const bounds = rangePart.split('-')
      if (bounds.length !== 2) throw new Error(`无效的范围语法: "${seg}"`)
      start = Number(bounds[0])
      end = Number(bounds[1])
      if (!Number.isInteger(start) || !Number.isInteger(end)) {
        throw new Error(`Cron 范围边界必须是整数: "${seg}"`)
      }
      if (start > end) throw new Error(`Cron 范围起点大于终点: "${seg}"`)
    } else {
      const single = Number(rangePart)
      if (!Number.isInteger(single)) throw new Error(`Cron 数值非法: "${seg}"`)
      start = single
      end = slashParts.length === 2 ? max : single
    }

    const effectiveMax = options?.mapSevenToZero ? 7 : max
    if (start < min || end > effectiveMax) {
      throw new Error(`Cron 数值越界 (${min}-${effectiveMax}): "${seg}"`)
    }

    for (let v = start; v <= end; v += step) {
      values.add(options?.mapSevenToZero && v === 7 ? 0 : v)
    }
  }

  if (values.size === 0) throw new Error(`Cron 字段未匹配任何值: "${token}"`)
  return { values, wildcard }
}

/** Parse a standard 5-field cron expression (`min hour dom month dow`) or @alias. */
export function parseCron(expr: string): ParsedCron {
  const trimmed = expr.trim()
  if (!trimmed) throw new Error('Cron 表达式不能为空')
  const normalized = ALIASES[trimmed.toLowerCase()] ?? trimmed
  const fields = normalized.split(/\s+/)
  if (fields.length !== 5) {
    throw new Error(`Cron 表达式必须包含 5 个字段（分 时 日 月 周），收到 ${fields.length} 个: "${expr}"`)
  }

  const min = parseField(fields[0], 0, 59)
  const hour = parseField(fields[1], 0, 23)
  const dom = parseField(fields[2], 1, 31)
  const month = parseField(fields[3], 1, 12)
  const dow = parseField(fields[4], 0, 6, { mapSevenToZero: true })

  return {
    raw: trimmed,
    normalized,
    minutes: min.values,
    hours: hour.values,
    daysOfMonth: dom.values,
    months: month.values,
    daysOfWeek: dow.values,
    domWildcard: dom.wildcard,
    dowWildcard: dow.wildcard,
  }
}

export function validateCron(expr: string): { readonly ok: true; readonly parsed: ParsedCron } | { readonly ok: false; readonly error: string } {
  try {
    return { ok: true, parsed: parseCron(expr) }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

function matchesDay(parsed: ParsedCron, dom: number, dow: number): boolean {
  const domMatch = parsed.daysOfMonth.has(dom)
  const dowMatch = parsed.daysOfWeek.has(dow)
  // Standard Vixie cron semantics: when both dom and dow are restricted, either matching counts
  if (!parsed.domWildcard && !parsed.dowWildcard) {
    return domMatch || dowMatch
  }
  return domMatch && dowMatch
}

/** Compute the next epoch timestamp (ms, local timezone) strictly after `afterMs`. */
export function nextCronRunMs(expr: string, afterMs: number): number {
  const parsed = parseCron(expr)
  const candidate = new Date(afterMs)
  candidate.setSeconds(0, 0)
  candidate.setMinutes(candidate.getMinutes() + 1)

  const maxYear = candidate.getFullYear() + 4
  while (candidate.getFullYear() <= maxYear) {
    const month = candidate.getMonth() + 1
    if (!parsed.months.has(month)) {
      candidate.setMonth(candidate.getMonth() + 1, 1)
      candidate.setHours(0, 0, 0, 0)
      continue
    }

    if (!matchesDay(parsed, candidate.getDate(), candidate.getDay())) {
      candidate.setDate(candidate.getDate() + 1)
      candidate.setHours(0, 0, 0, 0)
      continue
    }

    if (!parsed.hours.has(candidate.getHours())) {
      candidate.setHours(candidate.getHours() + 1, 0, 0, 0)
      continue
    }

    if (!parsed.minutes.has(candidate.getMinutes())) {
      candidate.setMinutes(candidate.getMinutes() + 1, 0, 0)
      continue
    }

    return candidate.getTime()
  }

  throw new Error(`Cron 表达式在未来 4 年内无匹配时间: "${expr}"`)
}

/** Zero-token live progress, numeric metric series extractor, and adaptive ETA rescheduler. */

import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs'
import type { ProgressTrackerSpec, TaskProgress, WakeupSettings, WakeupTask } from '../shared/types.ts'
import { expandTriggerPath } from './triggers.ts'

const MAX_TAIL_BYTES = 128 * 1024
const MAX_ETA_SAMPLES = 6

export interface ProgressTrackerEngineOptions {
  readonly getSettings: () => WakeupSettings
  readonly getTask: (taskId: string) => WakeupTask | undefined
  readonly onProgressSample: (
    taskId: string,
    progress: TaskProgress | undefined,
    numericMetrics: Record<string, number>,
  ) => void
  readonly onAdaptiveEtaAdjust: (taskId: string, suggestedWakeAt: number, reason: string) => void
  readonly now?: () => number
  readonly minPollMs?: number
  readonly minAdjustDeltaMs?: number
  readonly log?: (level: 'info' | 'warn' | 'error', message: string) => void
}

interface ProgressSample {
  readonly at: number
  readonly percent: number
}

interface TrackerHandle {
  readonly stop: () => void
}

function readTailText(filePath: string): string | null {
  if (!existsSync(filePath)) return null
  try {
    const st = statSync(filePath)
    if (st.size <= 0) return ''
    const len = Math.min(st.size, MAX_TAIL_BYTES)
    const offset = st.size - len
    const fd = openSync(filePath, 'r')
    try {
      const buf = Buffer.allocUnsafe(len)
      const n = readSync(fd, buf, 0, len, offset)
      return buf.subarray(0, n).toString('utf8')
    } finally {
      closeSync(fd)
    }
  } catch {
    return null
  }
}

function compileGlobalRegex(pattern: string): RegExp | null {
  try {
    return new RegExp(pattern, 'g')
  } catch {
    return null
  }
}

/** Extract the latest progress match (either 1 group percent or 2 groups current/total) from text. */
export function parseLatestProgress(
  text: string,
  pattern: string,
  nowMs: number,
  label?: string,
): { readonly percent: number; readonly current?: number; readonly total?: number; readonly updatedAt: number; readonly label?: string } | null {
  const re = compileGlobalRegex(pattern)
  if (!re) return null
  let lastMatch: RegExpExecArray | null = null
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    lastMatch = m
    if (m.index === re.lastIndex) re.lastIndex += 1
  }
  if (!lastMatch) return null

  if (lastMatch[2] !== undefined) {
    const current = Number(lastMatch[1])
    const total = Number(lastMatch[2])
    if (!Number.isFinite(current) || !Number.isFinite(total) || total <= 0) return null
    const percent = Math.max(0, Math.min(100, (current / total) * 100))
    return { percent, current, total, updatedAt: nowMs, ...(label ? { label } : {}) }
  }
  if (lastMatch[1] !== undefined) {
    const percent = Number(lastMatch[1])
    if (!Number.isFinite(percent)) return null
    return { percent: Math.max(0, Math.min(100, percent)), updatedAt: nowMs, ...(label ? { label } : {}) }
  }
  return null
}

/** Extract latest numeric values for each named metric regex from text. */
export function parseLatestMetrics(text: string, patterns: Record<string, string>): Record<string, number> {
  const out: Record<string, number> = {}
  for (const [name, pattern] of Object.entries(patterns)) {
    const re = compileGlobalRegex(pattern)
    if (!re) continue
    let lastVal: number | null = null
    let m: RegExpExecArray | null
    while ((m = re.exec(text)) !== null) {
      if (m[1] !== undefined) {
        const num = Number(m[1])
        if (Number.isFinite(num)) lastVal = num
      }
      if (m.index === re.lastIndex) re.lastIndex += 1
    }
    if (lastVal !== null) out[name] = lastVal
  }
  return out
}

/** Estimate sliding-window progress rate (%/min) and remaining ETA (ms) from recent monotonic samples. */
export function computeRateAndEta(samples: readonly ProgressSample[]): { readonly ratePerMin?: number; readonly etaMs: number | null } {
  if (samples.length < 2) return { etaMs: null }
  const first = samples[0]
  const last = samples[samples.length - 1]
  const dtMs = last.at - first.at
  const dp = last.percent - first.percent
  if (dtMs <= 0 || dp <= 0) return { etaMs: null }
  const ratePerMs = dp / dtMs
  const ratePerMin = Number((ratePerMs * 60_000).toFixed(3))
  const remainingPercent = Math.max(0, 100 - last.percent)
  const etaMs = remainingPercent <= 0 ? 0 : Math.round(remainingPercent / ratePerMs)
  return { ratePerMin, etaMs }
}

export class ProgressTrackerEngine {
  private readonly opts: ProgressTrackerEngineOptions
  private readonly now: () => number
  private readonly active = new Map<string, TrackerHandle>()
  private readonly signatures = new Map<string, string>()
  private disposed = false

  constructor(options: ProgressTrackerEngineOptions) {
    this.opts = options
    this.now = options.now ?? (() => Date.now())
  }

  syncArmedTasks(armedTasks: readonly WakeupTask[]): void {
    if (this.disposed) return
    const nextIds = new Set<string>()
    for (const task of armedTasks) {
      if (task.status !== 'armed' || !task.progressTracker) continue
      nextIds.add(task.id)
      const sig = JSON.stringify(task.progressTracker)
      if (this.signatures.get(task.id) === sig) continue
      this.stopTask(task.id)
      const handle = this.startTask(task.id, task.progressTracker)
      if (handle) {
        this.active.set(task.id, handle)
        this.signatures.set(task.id, sig)
      }
    }

    for (const id of [...this.active.keys()]) {
      if (!nextIds.has(id)) this.stopTask(id)
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const id of [...this.active.keys()]) {
      this.stopTask(id)
    }
  }

  private stopTask(taskId: string): void {
    const h = this.active.get(taskId)
    if (h) {
      h.stop()
      this.active.delete(taskId)
    }
    this.signatures.delete(taskId)
  }

  private resolvePollMs(requestedSec: number | undefined): number {
    if (this.opts.minPollMs !== undefined) {
      const raw = typeof requestedSec === 'number' && requestedSec > 0 ? requestedSec * 1000 : this.opts.minPollMs
      return Math.max(this.opts.minPollMs, raw)
    }
    const sec = typeof requestedSec === 'number' && requestedSec > 0 ? requestedSec : 15
    return Math.max(5, sec) * 1000
  }

  private startTask(taskId: string, spec: ProgressTrackerSpec): TrackerHandle | null {
    const pollMs = this.resolvePollMs(spec.pollIntervalSec)
    const samples: ProgressSample[] = []
    let stopped = false
    let running = false
    let lastProgressSignature = ''
    let lastMetricsSignature = ''
    let lastEtaAdjustAt = 0

    const fetchText = async (): Promise<string | null> => {
      if (spec.source === 'log_file') {
        if (!spec.path) return null
        return readTailText(expandTriggerPath(spec.path))
      }
      if (spec.source === 'http_poll') {
        if (!spec.url) return null
        try {
          const parsed = new URL(spec.url)
          if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
          const res = await fetch(parsed.toString(), {
            headers: spec.headers,
            signal: AbortSignal.timeout(8000),
          })
          if (!res.ok) return null
          return (await res.text()).slice(0, MAX_TAIL_BYTES)
        } catch {
          return null
        }
      }
      return null
    }

    const tick = async (): Promise<void> => {
      if (stopped || this.disposed || running) return
      running = true
      try {
        const text = await fetchText()
        if (stopped || this.disposed || !text) return
        const nowMs = this.now()

        let progress: TaskProgress | undefined
        if (spec.progressPattern) {
          const parsed = parseLatestProgress(text, spec.progressPattern, nowMs, spec.label)
          if (parsed) {
            const lastSample = samples[samples.length - 1]
            if (!lastSample || parsed.percent !== lastSample.percent) {
              samples.push({ at: nowMs, percent: parsed.percent })
              if (samples.length > MAX_ETA_SAMPLES) samples.shift()
            }
            const { ratePerMin, etaMs } = computeRateAndEta(samples)
            progress = {
              ...parsed,
              ...(ratePerMin !== undefined ? { ratePerMin } : {}),
              etaMs,
            }
          }
        }

        const numericMetrics = spec.metricPatterns ? parseLatestMetrics(text, spec.metricPatterns) : {}
        const pSig = progress ? `${progress.percent.toFixed(2)}|${progress.current ?? ''}|${progress.total ?? ''}|${progress.etaMs ?? ''}` : ''
        const mSig = JSON.stringify(numericMetrics)

        if ((pSig && pSig !== lastProgressSignature) || (Object.keys(numericMetrics).length > 0 && mSig !== lastMetricsSignature)) {
          lastProgressSignature = pSig
          lastMetricsSignature = mSig
          this.opts.onProgressSample(taskId, progress, numericMetrics)
        }

        // Optional adaptive ETA rescheduling for `once` tasks
        if (spec.adaptiveEta && progress && typeof progress.etaMs === 'number' && progress.etaMs > 0) {
          const task = this.opts.getTask(taskId)
          const settings = this.opts.getSettings()
          if (task && task.status === 'armed' && task.mode === 'once' && task.nextWakeAt !== null) {
            const minFloorMs = settings.minIntervalSec * 1000
            const maxCapMs = task.maxIntervalSec * 1000
            const targetRemainingMs = Math.min(maxCapMs, Math.max(minFloorMs, Math.round(progress.etaMs * 0.95)))
            let suggestedWakeAt = nowMs + targetRemainingMs
            if (task.deadlineAt !== null && suggestedWakeAt > task.deadlineAt) {
              suggestedWakeAt = task.deadlineAt
            }
            const currentRemainingMs = Math.max(1, task.nextWakeAt - nowMs)
            const diffMs = Math.abs(suggestedWakeAt - task.nextWakeAt)
            const minDeltaMs = this.opts.minAdjustDeltaMs ?? 60_000
            const cooldownMs = this.opts.minAdjustDeltaMs !== undefined ? 0 : 60_000
            if (diffMs >= minDeltaMs && diffMs / currentRemainingMs >= 0.2 && nowMs - lastEtaAdjustAt >= cooldownMs) {
              lastEtaAdjustAt = nowMs
              const dir = suggestedWakeAt < task.nextWakeAt ? '提前' : '延后'
              this.opts.onAdaptiveEtaAdjust(
                taskId,
                suggestedWakeAt,
                `动态 ETA 纠偏（进度 ${progress.percent.toFixed(1)}%，自动${dir}唤醒点）`,
              )
            }
          }
        }
      } finally {
        running = false
      }
    }

    const timer = setInterval(() => {
      void tick()
    }, pollMs)
    if (typeof timer.unref === 'function') timer.unref()
    const initial = setTimeout(() => {
      void tick()
    }, Math.min(50, pollMs))
    if (typeof initial.unref === 'function') initial.unref()

    return {
      stop: () => {
        stopped = true
        clearTimeout(initial)
        clearInterval(timer)
      },
    }
  }
}

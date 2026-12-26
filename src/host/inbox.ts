/** Zero-port local signal inbox watcher (~/.dsh/dsh-wakeup/inbox/) replacing anonymous HTTP webhooks. */

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, watch, type FSWatcher } from 'node:fs'
import { join } from 'node:path'
import type { MetricValue } from '../shared/types.ts'
import { verifyWebhookToken } from './local-auth.ts'
import type { WakeupScheduler } from './scheduler.ts'
import type { WakeupStore } from './store.ts'

export interface SignalInboxOptions {
  readonly inboxDir: string
  readonly store: WakeupStore
  readonly scheduler: WakeupScheduler
  readonly pollIntervalMs?: number
  readonly log?: (level: 'info' | 'warn' | 'error', message: string) => void
}

const MAX_SIGNAL_BYTES = 32 * 1024

function sanitizeMetrics(raw: unknown): Record<string, MetricValue> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const out: Record<string, MetricValue> = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' || v === null) {
      out[k] = v
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/**
 * Watches a local directory for JSON signal files dropped by external scripts:
 *   `<inboxDir>/<taskId>.json`  with `{ "token": "<webhookToken>", "summary": "...", "metrics": {...} }`
 * or
 *   `<inboxDir>/<taskId>.<webhookToken>.json` (optional body)
 * Valid signals immediately wake the target armed task and delete the consumed file.
 */
export class SignalInboxWatcher {
  private readonly inboxDir: string
  private readonly store: WakeupStore
  private readonly scheduler: WakeupScheduler
  private readonly pollIntervalMs: number
  private readonly log: (level: 'info' | 'warn' | 'error', message: string) => void
  private watcher: FSWatcher | null = null
  private pollTimer: ReturnType<typeof setInterval> | null = null
  private active = false
  private disposed = false

  constructor(options: SignalInboxOptions) {
    this.inboxDir = options.inboxDir
    this.store = options.store
    this.scheduler = options.scheduler
    this.pollIntervalMs = options.pollIntervalMs ?? 2_000
    this.log = options.log ?? (() => {})
  }

  getInboxDir(): string {
    return this.inboxDir
  }

  /** Activate watching only while at least one armed task exists (zero idle overhead). */
  syncActive(hasArmedTasks: boolean): void {
    if (this.disposed) return
    if (hasArmedTasks && !this.active) {
      this.start()
    } else if (!hasArmedTasks && this.active) {
      this.stop()
    }
  }

  start(): void {
    if (this.disposed || this.active) return
    this.active = true
    try {
      mkdirSync(this.inboxDir, { recursive: true })
    } catch (err) {
      this.log('warn', `创建本地信号收件箱目录失败：${err instanceof Error ? err.message : String(err)}`)
      this.active = false
      return
    }
    this.scanNow()
    try {
      this.watcher = watch(this.inboxDir, () => {
        if (!this.disposed) this.scanNow()
      })
      this.watcher.on('error', () => {
        // Fallback polling timer handles transient OS watcher errors
      })
    } catch {
      // Rely on fallback poll timer
    }
    this.pollTimer = setInterval(() => {
      if (!this.disposed) this.scanNow()
    }, this.pollIntervalMs)
    if (typeof this.pollTimer.unref === 'function') this.pollTimer.unref()
  }

  stop(): void {
    this.active = false
    if (this.watcher) {
      try {
        this.watcher.close()
      } catch {
        // ignore
      }
      this.watcher = null
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer)
      this.pollTimer = null
    }
  }

  dispose(): void {
    this.disposed = true
    this.stop()
  }

  scanNow(): number {
    if (!existsSync(this.inboxDir)) return 0
    let entries: string[]
    try {
      entries = readdirSync(this.inboxDir)
    } catch {
      return 0
    }
    let processed = 0
    for (const fileName of entries) {
      if (!fileName.endsWith('.json') || fileName.startsWith('.')) continue
      if (this.consumeFile(fileName)) processed += 1
    }
    return processed
  }

  private consumeFile(fileName: string): boolean {
    const filePath = join(this.inboxDir, fileName)
    let rawText = ''
    try {
      const buf = readFileSync(filePath)
      if (buf.byteLength > MAX_SIGNAL_BYTES) {
        this.safeRemove(filePath)
        return false
      }
      rawText = buf.toString('utf8').trim()
    } catch {
      return false
    }

    let parsedBody: Record<string, unknown> = {}
    if (rawText) {
      try {
        const json = JSON.parse(rawText)
        if (json && typeof json === 'object' && !Array.isArray(json)) {
          parsedBody = json as Record<string, unknown>
        } else {
          parsedBody = { detail: rawText }
        }
      } catch {
        // Might still be mid-write by external script; leave for next poll if very short/corrupt
        return false
      }
    }

    // Parse taskId & optional token from filename: `<taskId>.json` or `<taskId>.<token>.json`
    const stem = fileName.slice(0, -'.json'.length)
    const dotIdx = stem.indexOf('.')
    const fileTaskId = dotIdx > 0 ? stem.slice(0, dotIdx) : stem
    const fileToken = dotIdx > 0 ? stem.slice(dotIdx + 1) : ''

    const taskId =
      (typeof parsedBody.taskId === 'string' && parsedBody.taskId.trim()) || fileTaskId.trim()
    const token =
      (typeof parsedBody.token === 'string' && parsedBody.token.trim()) || fileToken.trim()

    if (!taskId) {
      this.safeRemove(filePath)
      return false
    }
    const task = this.store.getTask(taskId)
    if (!task) {
      this.safeRemove(filePath)
      return false
    }
    if (!verifyWebhookToken(task.webhookToken, token)) {
      this.log('warn', `本地信号文件令牌校验失败，已忽略：${fileName}`)
      this.safeRemove(filePath)
      return false
    }

    this.safeRemove(filePath)

    const metrics = sanitizeMetrics(parsedBody.metrics)
    if (metrics) {
      try {
        this.scheduler.updateTask(task.id, {
          metrics,
          metricsNote: typeof parsedBody.summary === 'string' ? parsedBody.summary : '本地信号上报',
        })
      } catch {
        // continue to trigger
      }
    }

    const summary =
      typeof parsedBody.summary === 'string' && parsedBody.summary.trim()
        ? parsedBody.summary.trim()
        : '外部脚本通过本地信号收件箱提前唤醒'
    const detail =
      typeof parsedBody.detail === 'string' && parsedBody.detail.trim()
        ? parsedBody.detail.trim()
        : undefined

    const fired = this.scheduler.handleTriggerHit(task.id, {
      kind: 'inbox_signal',
      summary,
      detail,
      matchedAt: Date.now(),
      payload: Object.keys(parsedBody).length > 0 ? parsedBody : undefined,
    })
    return Boolean(fired)
  }

  private safeRemove(filePath: string): void {
    try {
      rmSync(filePath, { force: true })
    } catch {
      // ignore
    }
  }
}

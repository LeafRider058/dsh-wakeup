/** Atomic JSON persistence store for dsh-wakeup tasks and settings. */

import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { normalizeHhMm } from '../shared/quiet-hours.ts'
import {
  DEFAULT_PUSH_CONFIG,
  DEFAULT_QUIET_HOURS,
  DEFAULT_SETTINGS,
  type AutonomyLevel,
  type BusyPolicy,
  type MetricPoint,
  type MissedPolicy,
  type PushChannelCredentials,
  type PushNotificationConfig,
  type PushProvider,
  type QuietHoursConfig,
  type WakeupSettings,
  type WakeupTask,
} from '../shared/types.ts'

const STATE_SCHEMA_VERSION = 1
const MAX_METRICS_PER_TASK = 20
const MAX_SERIES_POINTS_PER_METRIC = 40
const MAX_HISTORY_PER_TASK = 30
const MAX_ARCHIVED_TASKS = 200

const TERMINAL_STATUSES = new Set(['completed', 'cancelled', 'tripped', 'missed'])

interface PersistedState {
  readonly schemaVersion: number
  readonly updatedAt: number
  readonly tasks: readonly WakeupTask[]
}

export interface StoreListeners {
  readonly onTaskUpdated?: (task: WakeupTask) => void
  readonly onTaskDeleted?: (taskId: string) => void
  readonly onSettingsUpdated?: (settings: WakeupSettings) => void
}

function defaultStorageDir(): string {
  return join(homedir(), '.dsh', 'dsh-wakeup')
}

function atomicWriteJson(filePath: string, data: unknown): void {
  const dir = dirname(filePath)
  mkdirSync(dir, { recursive: true })
  const suffix = `${process.pid}.${randomBytes(4).toString('hex')}`
  const tmpPath = join(dir, `.${filePath.split(/[\\/]/).pop()}.${suffix}.tmp`)
  const body = `${JSON.stringify(data, null, 2)}\n`
  try {
    writeFileSync(tmpPath, body, 'utf8')
    try {
      renameSync(tmpPath, filePath)
    } catch {
      // Fallback on Windows if target is transiently locked by antivirus/indexer
      writeFileSync(filePath, body, 'utf8')
      rmSync(tmpPath, { force: true })
    }
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true })
    } catch {
      // ignore cleanup failure
    }
    throw err
  }
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(value)))
}

function normalizeBusyPolicy(value: unknown, fallback: BusyPolicy): BusyPolicy {
  if (value === 'defer_until_idle' || value === 'queue' || value === 'steer' || value === 'skip') {
    return value
  }
  return fallback
}

function normalizeMissedPolicy(value: unknown, fallback: MissedPolicy): MissedPolicy {
  if (value === 'fire_once' || value === 'mark_missed' || value === 'cancel') {
    return value
  }
  return fallback
}

function normalizeAutonomyLevel(value: unknown, fallback: AutonomyLevel): AutonomyLevel {
  if (value === 'observe_only' || value === 'auto_recover' || value === 'full_auto') {
    return value
  }
  return fallback
}

const VALID_PUSH_PROVIDERS = new Set<PushProvider>([
  'ntfy',
  'wxpusher',
  'telegram',
  'feishu',
  'dingtalk',
  'wecom',
  'bark',
  'pushplus',
  'webhook',
])

function normalizePushConfig(
  raw: Partial<PushNotificationConfig> | undefined,
  base: PushNotificationConfig = DEFAULT_PUSH_CONFIG,
): PushNotificationConfig {
  const src = raw ?? {}
  const provider =
    typeof src.provider === 'string' && VALID_PUSH_PROVIDERS.has(src.provider as PushProvider)
      ? (src.provider as PushProvider)
      : base.provider

  const profiles: Partial<Record<PushProvider, PushChannelCredentials>> = {}
  const mergeProfile = (p: PushProvider, cred: Partial<PushChannelCredentials> | undefined): void => {
    if (!cred) return
    const prev = profiles[p]
    profiles[p] = {
      webhookUrl: typeof cred.webhookUrl === 'string' ? cred.webhookUrl.trim() : (prev?.webhookUrl ?? ''),
      secretOrToken: typeof cred.secretOrToken === 'string' ? cred.secretOrToken.trim() : (prev?.secretOrToken ?? ''),
      chatId: typeof cred.chatId === 'string' ? cred.chatId.trim() : (prev?.chatId ?? ''),
    }
  }

  if (base.profiles && typeof base.profiles === 'object') {
    for (const [k, v] of Object.entries(base.profiles)) {
      if (VALID_PUSH_PROVIDERS.has(k as PushProvider)) {
        mergeProfile(k as PushProvider, v)
      }
    }
  }
  if (base.webhookUrl || base.secretOrToken || base.chatId) {
    mergeProfile(base.provider, {
      webhookUrl: base.webhookUrl,
      secretOrToken: base.secretOrToken,
      chatId: base.chatId,
    })
  }
  if (src.profiles && typeof src.profiles === 'object') {
    for (const [k, v] of Object.entries(src.profiles)) {
      if (VALID_PUSH_PROVIDERS.has(k as PushProvider)) {
        mergeProfile(k as PushProvider, v)
      }
    }
  }

  const sameProvider = provider === base.provider
  const fallbackCred: PushChannelCredentials = profiles[provider] ?? {
    webhookUrl: sameProvider ? base.webhookUrl : '',
    secretOrToken: sameProvider ? base.secretOrToken : '',
    chatId: sameProvider ? base.chatId : '',
  }

  const webhookUrl = typeof src.webhookUrl === 'string' ? src.webhookUrl.trim() : fallbackCred.webhookUrl
  const secretOrToken = typeof src.secretOrToken === 'string' ? src.secretOrToken.trim() : fallbackCred.secretOrToken
  const chatId = typeof src.chatId === 'string' ? src.chatId.trim() : fallbackCred.chatId

  profiles[provider] = { webhookUrl, secretOrToken, chatId }

  return {
    enabled: typeof src.enabled === 'boolean' ? src.enabled : base.enabled,
    provider,
    webhookUrl,
    secretOrToken,
    chatId,
    profiles,
    ntfyRemoteControl:
      typeof src.ntfyRemoteControl === 'boolean'
        ? src.ntfyRemoteControl
        : (base.ntfyRemoteControl ?? true),
    ntfyReplyTopic:
      typeof src.ntfyReplyTopic === 'string'
        ? src.ntfyReplyTopic.trim()
        : (base.ntfyReplyTopic ?? ''),
    ntfyReplySecret:
      typeof src.ntfyReplySecret === 'string'
        ? src.ntfyReplySecret.trim()
        : (base.ntfyReplySecret ?? ''),
    notifyOnCompleted: typeof src.notifyOnCompleted === 'boolean' ? src.notifyOnCompleted : base.notifyOnCompleted,
    notifyOnNeedsHuman: typeof src.notifyOnNeedsHuman === 'boolean' ? src.notifyOnNeedsHuman : base.notifyOnNeedsHuman,
    notifyOnTripped: typeof src.notifyOnTripped === 'boolean' ? src.notifyOnTripped : base.notifyOnTripped,
    notifyOnWakeup: typeof src.notifyOnWakeup === 'boolean' ? src.notifyOnWakeup : base.notifyOnWakeup,
  }
}

function normalizeQuietHours(
  raw: Partial<QuietHoursConfig> | undefined,
  base: QuietHoursConfig = DEFAULT_QUIET_HOURS,
): QuietHoursConfig {
  const src = raw ?? {}
  return {
    enabled: typeof src.enabled === 'boolean' ? src.enabled : base.enabled,
    start: normalizeHhMm(src.start, base.start),
    end: normalizeHhMm(src.end, base.end),
  }
}

export function normalizeSettings(raw: Partial<WakeupSettings> | undefined, base: WakeupSettings = DEFAULT_SETTINGS): WakeupSettings {
  const src = raw ?? {}
  return {
    globalEnabled: typeof src.globalEnabled === 'boolean' ? src.globalEnabled : base.globalEnabled,
    defaultMaxWakeups: clampInt(src.defaultMaxWakeups, base.defaultMaxWakeups, 1, 500),
    minIntervalSec: clampInt(src.minIntervalSec, base.minIntervalSec, 5, 3600),
    maxConsecutiveErrors: clampInt(src.maxConsecutiveErrors, base.maxConsecutiveErrors, 1, 20),
    allowCommandTriggers:
      typeof src.allowCommandTriggers === 'boolean' ? src.allowCommandTriggers : base.allowCommandTriggers,
    commandTriggerTimeoutSec: clampInt(src.commandTriggerTimeoutSec, base.commandTriggerTimeoutSec, 2, 60),
    commandTriggerMinPollSec: clampInt(src.commandTriggerMinPollSec, base.commandTriggerMinPollSec, 5, 3600),
    desktopNotifications:
      typeof src.desktopNotifications === 'boolean' ? src.desktopNotifications : base.desktopNotifications,
    keepAwakeWhileArmed:
      typeof src.keepAwakeWhileArmed === 'boolean' ? src.keepAwakeWhileArmed : base.keepAwakeWhileArmed,
    quietHours: normalizeQuietHours(src.quietHours, base.quietHours ?? DEFAULT_QUIET_HOURS),
    defaultBusyPolicy: normalizeBusyPolicy(src.defaultBusyPolicy, base.defaultBusyPolicy),
    defaultMissedPolicy: normalizeMissedPolicy(src.defaultMissedPolicy, base.defaultMissedPolicy),
    defaultAutonomyLevel: normalizeAutonomyLevel(src.defaultAutonomyLevel, base.defaultAutonomyLevel ?? 'auto_recover'),
    defaultMaxNoProgressStreak: clampInt(src.defaultMaxNoProgressStreak, base.defaultMaxNoProgressStreak ?? 3, 0, 20),
    push: normalizePushConfig(src.push, base.push ?? DEFAULT_PUSH_CONFIG),
  }
}

function trimMetricSeries(
  series: Record<string, readonly MetricPoint[]> | undefined,
): Record<string, readonly MetricPoint[]> | undefined {
  if (!series) return undefined
  let changed = false
  const out: Record<string, readonly MetricPoint[]> = {}
  for (const [k, pts] of Object.entries(series)) {
    if (!Array.isArray(pts) || pts.length === 0) {
      changed = true
      continue
    }
    if (pts.length > MAX_SERIES_POINTS_PER_METRIC) {
      out[k] = pts.slice(-MAX_SERIES_POINTS_PER_METRIC)
      changed = true
    } else {
      out[k] = pts
    }
  }
  return changed ? out : series
}

function trimTaskArrays(task: WakeupTask): WakeupTask {
  const metrics =
    task.metricsHistory.length > MAX_METRICS_PER_TASK
      ? task.metricsHistory.slice(-MAX_METRICS_PER_TASK)
      : task.metricsHistory
  const history =
    task.history.length > MAX_HISTORY_PER_TASK
      ? task.history.slice(-MAX_HISTORY_PER_TASK)
      : task.history
  const metricSeries = trimMetricSeries(task.metricSeries)
  if (metrics === task.metricsHistory && history === task.history && metricSeries === task.metricSeries) return task
  return { ...task, metricsHistory: metrics, history, ...(metricSeries ? { metricSeries } : {}) }
}

export class WakeupStore {
  private readonly dir: string
  private readonly statePath: string
  private readonly settingsPath: string
  private readonly tasks = new Map<string, WakeupTask>()
  private settings: WakeupSettings = { ...DEFAULT_SETTINGS }
  private readonly listeners = new Set<StoreListeners>()

  constructor(storageDir?: string) {
    this.dir = storageDir || defaultStorageDir()
    this.statePath = join(this.dir, 'state.json')
    this.settingsPath = join(this.dir, 'settings.json')
    this.load()
  }

  getStorageDir(): string {
    return this.dir
  }

  subscribe(listener: StoreListeners): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  getSettings(): WakeupSettings {
    return this.settings
  }

  updateSettings(patch: Partial<WakeupSettings>): WakeupSettings {
    const next = normalizeSettings(patch, this.settings)
    this.settings = next
    this.saveSettings()
    for (const listener of this.listeners) {
      listener.onSettingsUpdated?.(next)
    }
    return next
  }

  getTask(taskId: string): WakeupTask | undefined {
    return this.tasks.get(taskId)
  }

  listTasks(filter?: { readonly sessionId?: string; readonly includeTerminal?: boolean }): WakeupTask[] {
    const out: WakeupTask[] = []
    for (const task of this.tasks.values()) {
      if (filter?.sessionId && task.sessionId !== filter.sessionId) continue
      if (filter?.includeTerminal === false && TERMINAL_STATUSES.has(task.status)) continue
      out.push(task)
    }
    out.sort((a, b) => {
      const aActive = !TERMINAL_STATUSES.has(a.status)
      const bActive = !TERMINAL_STATUSES.has(b.status)
      if (aActive !== bActive) return aActive ? -1 : 1
      if (a.nextWakeAt !== null && b.nextWakeAt !== null && a.nextWakeAt !== b.nextWakeAt) {
        return a.nextWakeAt - b.nextWakeAt
      }
      return b.updatedAt - a.updatedAt
    })
    return out
  }

  upsertTask(task: WakeupTask): WakeupTask {
    const trimmed = trimTaskArrays(task)
    this.tasks.set(trimmed.id, trimmed)
    this.pruneArchived()
    this.saveState()
    for (const listener of this.listeners) {
      listener.onTaskUpdated?.(trimmed)
    }
    return trimmed
  }

  deleteTask(taskId: string): boolean {
    if (!this.tasks.has(taskId)) return false
    this.tasks.delete(taskId)
    this.saveState()
    for (const listener of this.listeners) {
      listener.onTaskDeleted?.(taskId)
    }
    return true
  }

  clearTerminalTasks(sessionId?: string): number {
    const toRemove: string[] = []
    for (const task of this.tasks.values()) {
      if (!TERMINAL_STATUSES.has(task.status)) continue
      if (sessionId && task.sessionId !== sessionId) continue
      toRemove.push(task.id)
    }
    if (toRemove.length === 0) return 0
    for (const id of toRemove) {
      this.tasks.delete(id)
    }
    this.saveState()
    for (const id of toRemove) {
      for (const listener of this.listeners) {
        listener.onTaskDeleted?.(id)
      }
    }
    return toRemove.length
  }

  private pruneArchived(): void {
    const archived: WakeupTask[] = []
    for (const task of this.tasks.values()) {
      if (TERMINAL_STATUSES.has(task.status)) archived.push(task)
    }
    if (archived.length <= MAX_ARCHIVED_TASKS) return
    archived.sort((a, b) => a.updatedAt - b.updatedAt)
    const dropCount = archived.length - MAX_ARCHIVED_TASKS
    for (let i = 0; i < dropCount; i += 1) {
      this.tasks.delete(archived[i].id)
    }
  }

  private load(): void {
    if (existsSync(this.settingsPath)) {
      try {
        const raw = JSON.parse(readFileSync(this.settingsPath, 'utf8')) as Partial<WakeupSettings>
        this.settings = normalizeSettings(raw, DEFAULT_SETTINGS)
      } catch {
        this.settings = { ...DEFAULT_SETTINGS }
      }
    }
    if (existsSync(this.statePath)) {
      try {
        const raw = JSON.parse(readFileSync(this.statePath, 'utf8')) as Partial<PersistedState>
        const list = Array.isArray(raw.tasks) ? raw.tasks : []
        for (const item of list) {
          if (item && typeof item.id === 'string' && typeof item.sessionId === 'string') {
            const hydrated: WakeupTask = {
              ...item,
              autonomyLevel: normalizeAutonomyLevel(item.autonomyLevel, 'auto_recover'),
              consecutiveNoProgress:
                typeof item.consecutiveNoProgress === 'number' && Number.isFinite(item.consecutiveNoProgress)
                  ? Math.max(0, Math.trunc(item.consecutiveNoProgress))
                  : 0,
              maxNoProgressStreak:
                typeof item.maxNoProgressStreak === 'number' && Number.isFinite(item.maxNoProgressStreak)
                  ? Math.max(0, Math.trunc(item.maxNoProgressStreak))
                  : DEFAULT_SETTINGS.defaultMaxNoProgressStreak,
            }
            this.tasks.set(hydrated.id, trimTaskArrays(hydrated))
          }
        }
      } catch {
        // Corrupt state file falls back to empty map without crashing host
      }
    }
  }

  private saveState(): void {
    const payload: PersistedState = {
      schemaVersion: STATE_SCHEMA_VERSION,
      updatedAt: Date.now(),
      tasks: [...this.tasks.values()],
    }
    atomicWriteJson(this.statePath, payload)
  }

  private saveSettings(): void {
    atomicWriteJson(this.settingsPath, this.settings)
  }
}

/** Core wakeup scheduler with long-delay slicing, sleep-drift watchdog, recovery, and guardrails. */

import { createHash, randomBytes } from 'node:crypto'
import { nextCronRunMs, parseCron } from '../shared/cron.ts'
import { computeNextDelaySec, formatDurationSec, parseDurationSec, parseIsoMs } from '../shared/time.ts'
import type {
  AutonomyLevel,
  BusyPolicy,
  DependencyPolicy,
  GroupWaitFor,
  MetricPoint,
  MetricSnapshot,
  MissedPolicy,
  ScheduleMode,
  ScheduleTaskInput,
  TaskOutcome,
  TaskProgress,
  TriggerEvidence,
  UpdateTaskInput,
  WakeupHistoryEntry,
  WakeupSettings,
  WakeupTask,
} from '../shared/types.ts'
import type { WakeupStore } from './store.ts'

const DEFAULT_MAX_TIMER_SLICE_MS = 15 * 60 * 1000 // 15m safe slice (well below 32-bit 24.8d limit)
const DEFAULT_DRIFT_WATCHDOG_MS = 15_000
const DEFAULT_MAX_INTERVAL_SEC = 24 * 3600

export interface DeliveryOutcome {
  readonly ok: boolean
  readonly deferred?: boolean
  readonly channel?: 'live_followup' | 'live_steer' | 'live_inject' | 'gateway_prompt'
  readonly detail?: string
  readonly error?: string
}

export interface SchedulerOptions {
  readonly now?: () => number
  readonly maxTimerSliceMs?: number
  readonly driftWatchdogMs?: number
  readonly onWakeupDue?: (task: WakeupTask, evidence: TriggerEvidence) => void | Promise<void>
  readonly onArmedTasksChanged?: (armedTasks: readonly WakeupTask[]) => void
  readonly onTaskCompleted?: (task: WakeupTask) => void
  readonly log?: (level: 'info' | 'warn' | 'error', message: string) => void
}

function makeTaskId(): string {
  return `wk_${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`
}

function makeWebhookToken(): string {
  return randomBytes(16).toString('hex')
}

export function computeObservationFingerprint(
  metrics: Record<string, string | number | boolean | null> | undefined,
  progressPercent?: number,
): string | undefined {
  const hasMetrics = metrics !== undefined && Object.keys(metrics).length > 0
  const hasProgress = typeof progressPercent === 'number' && Number.isFinite(progressPercent)
  if (!hasMetrics && !hasProgress) return undefined
  const sortedEntries = hasMetrics
    ? Object.keys(metrics)
        .sort()
        .map((k) => [k, metrics[k]])
    : []
  const raw = JSON.stringify({
    p: hasProgress ? Math.round(progressPercent * 10) / 10 : null,
    m: sortedEntries,
  })
  return createHash('sha1').update(raw).digest('hex').slice(0, 16)
}

function isUrgentBreakoutEvidence(evidence: TriggerEvidence): boolean {
  if (evidence.kind === 'manual' || evidence.kind === 'stall_detect' || evidence.kind === 'pid_exit') {
    return true
  }
  const text = `${evidence.summary}\n${evidence.detail ?? ''}`
  return /\b(error|exception|traceback|oom|out of memory|failed|fatal|killed|nan|crash)\b/i.test(text)
}

function appendHistory(task: WakeupTask, entry: WakeupHistoryEntry): readonly WakeupHistoryEntry[] {
  return [...task.history, entry]
}

function mergeMetricSeries(
  existing: Record<string, readonly MetricPoint[]> | undefined,
  metrics: Record<string, string | number | boolean | null> | undefined,
  at: number,
): Record<string, readonly MetricPoint[]> | undefined {
  if (!metrics) return existing
  let changed = false
  const next: Record<string, readonly MetricPoint[]> = { ...(existing ?? {}) }
  for (const [key, val] of Object.entries(metrics)) {
    if (typeof val !== 'number' || !Number.isFinite(val)) continue
    const prevList = next[key] ?? []
    const last = prevList[prevList.length - 1]
    if (last && last.value === val && at - last.at < 2000) continue
    next[key] = [...prevList, { at, value: val }]
    changed = true
  }
  return changed ? next : existing
}

function appendMetrics(
  existing: readonly MetricSnapshot[],
  metrics: ScheduleTaskInput['metrics'],
  wakeupIndex: number,
  at: number,
  note?: string,
): readonly MetricSnapshot[] {
  if (!metrics || Object.keys(metrics).length === 0) return existing
  return [
    ...existing,
    {
      at,
      wakeupIndex,
      values: { ...metrics },
      ...(note ? { note } : {}),
    },
  ]
}

export class WakeupScheduler {
  private readonly store: WakeupStore
  private readonly now: () => number
  private readonly maxTimerSliceMs: number
  private readonly driftWatchdogMs: number
  private onWakeupDue?: (task: WakeupTask, evidence: TriggerEvidence) => void | Promise<void>
  private onArmedTasksChanged?: (armedTasks: readonly WakeupTask[]) => void
  private onTaskCompleted?: (task: WakeupTask) => void
  private readonly log: (level: 'info' | 'warn' | 'error', message: string) => void

  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()
  private watchdog: ReturnType<typeof setInterval> | null = null
  private started = false
  private disposed = false
  private prevGlobalEnabled: boolean
  private readonly disposeStoreSub: () => void

  constructor(store: WakeupStore, options: SchedulerOptions = {}) {
    this.store = store
    this.now = options.now ?? (() => Date.now())
    this.maxTimerSliceMs = Math.max(20, options.maxTimerSliceMs ?? DEFAULT_MAX_TIMER_SLICE_MS)
    this.driftWatchdogMs = Math.max(0, options.driftWatchdogMs ?? DEFAULT_DRIFT_WATCHDOG_MS)
    this.onWakeupDue = options.onWakeupDue
    this.onArmedTasksChanged = options.onArmedTasksChanged
    this.onTaskCompleted = options.onTaskCompleted
    this.log = options.log ?? (() => {})
    this.prevGlobalEnabled = store.getSettings().globalEnabled

    this.disposeStoreSub = store.subscribe({
      onSettingsUpdated: (next) => this.handleSettingsChanged(next),
    })
  }

  setHooks(hooks: {
    readonly onWakeupDue?: (task: WakeupTask, evidence: TriggerEvidence) => void | Promise<void>
    readonly onArmedTasksChanged?: (armedTasks: readonly WakeupTask[]) => void
    readonly onTaskCompleted?: (task: WakeupTask) => void
  }): void {
    if (hooks.onWakeupDue !== undefined) this.onWakeupDue = hooks.onWakeupDue
    if (hooks.onArmedTasksChanged !== undefined) this.onArmedTasksChanged = hooks.onArmedTasksChanged
    if (hooks.onTaskCompleted !== undefined) this.onTaskCompleted = hooks.onTaskCompleted
  }

  start(): void {
    if (this.disposed || this.started) return
    this.started = true
    this.recoverPersistedTasks()
    if (this.driftWatchdogMs > 0) {
      this.watchdog = setInterval(() => {
        this.scanDueTasks('drift_watchdog')
      }, this.driftWatchdogMs)
      if (typeof this.watchdog.unref === 'function') {
        this.watchdog.unref()
      }
    }
    this.notifyArmedChanged()
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.started = false
    this.disposeStoreSub()
    if (this.watchdog) {
      clearInterval(this.watchdog)
      this.watchdog = null
    }
    for (const timer of this.timers.values()) {
      clearTimeout(timer)
    }
    this.timers.clear()
  }

  /** Schedule a new wakeup task or relay/renew an existing task by taskId. */
  scheduleTask(input: ScheduleTaskInput): WakeupTask {
    const nowMs = this.now()
    const settings = this.store.getSettings()
    const existing = input.taskId ? this.store.getTask(input.taskId) : undefined

    if (input.taskId && !existing) {
      throw new Error(`未找到要续约的任务: ${input.taskId}`)
    }
    if (existing && (existing.status === 'completed' || existing.status === 'cancelled')) {
      throw new Error(`任务 ${existing.id} 已处于终态 (${existing.status})，请创建新任务`)
    }

    const maxWakeups = Math.max(
      1,
      Math.min(500, Math.trunc(input.maxWakeups ?? existing?.maxWakeups ?? settings.defaultMaxWakeups)),
    )
    const wakeupCount = existing?.wakeupCount ?? 0
    if (wakeupCount >= maxWakeups) {
      throw new Error(`任务 ${existing?.id ?? '(new)'} 已达最大唤醒次数上限 (${wakeupCount}/${maxWakeups})`)
    }

    const deadlineAt =
      input.deadlineAtIso !== undefined
        ? parseIsoMs(input.deadlineAtIso)
        : (existing?.deadlineAt ?? null)
    if (input.deadlineAtIso !== undefined && deadlineAt === null) {
      throw new Error(`无效的 deadlineAtIso 时间戳: ${input.deadlineAtIso}`)
    }
    if (deadlineAt !== null && deadlineAt <= nowMs) {
      throw new Error(`截止时间 deadlineAt 已过 (${new Date(deadlineAt).toISOString()})`)
    }

    const rawCron = typeof input.cronExpr === 'string' && input.cronExpr.trim() ? input.cronExpr.trim() : existing?.cronExpr
    const mode: ScheduleMode = input.mode ?? (input.cronExpr ? 'cron' : existing?.mode ?? 'once')
    let cronExpr: string | undefined
    if (mode === 'cron') {
      if (!rawCron) throw new Error('cron 模式必须提供有效的 cronExpr（如 "0 9 * * *" 或 "@hourly"）')
      cronExpr = parseCron(rawCron).normalized
    }

    const { delaySec, nextWakeAt } =
      mode === 'cron' && cronExpr
        ? this.resolveCronNextWakeTime(nowMs, cronExpr)
        : this.resolveNextWakeTime(nowMs, input, settings, existing)

    if (deadlineAt !== null && nextWakeAt > deadlineAt) {
      throw new Error(
        `下次唤醒时间 (${new Date(nextWakeAt).toISOString()}) 晚于截止时间 (${new Date(deadlineAt).toISOString()})`,
      )
    }

    const backoffFactor =
      typeof input.backoffFactor === 'number' && Number.isFinite(input.backoffFactor) && input.backoffFactor > 1
        ? input.backoffFactor
        : (existing?.backoffFactor ?? 2)
    const maxIntervalSec = Math.max(
      settings.minIntervalSec,
      Math.trunc(input.maxIntervalSec ?? existing?.maxIntervalSec ?? DEFAULT_MAX_INTERVAL_SEC),
    )
    const busyPolicy: BusyPolicy = input.busyPolicy ?? existing?.busyPolicy ?? settings.defaultBusyPolicy
    const missedPolicy: MissedPolicy = input.missedPolicy ?? existing?.missedPolicy ?? settings.defaultMissedPolicy
    const autonomyLevel: AutonomyLevel =
      input.autonomyLevel ?? existing?.autonomyLevel ?? settings.defaultAutonomyLevel ?? 'auto_recover'
    const groupId =
      typeof input.groupId === 'string' && input.groupId.trim()
        ? input.groupId.trim()
        : existing?.groupId
    const groupWaitFor: GroupWaitFor | undefined =
      input.groupWaitFor ?? existing?.groupWaitFor ?? (groupId ? 'any' : undefined)
    const maxNoProgressStreak = Math.max(
      0,
      Math.min(20, Math.trunc(input.maxNoProgressStreak ?? existing?.maxNoProgressStreak ?? settings.defaultMaxNoProgressStreak ?? 3)),
    )

    const nextFingerprint = computeObservationFingerprint(input.metrics, existing?.progress?.percent)
    let consecutiveNoProgress = existing?.consecutiveNoProgress ?? 0
    let lastObservationFingerprint = existing?.lastObservationFingerprint
    if (nextFingerprint !== undefined) {
      if (lastObservationFingerprint !== undefined && lastObservationFingerprint === nextFingerprint) {
        consecutiveNoProgress += 1
      } else {
        consecutiveNoProgress = 0
      }
      lastObservationFingerprint = nextFingerprint
    }

    // Gentle auto-backoff on repeated zero-progress relays (once mode)
    let effectiveDelaySec = delaySec
    let effectiveNextWakeAt = nextWakeAt
    let noProgressNote = ''
    if (
      existing &&
      mode === 'once' &&
      maxNoProgressStreak > 0 &&
      consecutiveNoProgress >= 2 &&
      input.wakeAtIso === undefined
    ) {
      const scaled = Math.min(maxIntervalSec, Math.round(delaySec * 1.5))
      if (scaled > delaySec) {
        effectiveDelaySec = scaled
        effectiveNextWakeAt = nowMs + scaled * 1000
        noProgressNote = `（连续 ${consecutiveNoProgress} 轮无进展，自动降频至 ${formatDurationSec(scaled)}）`
      }
    }

    const title = (input.title ?? existing?.title ?? '').trim()
    const goal = (input.goal ?? existing?.goal ?? title).trim()
    const checkPlan = (input.checkPlan ?? existing?.checkPlan ?? '').trim()
    if (!title) throw new Error('必须提供任务标题 (title)')
    if (!checkPlan) throw new Error('必须提供醒来后的检查计划 (checkPlan)')

    const triggers = input.triggers !== undefined ? [...input.triggers] : (existing?.triggers ?? [])
    const id = existing?.id ?? makeTaskId()

    const rawDeps =
      input.dependsOn !== undefined
        ? [...new Set(input.dependsOn.map((d) => d.trim()).filter(Boolean))]
        : (existing?.dependsOn ? [...existing.dependsOn] : [])
    const dependsOn = rawDeps.length > 0 ? rawDeps : undefined
    const dependencyPolicy: DependencyPolicy | undefined = dependsOn
      ? (input.dependencyPolicy ?? existing?.dependencyPolicy ?? 'all_succeeded')
      : undefined

    if (dependsOn) {
      if (dependsOn.includes(id)) {
        throw new Error(`任务 ${id} 不能依赖自身`)
      }
      if (this.hasDependencyCycle(id, dependsOn)) {
        throw new Error(`检测到循环依赖：任务 ${id} 的 dependsOn 形成了闭环`)
      }
    }

    const depEval = dependsOn ? this.checkDependencyState(dependsOn, dependencyPolicy ?? 'all_succeeded') : 'ready'
    const initialStatus = depEval === 'waiting' ? 'waiting_deps' : 'armed'

    const historyEntry: WakeupHistoryEntry = {
      at: nowMs,
      kind: existing ? 'rescheduled' : 'scheduled',
      summary: existing
        ? `接力续约：${formatDurationSec(effectiveDelaySec)} 后唤醒（第 ${wakeupCount + 1}/${maxWakeups} 轮）${noProgressNote}`
        : initialStatus === 'waiting_deps'
          ? `创建链式守望：等待前置依赖 [${dependsOn?.join(', ')}]（策略 ${dependencyPolicy}）`
          : `创建守望：${formatDurationSec(effectiveDelaySec)} 后唤醒（模式 ${mode}，权限 ${autonomyLevel}，上限 ${maxWakeups} 轮）`,
    }

    const task: WakeupTask = {
      id,
      sessionId: existing?.sessionId ?? input.sessionId,
      title,
      goal: goal || title,
      checkPlan,
      nextActionRules: input.nextActionRules ?? existing?.nextActionRules,
      status: initialStatus,
      mode,
      ...(cronExpr ? { cronExpr } : {}),
      createdAt: existing?.createdAt ?? nowMs,
      updatedAt: nowMs,
      lastScheduledAt: nowMs,
      delaySec: effectiveDelaySec,
      nextWakeAt: initialStatus === 'waiting_deps' ? null : effectiveNextWakeAt,
      backoffFactor,
      maxIntervalSec,
      wakeupCount,
      maxWakeups,
      deadlineAt,
      busyPolicy,
      missedPolicy,
      autonomyLevel,
      ...(groupId ? { groupId, groupWaitFor } : {}),
      ...(dependsOn ? { dependsOn, dependencyPolicy } : {}),
      ...(lastObservationFingerprint ? { lastObservationFingerprint } : {}),
      consecutiveNoProgress,
      maxNoProgressStreak,
      triggers,
      webhookToken: existing?.webhookToken ?? makeWebhookToken(),
      consecutiveErrors: 0,
      humanIntervenedSinceSchedule: false,
      lastTrigger: existing?.lastTrigger,
      ...(input.progressTracker !== undefined
        ? { progressTracker: input.progressTracker }
        : existing?.progressTracker
          ? { progressTracker: existing.progressTracker }
          : {}),
      ...(existing?.progress ? { progress: existing.progress } : {}),
      metricSeries: mergeMetricSeries(existing?.metricSeries, input.metrics, nowMs),
      metricsHistory: appendMetrics(
        existing?.metricsHistory ?? [],
        input.metrics,
        wakeupCount,
        nowMs,
        input.metricsNote,
      ),
      history: existing ? appendHistory(existing, historyEntry) : [historyEntry],
    }

    const saved = this.store.upsertTask(task)
    if (saved.status === 'armed') {
      this.armTimer(saved)
    }
    this.notifyArmedChanged()
    return saved
  }

  updateTask(taskId: string, patch: UpdateTaskInput): WakeupTask {
    const existing = this.store.getTask(taskId)
    if (!existing) throw new Error(`未找到任务: ${taskId}`)
    if (existing.status === 'completed' || existing.status === 'cancelled') {
      throw new Error(`任务 ${taskId} 已结束 (${existing.status})，无法修改`)
    }

    const nowMs = this.now()
    const settings = this.store.getSettings()
    let delaySec = existing.delaySec
    let nextWakeAt = existing.nextWakeAt
    let status = existing.status
    let mode = patch.mode ?? existing.mode
    let cronExpr = existing.cronExpr
    if (patch.cronExpr === null) {
      cronExpr = undefined
      if (mode === 'cron') mode = 'once'
    } else if (typeof patch.cronExpr === 'string' && patch.cronExpr.trim()) {
      cronExpr = parseCron(patch.cronExpr).normalized
      mode = 'cron'
    }

    const hasNewTime =
      patch.delaySec !== undefined ||
      patch.delay !== undefined ||
      patch.wakeAtIso !== undefined ||
      (typeof patch.cronExpr === 'string' && patch.cronExpr.trim().length > 0)
    if (hasNewTime) {
      const resolved =
        mode === 'cron' && cronExpr
          ? this.resolveCronNextWakeTime(nowMs, cronExpr)
          : this.resolveNextWakeTime(nowMs, patch, settings, existing)
      delaySec = resolved.delaySec
      nextWakeAt = resolved.nextWakeAt
      if (status === 'missed' || status === 'tripped' || status === 'waking') {
        status = 'armed'
      }
    }

    let deadlineAt = existing.deadlineAt
    if (patch.deadlineAtIso === null) {
      deadlineAt = null
    } else if (patch.deadlineAtIso !== undefined) {
      const parsed = parseIsoMs(patch.deadlineAtIso)
      if (parsed === null) throw new Error(`无效的 deadlineAtIso: ${patch.deadlineAtIso}`)
      deadlineAt = parsed
    }

    const updated: WakeupTask = {
      ...existing,
      title: patch.title !== undefined ? patch.title.trim() || existing.title : existing.title,
      goal: patch.goal !== undefined ? patch.goal.trim() || existing.goal : existing.goal,
      checkPlan: patch.checkPlan !== undefined ? patch.checkPlan.trim() || existing.checkPlan : existing.checkPlan,
      nextActionRules: patch.nextActionRules !== undefined ? patch.nextActionRules : existing.nextActionRules,
      mode,
      ...(cronExpr ? { cronExpr } : { cronExpr: undefined }),
      backoffFactor:
        typeof patch.backoffFactor === 'number' && patch.backoffFactor > 1
          ? patch.backoffFactor
          : existing.backoffFactor,
      maxIntervalSec:
        typeof patch.maxIntervalSec === 'number' && patch.maxIntervalSec >= settings.minIntervalSec
          ? Math.trunc(patch.maxIntervalSec)
          : existing.maxIntervalSec,
      maxWakeups:
        typeof patch.maxWakeups === 'number' && patch.maxWakeups >= 1
          ? Math.min(500, Math.trunc(patch.maxWakeups))
          : existing.maxWakeups,
      deadlineAt,
      busyPolicy: patch.busyPolicy ?? existing.busyPolicy,
      missedPolicy: patch.missedPolicy ?? existing.missedPolicy,
      autonomyLevel: patch.autonomyLevel ?? existing.autonomyLevel,
      ...(patch.groupId === null
        ? { groupId: undefined, groupWaitFor: undefined }
        : patch.groupId !== undefined && patch.groupId.trim()
          ? { groupId: patch.groupId.trim(), groupWaitFor: patch.groupWaitFor ?? existing.groupWaitFor ?? 'any' }
          : existing.groupId
            ? { groupId: existing.groupId, groupWaitFor: patch.groupWaitFor ?? existing.groupWaitFor }
            : {}),
      maxNoProgressStreak:
        typeof patch.maxNoProgressStreak === 'number'
          ? Math.max(0, Math.min(20, Math.trunc(patch.maxNoProgressStreak)))
          : existing.maxNoProgressStreak,
      triggers: patch.triggers !== undefined ? [...patch.triggers] : existing.triggers,
      ...(patch.progressTracker === null
        ? { progressTracker: undefined }
        : patch.progressTracker !== undefined
          ? { progressTracker: patch.progressTracker }
          : {}),
      delaySec,
      nextWakeAt,
      status,
      updatedAt: nowMs,
      ...(hasNewTime ? { lastScheduledAt: nowMs, consecutiveErrors: 0 } : {}),
      metricSeries: mergeMetricSeries(existing.metricSeries, patch.metrics, nowMs),
      metricsHistory: appendMetrics(
        existing.metricsHistory,
        patch.metrics,
        existing.wakeupCount,
        nowMs,
        patch.metricsNote,
      ),
      history: appendHistory(existing, {
        at: nowMs,
        kind: 'rescheduled',
        summary: hasNewTime ? `更新计划：${formatDurationSec(delaySec)} 后唤醒` : '更新任务配置或指标快照',
      }),
    }

    const saved = this.store.upsertTask(updated)
    if (saved.status === 'armed') {
      this.armTimer(saved)
    } else {
      this.clearTimer(saved.id)
    }
    this.notifyArmedChanged()
    return saved
  }

  pauseTask(taskId: string, reason?: string): WakeupTask {
    const existing = this.store.getTask(taskId)
    if (!existing) throw new Error(`未找到任务: ${taskId}`)
    if (existing.status === 'completed' || existing.status === 'cancelled') {
      throw new Error(`任务 ${taskId} 已结束 (${existing.status})`)
    }
    this.clearTimer(taskId)
    const nowMs = this.now()
    const paused: WakeupTask = {
      ...existing,
      status: 'paused',
      updatedAt: nowMs,
      history: appendHistory(existing, {
        at: nowMs,
        kind: 'paused',
        summary: reason ? `已暂停：${reason}` : '已暂停守望',
      }),
    }
    const saved = this.store.upsertTask(paused)
    this.notifyArmedChanged()
    return saved
  }

  resumeTask(taskId: string, overrideDelaySec?: number): WakeupTask {
    const existing = this.store.getTask(taskId)
    if (!existing) throw new Error(`未找到任务: ${taskId}`)
    if (existing.status === 'completed' || existing.status === 'cancelled') {
      throw new Error(`任务 ${taskId} 已结束 (${existing.status})，无法恢复`)
    }
    const nowMs = this.now()
    const settings = this.store.getSettings()
    let delaySec: number
    let nextWakeAt: number
    if (existing.mode === 'cron' && existing.cronExpr && overrideDelaySec === undefined) {
      const resolved = this.resolveCronNextWakeTime(nowMs, existing.cronExpr)
      delaySec = resolved.delaySec
      nextWakeAt = resolved.nextWakeAt
    } else {
      delaySec = Math.max(settings.minIntervalSec, Math.trunc(overrideDelaySec ?? existing.delaySec))
      nextWakeAt =
        overrideDelaySec !== undefined || existing.nextWakeAt === null || existing.nextWakeAt <= nowMs
          ? nowMs + delaySec * 1000
          : existing.nextWakeAt
    }

    const resumed: WakeupTask = {
      ...existing,
      status: 'armed',
      delaySec,
      nextWakeAt,
      consecutiveErrors: 0,
      updatedAt: nowMs,
      lastScheduledAt: nowMs,
      history: appendHistory(existing, {
        at: nowMs,
        kind: 'resumed',
        summary: `已恢复守望：将在 ${formatDurationSec(Math.ceil((nextWakeAt - nowMs) / 1000))} 后唤醒`,
      }),
    }
    const saved = this.store.upsertTask(resumed)
    this.armTimer(saved)
    this.notifyArmedChanged()
    return saved
  }

  completeTask(
    taskId: string,
    outcome: TaskOutcome,
    summary: string,
    finalMetrics?: Record<string, string | number | boolean | null>,
  ): WakeupTask {
    const existing = this.store.getTask(taskId)
    if (!existing) throw new Error(`未找到任务: ${taskId}`)
    if (existing.status === 'armed') {
      this.clearTimer(taskId)
    }
    const nowMs = this.now()
    const completed: WakeupTask = {
      ...existing,
      status: 'completed',
      nextWakeAt: null,
      outcome,
      outcomeSummary: summary.trim(),
      updatedAt: nowMs,
      metricSeries: mergeMetricSeries(existing.metricSeries, finalMetrics, nowMs),
      metricsHistory: appendMetrics(existing.metricsHistory, finalMetrics, existing.wakeupCount, nowMs, summary),
      history: appendHistory(existing, {
        at: nowMs,
        kind: 'completed',
        summary: `任务结束 (${outcome})：${summary.trim()}`,
      }),
    }
    const saved = this.store.upsertTask(completed)
    this.notifyArmedChanged()
    this.onTaskCompleted?.(saved)
    // If other tasks in the same group were waiting for this one under `groupWaitFor: 'all'`, check barrier now
    if (saved.groupId) {
      this.checkGroupBarrierAfterMemberFinished(saved)
    }
    this.evaluateDependentTasks(saved)
    return saved
  }

  cancelTask(taskId: string, reason?: string): WakeupTask {
    const existing = this.store.getTask(taskId)
    if (!existing) throw new Error(`未找到任务: ${taskId}`)
    this.clearTimer(taskId)
    const nowMs = this.now()
    const cancelled: WakeupTask = {
      ...existing,
      status: 'cancelled',
      nextWakeAt: null,
      updatedAt: nowMs,
      history: appendHistory(existing, {
        at: nowMs,
        kind: 'cancelled',
        summary: reason ? `已取消：${reason}` : '已取消守望',
      }),
    }
    const saved = this.store.upsertTask(cancelled)
    this.notifyArmedChanged()
    this.evaluateDependentTasks(saved)
    return saved
  }

  /** Record zero-token progress and numeric metric series without changing timer state. */
  recordProgressSample(
    taskId: string,
    progress: TaskProgress | undefined,
    numericMetrics: Record<string, number>,
  ): WakeupTask | undefined {
    const existing = this.store.getTask(taskId)
    if (!existing || existing.status !== 'armed') return undefined
    const nowMs = this.now()
    const metricSeries = mergeMetricSeries(existing.metricSeries, numericMetrics, nowMs)
    const updated: WakeupTask = {
      ...existing,
      ...(progress ? { progress } : {}),
      ...(metricSeries ? { metricSeries } : {}),
      updatedAt: nowMs,
    }
    return this.store.upsertTask(updated)
  }

  /** Smoothly adjust nextWakeAt from live ETA estimation (when adaptiveEta is enabled). */
  adjustWakeTimeFromEta(taskId: string, nextWakeAt: number, reason: string): WakeupTask | undefined {
    const existing = this.store.getTask(taskId)
    if (!existing || existing.status !== 'armed') return undefined
    const nowMs = this.now()
    const settings = this.store.getSettings()
    const clampedWakeAt = Math.max(nowMs + settings.minIntervalSec * 1000, Math.round(nextWakeAt))
    if (existing.deadlineAt !== null && clampedWakeAt > existing.deadlineAt) return undefined
    const delaySec = Math.max(settings.minIntervalSec, Math.round((clampedWakeAt - nowMs) / 1000))
    const updated: WakeupTask = {
      ...existing,
      delaySec,
      nextWakeAt: clampedWakeAt,
      updatedAt: nowMs,
      history: appendHistory(existing, {
        at: nowMs,
        kind: 'rescheduled',
        summary: `${reason} -> 调整为 ${formatDurationSec(delaySec)} 后唤醒`,
      }),
    }
    const saved = this.store.upsertTask(updated)
    this.armTimer(saved)
    return saved
  }

  /** Gently snooze an armed task by `extraSec` (e.g. 15s warning click or typing deference). */
  snoozeTask(taskId: string, extraSec: number, reason = '用户延后唤醒'): WakeupTask {
    const existing = this.store.getTask(taskId)
    if (!existing) throw new Error(`未找到任务: ${taskId}`)
    if (existing.status !== 'armed') return existing
    const nowMs = this.now()
    const addSec = Math.max(10, Math.trunc(extraSec))
    const baseMs = Math.max(nowMs, existing.nextWakeAt ?? nowMs)
    const nextWakeAt = baseMs + addSec * 1000
    const updated: WakeupTask = {
      ...existing,
      nextWakeAt,
      updatedAt: nowMs,
      history: appendHistory(existing, {
        at: nowMs,
        kind: 'rescheduled',
        summary: `${reason}（+${formatDurationSec(addSec)}）`,
      }),
    }
    const saved = this.store.upsertTask(updated)
    this.armTimer(saved)
    return saved
  }

  /** Mark that a human user sent a message in the given session while tasks are waiting. */
  markHumanIntervention(sessionId: string): void {
    const nowMs = this.now()
    for (const task of this.store.listTasks({ sessionId, includeTerminal: false })) {
      if (task.status !== 'armed' || task.humanIntervenedSinceSchedule) continue
      this.store.upsertTask({
        ...task,
        humanIntervenedSinceSchedule: true,
        updatedAt: nowMs,
      })
    }
  }

  /** Trigger a task immediately (manual button / /wakeup now). */
  triggerNow(taskId: string, reason = '用户手动立即唤醒'): WakeupTask {
    const existing = this.store.getTask(taskId)
    if (!existing) throw new Error(`未找到任务: ${taskId}`)
    if (existing.status === 'completed' || existing.status === 'cancelled') {
      throw new Error(`任务 ${taskId} 已结束 (${existing.status})`)
    }
    const nowMs = this.now()
    const evidence: TriggerEvidence = {
      kind: 'manual',
      summary: reason,
      matchedAt: nowMs,
    }
    return this.fireTask(existing.id, evidence, { bypassGlobalSwitch: true }) ?? existing
  }

  /** Called by TriggerEngine or Webhook route when a zero-token condition matches early. */
  handleTriggerHit(taskId: string, evidence: TriggerEvidence): WakeupTask | null {
    const existing = this.store.getTask(taskId)
    if (!existing || existing.status !== 'armed') return null
    if (!this.store.getSettings().globalEnabled) {
      this.log('info', `全局开关已关闭，忽略探针触发 ${taskId} (${evidence.kind})`)
      return null
    }
    return this.fireTask(taskId, evidence)
  }

  /** Called by Dispatcher after attempting to deliver the wakeup message to the session. */
  reportDeliveryOutcome(taskId: string, outcome: DeliveryOutcome): WakeupTask | undefined {
    const existing = this.store.getTask(taskId)
    if (!existing) return undefined
    const nowMs = this.now()
    const settings = this.store.getSettings()

    if (outcome.deferred) {
      const deferred = this.store.upsertTask({
        ...existing,
        updatedAt: nowMs,
        history: appendHistory(existing, {
          at: nowMs,
          kind: 'deferred',
          summary: outcome.detail || '会话忙碌，已延后等待空闲投递',
        }),
      })
      return deferred
    }

    if (outcome.ok) {
      const nextCount = existing.wakeupCount + 1
      const deliveredEntry: WakeupHistoryEntry = {
        at: nowMs,
        kind: 'delivered',
        deliveryChannel: outcome.channel,
        triggerKind: existing.lastTrigger?.kind,
        summary: outcome.detail || `已唤醒会话（第 ${nextCount}/${existing.maxWakeups} 轮）`,
      }

      if (existing.mode === 'once') {
        const saved = this.store.upsertTask({
          ...existing,
          status: 'waking',
          wakeupCount: nextCount,
          nextWakeAt: null,
          consecutiveErrors: 0,
          updatedAt: nowMs,
          history: appendHistory(existing, deliveredEntry),
        })
        this.notifyArmedChanged()
        return saved
      }

      if (existing.maxNoProgressStreak > 0 && existing.consecutiveNoProgress >= existing.maxNoProgressStreak) {
        const pausedNoProg = this.store.upsertTask({
          ...existing,
          status: 'paused',
          wakeupCount: nextCount,
          nextWakeAt: null,
          consecutiveErrors: 0,
          outcome: 'needs_human',
          outcomeSummary: `连续 ${existing.consecutiveNoProgress} 轮观测零进展，已自动暂停防空转，等待人工确认`,
          updatedAt: nowMs,
          history: appendHistory(
            { ...existing, history: appendHistory(existing, deliveredEntry) },
            {
              at: nowMs,
              kind: 'paused',
              summary: `连续 ${existing.consecutiveNoProgress}/${existing.maxNoProgressStreak} 轮零进展，自动暂停防空转`,
            },
          ),
        })
        this.notifyArmedChanged()
        this.onTaskCompleted?.(pausedNoProg)
        return pausedNoProg
      }

      // interval / backoff / cron mode: auto-arm next round unless budget/deadline reached
      if (nextCount >= existing.maxWakeups) {
        const finished = this.store.upsertTask({
          ...existing,
          status: 'completed',
          wakeupCount: nextCount,
          nextWakeAt: null,
          consecutiveErrors: 0,
          outcome: 'needs_human',
          outcomeSummary: `已达最大唤醒轮次上限 (${nextCount}/${existing.maxWakeups})，自动停止循环`,
          updatedAt: nowMs,
          history: appendHistory(
            { ...existing, history: appendHistory(existing, deliveredEntry) },
            {
              at: nowMs,
              kind: 'completed',
              summary: `已达最大唤醒轮次上限 (${nextCount}/${existing.maxWakeups})，自动停机`,
            },
          ),
        })
        this.notifyArmedChanged()
        this.onTaskCompleted?.(finished)
        return finished
      }

      let nextDelaySec: number
      let nextWakeAt: number
      if (existing.mode === 'cron' && existing.cronExpr) {
        const resolved = this.resolveCronNextWakeTime(nowMs, existing.cronExpr)
        nextDelaySec = resolved.delaySec
        nextWakeAt = resolved.nextWakeAt
      } else {
        nextDelaySec = computeNextDelaySec({
          mode: existing.mode === 'backoff' ? 'backoff' : 'interval',
          currentDelaySec: existing.delaySec,
          backoffFactor: existing.backoffFactor,
          minIntervalSec: settings.minIntervalSec,
          maxIntervalSec: existing.maxIntervalSec,
        })
        nextWakeAt = nowMs + nextDelaySec * 1000
      }
      if (existing.deadlineAt !== null && nextWakeAt > existing.deadlineAt) {
        const finished = this.store.upsertTask({
          ...existing,
          status: 'completed',
          wakeupCount: nextCount,
          nextWakeAt: null,
          consecutiveErrors: 0,
          outcome: 'needs_human',
          outcomeSummary: '已到达任务总截止时间 (deadlineAt)，自动停止循环',
          updatedAt: nowMs,
          history: appendHistory(
            { ...existing, history: appendHistory(existing, deliveredEntry) },
            {
              at: nowMs,
              kind: 'completed',
              summary: '已超过截止时间，自动停止循环',
            },
          ),
        })
        this.notifyArmedChanged()
        this.onTaskCompleted?.(finished)
        return finished
      }

      const rearmed = this.store.upsertTask({
        ...existing,
        status: 'armed',
        wakeupCount: nextCount,
        delaySec: nextDelaySec,
        nextWakeAt,
        lastScheduledAt: nowMs,
        consecutiveErrors: 0,
        humanIntervenedSinceSchedule: false,
        updatedAt: nowMs,
        history: appendHistory(existing, deliveredEntry),
      })
      this.armTimer(rearmed)
      this.notifyArmedChanged()
      return rearmed
    }

    // Delivery failed -> increment error streak and trip circuit breaker if needed
    const nextErrors = existing.consecutiveErrors + 1
    const failEntry: WakeupHistoryEntry = {
      at: nowMs,
      kind: 'delivery_failed',
      summary: outcome.error || '唤醒投递失败',
      detail: outcome.detail,
    }
    if (nextErrors >= settings.maxConsecutiveErrors) {
      this.clearTimer(existing.id)
      const tripped = this.store.upsertTask({
        ...existing,
        status: 'tripped',
        nextWakeAt: null,
        consecutiveErrors: nextErrors,
        outcome: 'failed',
        outcomeSummary: `连续 ${nextErrors} 次唤醒失败，已自动熔断：${outcome.error || '未知错误'}`,
        updatedAt: nowMs,
        history: appendHistory(
          { ...existing, history: appendHistory(existing, failEntry) },
          {
            at: nowMs,
            kind: 'tripped',
            summary: `连续失败 ${nextErrors}/${settings.maxConsecutiveErrors} 次，触发自动熔断`,
          },
        ),
      })
      this.notifyArmedChanged()
      this.onTaskCompleted?.(tripped)
      this.evaluateDependentTasks(tripped)
      return tripped
    }

    // Retry after bounded backoff (minIntervalSec)
    const retryDelaySec = Math.max(settings.minIntervalSec, 30)
    const retryWakeAt = nowMs + retryDelaySec * 1000
    const retrying = this.store.upsertTask({
      ...existing,
      status: 'armed',
      nextWakeAt: retryWakeAt,
      consecutiveErrors: nextErrors,
      updatedAt: nowMs,
      history: appendHistory(existing, failEntry),
    })
    this.armTimer(retrying)
    this.notifyArmedChanged()
    return retrying
  }

  /** Force a drift scan immediately (useful in tests or OS wake hooks). */
  scanDueTasks(source: 'drift_watchdog' | 'recovery' = 'drift_watchdog'): void {
    if (this.disposed) return
    if (!this.store.getSettings().globalEnabled) return
    const nowMs = this.now()
    const tasks = this.store.listTasks({ includeTerminal: false })
    for (const task of tasks) {
      if (task.status !== 'armed' || task.nextWakeAt === null) continue
      if (task.nextWakeAt <= nowMs) {
        const overdueMs = nowMs - task.nextWakeAt
        if (source === 'recovery' || overdueMs > Math.max(30_000, this.driftWatchdogMs * 2)) {
          this.handleOverdueTask(task, overdueMs)
        } else {
          this.fireTask(task.id, {
            kind: 'timer',
            summary: `定时唤醒到期（设定等待 ${formatDurationSec(task.delaySec)}）`,
            matchedAt: nowMs,
          })
        }
      } else if (!this.timers.has(task.id)) {
        this.armTimer(task)
      }
    }
  }

  private recoverPersistedTasks(): void {
    const nowMs = this.now()
    const enabled = this.store.getSettings().globalEnabled
    const tasks = this.store.listTasks({ includeTerminal: false })
    for (const task of tasks) {
      if (task.status !== 'armed' || task.nextWakeAt === null) continue
      if (!enabled) continue
      if (task.nextWakeAt <= nowMs) {
        this.handleOverdueTask(task, nowMs - task.nextWakeAt)
      } else {
        this.armTimer(task)
      }
    }
  }

  private handleOverdueTask(task: WakeupTask, overdueMs: number): void {
    const nowMs = this.now()
    this.clearTimer(task.id)
    if (task.missedPolicy === 'cancel') {
      const cancelled = this.store.upsertTask({
        ...task,
        status: 'cancelled',
        nextWakeAt: null,
        updatedAt: nowMs,
        history: appendHistory(task, {
          at: nowMs,
          kind: 'cancelled',
          summary: `任务已过期 ${formatDurationSec(overdueMs / 1000)}，按策略 (cancel) 自动取消`,
        }),
      })
      void cancelled
      this.notifyArmedChanged()
      return
    }
    if (task.missedPolicy === 'mark_missed') {
      this.store.upsertTask({
        ...task,
        status: 'missed',
        nextWakeAt: null,
        updatedAt: nowMs,
        history: appendHistory(task, {
          at: nowMs,
          kind: 'missed',
          summary: `任务已过期 ${formatDurationSec(overdueMs / 1000)}，按策略 (mark_missed) 等待用户确认`,
        }),
      })
      this.notifyArmedChanged()
      return
    }
    // Default: fire_once (single merged catch-up wakeup, never burst)
    this.fireTask(task.id, {
      kind: 'overdue_catchup',
      summary: `离线/休眠恢复补发唤醒（逾期 ${formatDurationSec(overdueMs / 1000)}）`,
      matchedAt: nowMs,
      overdueMs,
    })
  }

  private handleSettingsChanged(next: WakeupSettings): void {
    if (next.globalEnabled === this.prevGlobalEnabled) return
    this.prevGlobalEnabled = next.globalEnabled
    if (!next.globalEnabled) {
      for (const timer of this.timers.values()) clearTimeout(timer)
      this.timers.clear()
      this.notifyArmedChanged()
      return
    }
    if (this.started) {
      this.recoverPersistedTasks()
      this.notifyArmedChanged()
    }
  }

  private fireTask(
    taskId: string,
    evidence: TriggerEvidence,
    opts?: { readonly bypassGlobalSwitch?: boolean },
  ): WakeupTask | null {
    if (this.disposed) return null
    if (!opts?.bypassGlobalSwitch && !this.store.getSettings().globalEnabled) return null

    const task = this.store.getTask(taskId)
    if (!task) return null
    if (task.status === 'completed' || task.status === 'cancelled') return null

    this.clearTimer(taskId)
    const nowMs = this.now()

    if (task.wakeupCount >= task.maxWakeups && evidence.kind !== 'manual') {
      const done = this.store.upsertTask({
        ...task,
        status: 'completed',
        nextWakeAt: null,
        outcome: 'needs_human',
        outcomeSummary: `已达最大唤醒轮次上限 (${task.wakeupCount}/${task.maxWakeups})`,
        updatedAt: nowMs,
        history: appendHistory(task, {
          at: nowMs,
          kind: 'completed',
          summary: `触发时已达最大轮次上限 (${task.wakeupCount}/${task.maxWakeups})，停止触发`,
        }),
      })
      this.notifyArmedChanged()
      this.onTaskCompleted?.(done)
      return done
    }

    // Track zero-progress streak when repeating identical trigger evidence across periodic checks
    let nextNoProgress = task.consecutiveNoProgress
    let nextFingerprint = task.lastObservationFingerprint
    if (evidence.kind !== 'timer' && evidence.kind !== 'manual' && evidence.kind !== 'overdue_catchup') {
      const evFp = createHash('sha1')
        .update(`${evidence.kind}|${evidence.summary}|${(evidence.detail ?? '').slice(0, 500)}`)
        .digest('hex')
        .slice(0, 16)
      if (nextFingerprint === evFp) {
        nextNoProgress += 1
      } else {
        nextNoProgress = 0
        nextFingerprint = evFp
      }
    }

    // Group barrier coordination (`groupId` + `groupWaitFor: 'all'`)
    let finalEvidence = evidence
    if (task.groupId && task.groupWaitFor === 'all') {
      const siblings = this.store
        .listTasks({ sessionId: task.sessionId, includeTerminal: true })
        .filter((t) => t.groupId === task.groupId && t.status !== 'cancelled')
      const stillPending = siblings.filter((t) => t.id !== task.id && t.status === 'armed')

      if (stillPending.length > 0 && !isUrgentBreakoutEvidence(evidence)) {
        const waitingTask: WakeupTask = {
          ...task,
          status: 'waiting_group',
          nextWakeAt: null,
          lastTrigger: evidence,
          consecutiveNoProgress: nextNoProgress,
          ...(nextFingerprint ? { lastObservationFingerprint: nextFingerprint } : {}),
          updatedAt: nowMs,
          history: appendHistory(task, {
            at: nowMs,
            kind: 'waiting_group',
            triggerKind: evidence.kind,
            summary: `本任务已就绪（${evidence.summary}），等待同组「${task.groupId}」其余 ${stillPending.length} 个任务汇合`,
          }),
        }
        const savedWait = this.store.upsertTask(waitingTask)
        this.notifyArmedChanged()
        return savedWait
      }

      // Either all siblings are ready OR urgent breakout occurred -> attach full group snapshot and wake once!
      const groupMembers = siblings.map((m) => ({
        id: m.id,
        title: m.title,
        status: m.id === task.id ? 'ready_now' : m.status,
        trigger: m.id === task.id ? evidence.summary : (m.lastTrigger?.summary ?? m.outcomeSummary ?? '运行中'),
        latestMetrics: m.metricsHistory.at(-1)?.values ?? null,
      }))
      const breakout = stillPending.length > 0
      finalEvidence = {
        ...evidence,
        summary: breakout
          ? `任务组「${task.groupId}」发生异常/紧急事件提前止损唤醒：${evidence.summary}`
          : `任务组「${task.groupId}」全部 ${siblings.length} 个成员已汇合就绪，合并唤醒汇总`,
        payload: {
          ...(evidence.payload ?? {}),
          groupBarrier: true,
          groupId: task.groupId,
          groupBreakout: breakout,
          groupMembers,
        },
      }
      // Transition waiting_group siblings into waking as part of this merged wakeup
      for (const m of siblings) {
        if (m.id !== task.id && m.status === 'waiting_group') {
          this.store.upsertTask({
            ...m,
            status: 'waking',
            updatedAt: nowMs,
            history: appendHistory(m, {
              at: nowMs,
              kind: 'fired',
              summary: `随任务组「${task.groupId}」合并唤醒`,
            }),
          })
        }
      }
    }

    const firing: WakeupTask = {
      ...task,
      status: 'waking',
      nextWakeAt: null,
      lastTrigger: finalEvidence,
      consecutiveNoProgress: nextNoProgress,
      ...(nextFingerprint ? { lastObservationFingerprint: nextFingerprint } : {}),
      updatedAt: nowMs,
      history: appendHistory(task, {
        at: nowMs,
        kind: 'fired',
        triggerKind: finalEvidence.kind,
        summary: finalEvidence.summary,
        detail: finalEvidence.detail,
      }),
    }
    const saved = this.store.upsertTask(firing)
    this.notifyArmedChanged()

    if (this.onWakeupDue) {
      Promise.resolve(this.onWakeupDue(saved, finalEvidence)).catch((err) => {
        const message = err instanceof Error ? err.message : String(err)
        this.log('error', `onWakeupDue error for ${taskId}: ${message}`)
        this.reportDeliveryOutcome(taskId, { ok: false, error: message })
      })
    }
    return saved
  }

  private checkGroupBarrierAfterMemberFinished(completedMember: WakeupTask): void {
    const groupId = completedMember.groupId
    if (!groupId) return
    const siblings = this.store
      .listTasks({ sessionId: completedMember.sessionId, includeTerminal: true })
      .filter((t) => t.groupId === groupId && t.status !== 'cancelled')
    const waiting = siblings.filter((t) => t.status === 'waiting_group')
    const armed = siblings.filter((t) => t.status === 'armed')
    if (waiting.length > 0 && armed.length === 0) {
      const lead = waiting[0]
      this.fireTask(lead.id, {
        kind: lead.lastTrigger?.kind ?? 'timer',
        summary: `同组最后一个任务「${completedMember.title}」已完成`,
        matchedAt: this.now(),
      })
    }
  }

  private armTimer(task: WakeupTask): void {
    this.clearTimer(task.id)
    if (this.disposed || task.status !== 'armed' || task.nextWakeAt === null) return
    if (!this.store.getSettings().globalEnabled) return

    const remainingMs = task.nextWakeAt - this.now()
    if (remainingMs <= 0) {
      const overdueMs = -remainingMs
      const timer = setTimeout(() => {
        this.timers.delete(task.id)
        this.fireTask(task.id, {
          kind: overdueMs > 30_000 ? 'overdue_catchup' : 'timer',
          summary:
            overdueMs > 30_000
              ? `恢复补发唤醒（逾期 ${formatDurationSec(overdueMs / 1000)}）`
              : `定时唤醒到期（设定等待 ${formatDurationSec(task.delaySec)}）`,
          matchedAt: this.now(),
          ...(overdueMs > 30_000 ? { overdueMs } : {}),
        })
      }, 0)
      this.timers.set(task.id, timer)
      return
    }

    const sliceMs = Math.min(remainingMs, this.maxTimerSliceMs)
    const timer = setTimeout(() => {
      this.timers.delete(task.id)
      const latest = this.store.getTask(task.id)
      if (!latest || latest.status !== 'armed' || latest.nextWakeAt === null) return
      if (latest.nextWakeAt - this.now() > 50) {
        this.armTimer(latest)
        return
      }
      this.fireTask(latest.id, {
        kind: 'timer',
        summary: `定时唤醒到期（设定等待 ${formatDurationSec(latest.delaySec)}）`,
        matchedAt: this.now(),
      })
    }, sliceMs)
    this.timers.set(task.id, timer)
  }

  private clearTimer(taskId: string): void {
    const existing = this.timers.get(taskId)
    if (existing) {
      clearTimeout(existing)
      this.timers.delete(taskId)
    }
  }

  private notifyArmedChanged(): void {
    if (!this.onArmedTasksChanged) return
    const enabled = this.store.getSettings().globalEnabled
    const armed = enabled
      ? this.store.listTasks({ includeTerminal: false }).filter((t) => t.status === 'armed')
      : []
    this.onArmedTasksChanged(armed)
  }

  private hasDependencyCycle(taskId: string, deps: readonly string[]): boolean {
    const visited = new Set<string>()
    const stack = [...deps]
    while (stack.length > 0) {
      const cur = stack.pop()!
      if (cur === taskId) return true
      if (visited.has(cur)) continue
      visited.add(cur)
      const t = this.store.getTask(cur)
      if (t?.dependsOn) {
        for (const next of t.dependsOn) stack.push(next)
      }
    }
    return false
  }

  private checkDependencyState(
    deps: readonly string[],
    policy: DependencyPolicy,
  ): 'ready' | 'waiting' | 'abort' {
    const resolved = deps.map((id) => this.store.getTask(id))
    const isFailed = (t: WakeupTask | undefined): boolean =>
      Boolean(t && (t.status === 'tripped' || (t.status === 'completed' && t.outcome === 'failed')))
    const isSucceeded = (t: WakeupTask | undefined): boolean =>
      Boolean(t && t.status === 'completed' && t.outcome === 'succeeded')
    const isTerminal = (t: WakeupTask | undefined): boolean =>
      Boolean(t && (t.status === 'completed' || t.status === 'cancelled' || t.status === 'tripped' || t.status === 'missed'))

    if (policy === 'any_failed') {
      if (resolved.some(isFailed)) return 'ready'
      if (resolved.every((t) => isTerminal(t) && !isFailed(t))) return 'abort'
      return 'waiting'
    }

    if (policy === 'all_completed') {
      return resolved.every(isTerminal) ? 'ready' : 'waiting'
    }

    if (resolved.some((t) => t && isTerminal(t) && !isSucceeded(t))) {
      return 'abort'
    }
    return resolved.every(isSucceeded) ? 'ready' : 'waiting'
  }

  private evaluateDependentTasks(finishedTask: WakeupTask): void {
    const waiting = this.store
      .listTasks({ includeTerminal: false })
      .filter((t) => t.status === 'waiting_deps' && t.dependsOn?.includes(finishedTask.id))

    for (const depTask of waiting) {
      if (!depTask.dependsOn || depTask.dependsOn.length === 0) continue
      const policy = depTask.dependencyPolicy ?? 'all_succeeded'
      const state = this.checkDependencyState(depTask.dependsOn, policy)
      if (state === 'waiting') continue

      const nowMs = this.now()
      if (state === 'abort') {
        const reason =
          policy === 'any_failed'
            ? '前置任务均正常结束，无需启动失败补救任务'
            : `前置任务「${finishedTask.title}」(${finishedTask.id}) 未成功 (${finishedTask.status}${finishedTask.outcome ? '/' + finishedTask.outcome : ''})，已自动取消下游任务`
        const cancelled = this.store.upsertTask({
          ...depTask,
          status: 'cancelled',
          nextWakeAt: null,
          updatedAt: nowMs,
          history: appendHistory(depTask, {
            at: nowMs,
            kind: 'cancelled',
            summary: reason,
          }),
        })
        this.notifyArmedChanged()
        this.evaluateDependentTasks(cancelled)
        continue
      }

      const upstreamSummaries = depTask.dependsOn
        .map((id) => {
          const up = this.store.getTask(id)
          if (!up) return `- ${id}: (未找到)`
          return `- [${up.id}] ${up.title}: ${up.status}${up.outcome ? '/' + up.outcome : ''}${up.outcomeSummary ? ` — ${up.outcomeSummary}` : ''}`
        })
        .join('\n')

      const armed = this.store.upsertTask({
        ...depTask,
        status: 'armed',
        nextWakeAt: nowMs,
        updatedAt: nowMs,
        history: appendHistory(depTask, {
          at: nowMs,
          kind: 'resumed',
          summary: `前置依赖 [${depTask.dependsOn.join(', ')}] 已就绪（策略 ${policy}），立即激活唤醒`,
        }),
      })
      this.notifyArmedChanged()
      this.fireTask(armed.id, {
        kind: 'dependency_ready',
        summary: `前置依赖已满足（触发自「${finishedTask.title}」），下游链式任务已自动激活`,
        detail: `前置任务结果汇总：\n${upstreamSummaries}`,
        matchedAt: nowMs,
      })
    }
  }

  private resolveCronNextWakeTime(
    nowMs: number,
    cronExpr: string,
  ): { readonly delaySec: number; readonly nextWakeAt: number } {
    const nextWakeAt = nextCronRunMs(cronExpr, nowMs)
    const delaySec = Math.max(1, Math.round((nextWakeAt - nowMs) / 1000))
    return { delaySec, nextWakeAt }
  }

  private resolveNextWakeTime(
    nowMs: number,
    input: { readonly delaySec?: number; readonly delay?: string; readonly wakeAtIso?: string },
    settings: WakeupSettings,
    existing?: WakeupTask,
  ): { readonly delaySec: number; readonly nextWakeAt: number } {
    if (input.wakeAtIso !== undefined) {
      const targetMs = parseIsoMs(input.wakeAtIso)
      if (targetMs === null) throw new Error(`无效的 wakeAtIso 时间戳: ${input.wakeAtIso}`)
      const diffSec = Math.round((targetMs - nowMs) / 1000)
      if (diffSec < settings.minIntervalSec) {
        throw new Error(
          `唤醒间隔过短（${diffSec}s），低于最小防抖间隔 ${settings.minIntervalSec}s`,
        )
      }
      return { delaySec: diffSec, nextWakeAt: targetMs }
    }

    const parsed =
      input.delaySec !== undefined
        ? parseDurationSec(input.delaySec)
        : input.delay !== undefined
          ? parseDurationSec(input.delay)
          : (existing?.delaySec ?? null)

    if (parsed === null) {
      throw new Error('必须提供有效的等待时间（delaySec、delay 如 "15m"，或 wakeAtIso）')
    }
    if (parsed < settings.minIntervalSec) {
      throw new Error(`唤醒间隔过短（${parsed}s），低于最小防抖间隔 ${settings.minIntervalSec}s`)
    }
    return { delaySec: parsed, nextWakeAt: nowMs + parsed * 1000 }
  }
}

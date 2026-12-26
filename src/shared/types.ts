/** Shared protocol, domain types, and constants for dsh-wakeup. */

export const PLUGIN_ID = 'dsh-wakeup'
export const TAB_KIND = 'wakeup'
export const SOURCE_KIND = 'dsh-wakeup'

export const API_PREFIX = '/api/dsh-wakeup'
export const STATUS_PATH = `${API_PREFIX}/status`
export const TASKS_PATH = `${API_PREFIX}/tasks`
export const SETTINGS_PATH = `${API_PREFIX}/settings`
export const NOTIFY_TEST_PATH = `${API_PREFIX}/notify-test`
export const PAIR_PATH = `${API_PREFIX}/pair`
export const HOOK_PATH = `${API_PREFIX}/hook`
export const HOOK_PREFIX = `${API_PREFIX}/hook/`
export const WS_PATH = `${API_PREFIX}/ws`

export type TaskStatus =
  | 'armed'
  | 'waking'
  | 'waiting_group'
  | 'waiting_deps'
  | 'paused'
  | 'completed'
  | 'cancelled'
  | 'tripped'
  | 'missed'

export type ScheduleMode = 'once' | 'interval' | 'backoff' | 'cron'

export type BusyPolicy = 'defer_until_idle' | 'queue' | 'steer' | 'skip'

export type MissedPolicy = 'fire_once' | 'mark_missed' | 'cancel'

export type AutonomyLevel = 'observe_only' | 'auto_recover' | 'full_auto'

export type GroupWaitFor = 'all' | 'any'

export type DependencyPolicy = 'all_succeeded' | 'all_completed' | 'any_failed'

export type TaskOutcome = 'succeeded' | 'failed' | 'needs_human'

export type TriggerReasonKind =
  | 'timer'
  | 'overdue_catchup'
  | 'manual'
  | 'webhook'
  | 'inbox_signal'
  | 'pid_exit'
  | 'log_pattern'
  | 'file_watch'
  | 'stall_detect'
  | 'command'
  | 'http_poll'
  | 'port_watch'
  | 'dependency_ready'
  | 'remote_action'

export type TriggerSpec =
  | {
      readonly id?: string
      readonly type: 'pid'
      readonly pid: number
      readonly pollIntervalSec?: number
      readonly label?: string
    }
  | {
      readonly id?: string
      readonly type: 'log_pattern'
      readonly path: string
      readonly pattern: string
      readonly flags?: string
      readonly pollIntervalSec?: number
      readonly contextLines?: number
      readonly fromStart?: boolean
      readonly label?: string
    }
  | {
      readonly id?: string
      readonly type: 'file_watch'
      readonly path: string
      readonly condition: 'exists' | 'modified' | 'removed'
      readonly pollIntervalSec?: number
      readonly label?: string
    }
  | {
      readonly id?: string
      readonly type: 'stall_detect'
      readonly path: string
      readonly stallForSec: number
      readonly pollIntervalSec?: number
      readonly label?: string
    }
  | {
      readonly id?: string
      readonly type: 'command'
      readonly command: string
      readonly cwd?: string
      readonly matchPattern?: string
      readonly flags?: string
      readonly triggerOnNonZero?: boolean
      readonly triggerOnZero?: boolean
      readonly pollIntervalSec?: number
      readonly timeoutSec?: number
      readonly label?: string
    }
  | {
      readonly id?: string
      readonly type: 'http_poll'
      readonly url: string
      readonly method?: 'GET' | 'POST' | 'HEAD'
      readonly headers?: Record<string, string>
      readonly body?: string
      readonly statusIn?: readonly number[]
      readonly statusNotIn?: readonly number[]
      readonly matchPattern?: string
      readonly flags?: string
      readonly jsonPath?: string
      readonly triggerOnChange?: boolean
      readonly pollIntervalSec?: number
      readonly timeoutSec?: number
      readonly label?: string
    }
  | {
      readonly id?: string
      readonly type: 'port_watch'
      readonly host?: string
      readonly port: number
      readonly condition: 'open' | 'closed'
      readonly pollIntervalSec?: number
      readonly timeoutSec?: number
      readonly label?: string
    }

export interface TriggerEvidence {
  readonly kind: TriggerReasonKind
  readonly triggerId?: string
  readonly summary: string
  readonly detail?: string
  readonly matchedAt: number
  readonly overdueMs?: number
  readonly payload?: Record<string, unknown>
}

export type MetricValue = string | number | boolean | null

export interface MetricPoint {
  readonly at: number
  readonly value: number
}

export interface ProgressTrackerSpec {
  readonly source: 'log_file' | 'http_poll'
  readonly path?: string
  readonly url?: string
  readonly headers?: Record<string, string>
  /** Regex matching either 1 capture group (percent 0..100) or 2 capture groups (current, total). */
  readonly progressPattern?: string
  /** Optional map of metric name -> regex with 1 numeric capture group, e.g. { loss: "loss=([\\d.eE+-]+)" }. */
  readonly metricPatterns?: Record<string, string>
  readonly pollIntervalSec?: number
  readonly adaptiveEta?: boolean
  readonly label?: string
}

export interface TaskProgress {
  readonly percent: number
  readonly current?: number
  readonly total?: number
  readonly ratePerMin?: number
  readonly etaMs?: number | null
  readonly updatedAt: number
  readonly label?: string
}

export interface MetricSnapshot {
  readonly at: number
  readonly wakeupIndex: number
  readonly values: Record<string, MetricValue>
  readonly note?: string
}

export interface WakeupHistoryEntry {
  readonly at: number
  readonly kind:
    | 'scheduled'
    | 'rescheduled'
    | 'fired'
    | 'waiting_group'
    | 'deferred'
    | 'delivered'
    | 'delivery_failed'
    | 'paused'
    | 'resumed'
    | 'completed'
    | 'cancelled'
    | 'tripped'
    | 'missed'
  readonly summary: string
  readonly triggerKind?: TriggerReasonKind
  readonly deliveryChannel?: 'live_followup' | 'live_steer' | 'live_inject' | 'gateway_prompt'
  readonly detail?: string
}

export interface WakeupTask {
  readonly id: string
  readonly sessionId: string
  readonly title: string
  readonly goal: string
  readonly checkPlan: string
  readonly nextActionRules?: string
  readonly status: TaskStatus
  readonly mode: ScheduleMode
  readonly cronExpr?: string
  readonly createdAt: number
  readonly updatedAt: number
  readonly lastScheduledAt: number
  readonly delaySec: number
  readonly nextWakeAt: number | null
  readonly backoffFactor: number
  readonly maxIntervalSec: number
  readonly wakeupCount: number
  readonly maxWakeups: number
  readonly deadlineAt: number | null
  readonly busyPolicy: BusyPolicy
  readonly missedPolicy: MissedPolicy
  readonly autonomyLevel: AutonomyLevel
  readonly groupId?: string
  readonly groupWaitFor?: GroupWaitFor
  readonly dependsOn?: readonly string[]
  readonly dependencyPolicy?: DependencyPolicy
  readonly lastObservationFingerprint?: string
  readonly consecutiveNoProgress: number
  readonly maxNoProgressStreak: number
  readonly triggers: readonly TriggerSpec[]
  readonly webhookToken: string
  readonly consecutiveErrors: number
  readonly humanIntervenedSinceSchedule: boolean
  readonly lastTrigger?: TriggerEvidence
  readonly outcome?: TaskOutcome
  readonly outcomeSummary?: string
  readonly progressTracker?: ProgressTrackerSpec
  readonly progress?: TaskProgress
  readonly metricSeries?: Record<string, readonly MetricPoint[]>
  readonly metricsHistory: readonly MetricSnapshot[]
  readonly history: readonly WakeupHistoryEntry[]
}

export type PushProvider =
  | 'ntfy'
  | 'wxpusher'
  | 'telegram'
  | 'feishu'
  | 'dingtalk'
  | 'wecom'
  | 'bark'
  | 'pushplus'
  | 'webhook'

export type PairingMode = 'ntfy'

export interface PairingSessionView {
  readonly id: string
  readonly mode: PairingMode
  readonly status: 'waiting' | 'completed' | 'expired' | 'error' | 'cancelled'
  readonly qrText: string
  readonly displayUrl: string
  readonly expiresAt: number
  readonly message: string
  readonly resultProvider?: PushProvider
}

export interface PushChannelCredentials {
  readonly webhookUrl: string
  readonly secretOrToken: string
  readonly chatId: string
}

export interface PushNotificationConfig {
  readonly enabled: boolean
  readonly provider: PushProvider
  readonly webhookUrl: string
  readonly secretOrToken: string
  readonly chatId: string
  readonly profiles?: Partial<Record<PushProvider, PushChannelCredentials>>
  readonly ntfyRemoteControl?: boolean
  readonly ntfyReplyTopic?: string
  readonly ntfyReplySecret?: string
  readonly notifyOnCompleted: boolean
  readonly notifyOnNeedsHuman: boolean
  readonly notifyOnTripped: boolean
  readonly notifyOnWakeup: boolean
}

export const DEFAULT_PUSH_CONFIG: PushNotificationConfig = {
  enabled: false,
  provider: 'ntfy',
  webhookUrl: '',
  secretOrToken: '',
  chatId: '',
  ntfyRemoteControl: true,
  ntfyReplyTopic: '',
  ntfyReplySecret: '',
  notifyOnCompleted: true,
  notifyOnNeedsHuman: true,
  notifyOnTripped: true,
  notifyOnWakeup: false,
}

export interface QuietHoursConfig {
  readonly enabled: boolean
  readonly start: string
  readonly end: string
}

export const DEFAULT_QUIET_HOURS: QuietHoursConfig = {
  enabled: false,
  start: '23:00',
  end: '08:00',
}

export interface WakeupSettings {
  readonly globalEnabled: boolean
  readonly defaultMaxWakeups: number
  readonly minIntervalSec: number
  readonly maxConsecutiveErrors: number
  readonly allowCommandTriggers: boolean
  readonly commandTriggerTimeoutSec: number
  readonly commandTriggerMinPollSec: number
  readonly desktopNotifications: boolean
  readonly keepAwakeWhileArmed: boolean
  readonly quietHours: QuietHoursConfig
  readonly defaultBusyPolicy: BusyPolicy
  readonly defaultMissedPolicy: MissedPolicy
  readonly defaultAutonomyLevel: AutonomyLevel
  readonly defaultMaxNoProgressStreak: number
  readonly push: PushNotificationConfig
}

export const DEFAULT_SETTINGS: WakeupSettings = {
  globalEnabled: true,
  defaultMaxWakeups: 20,
  minIntervalSec: 30,
  maxConsecutiveErrors: 3,
  allowCommandTriggers: true,
  commandTriggerTimeoutSec: 10,
  commandTriggerMinPollSec: 30,
  desktopNotifications: true,
  keepAwakeWhileArmed: true,
  quietHours: DEFAULT_QUIET_HOURS,
  defaultBusyPolicy: 'defer_until_idle',
  defaultMissedPolicy: 'fire_once',
  defaultAutonomyLevel: 'auto_recover',
  defaultMaxNoProgressStreak: 3,
  push: DEFAULT_PUSH_CONFIG,
}

export interface ScheduleTaskInput {
  readonly taskId?: string
  readonly sessionId: string
  readonly title?: string
  readonly goal?: string
  readonly checkPlan?: string
  readonly nextActionRules?: string
  readonly delaySec?: number
  readonly delay?: string
  readonly wakeAtIso?: string
  readonly mode?: ScheduleMode
  readonly cronExpr?: string
  readonly backoffFactor?: number
  readonly maxIntervalSec?: number
  readonly maxWakeups?: number
  readonly deadlineAtIso?: string
  readonly busyPolicy?: BusyPolicy
  readonly missedPolicy?: MissedPolicy
  readonly autonomyLevel?: AutonomyLevel
  readonly groupId?: string
  readonly groupWaitFor?: GroupWaitFor
  readonly dependsOn?: readonly string[]
  readonly dependencyPolicy?: DependencyPolicy
  readonly maxNoProgressStreak?: number
  readonly triggers?: readonly TriggerSpec[]
  readonly progressTracker?: ProgressTrackerSpec
  readonly metrics?: Record<string, MetricValue>
  readonly metricsNote?: string
}

export interface UpdateTaskInput {
  readonly title?: string
  readonly goal?: string
  readonly checkPlan?: string
  readonly nextActionRules?: string
  readonly delaySec?: number
  readonly delay?: string
  readonly wakeAtIso?: string
  readonly mode?: ScheduleMode
  readonly cronExpr?: string | null
  readonly backoffFactor?: number
  readonly maxIntervalSec?: number
  readonly maxWakeups?: number
  readonly deadlineAtIso?: string | null
  readonly busyPolicy?: BusyPolicy
  readonly missedPolicy?: MissedPolicy
  readonly autonomyLevel?: AutonomyLevel
  readonly groupId?: string | null
  readonly groupWaitFor?: GroupWaitFor
  readonly dependsOn?: readonly string[] | null
  readonly dependencyPolicy?: DependencyPolicy
  readonly maxNoProgressStreak?: number
  readonly triggers?: readonly TriggerSpec[]
  readonly progressTracker?: ProgressTrackerSpec | null
  readonly metrics?: Record<string, MetricValue>
  readonly metricsNote?: string
}

export type HostWsMessage =
  | {
      readonly type: 'snapshot'
      readonly tasks: readonly WakeupTask[]
      readonly settings: WakeupSettings
      readonly keepAwakeActive?: boolean
      readonly inQuietHours?: boolean
      readonly remoteControlConnected?: boolean
      readonly inboxDir?: string
      readonly serverNow: number
    }
  | {
      readonly type: 'task_updated'
      readonly task: WakeupTask
      readonly keepAwakeActive?: boolean
      readonly serverNow: number
    }
  | {
      readonly type: 'task_deleted'
      readonly taskId: string
      readonly serverNow: number
    }
  | {
      readonly type: 'settings_updated'
      readonly settings: WakeupSettings
      readonly serverNow: number
    }
  | {
      readonly type: 'pairing_updated'
      readonly pairing: PairingSessionView | null
      readonly serverNow: number
    }
  | {
      readonly type: 'notification'
      readonly taskId: string
      readonly sessionId: string
      readonly title: string
      readonly body: string
      readonly outcome?: TaskOutcome
    }

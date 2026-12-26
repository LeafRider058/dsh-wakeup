/** Five model-facing wakeup_* tools registered on DSH ctx.tools. */

import { join } from 'node:path'
import { formatCountdownMs, formatDurationSec } from '../shared/time.ts'
import {
  HOOK_PATH,
  type AutonomyLevel,
  type BusyPolicy,
  type DependencyPolicy,
  type GroupWaitFor,
  type MetricValue,
  type MissedPolicy,
  type ProgressTrackerSpec,
  type ScheduleMode,
  type TaskOutcome,
  type TriggerSpec,
  type WakeupTask,
} from '../shared/types.ts'
import type { WakeupScheduler } from './scheduler.ts'
import type { WakeupStore } from './store.ts'

export interface ToolRunContextLike {
  readonly signal?: AbortSignal
  readonly sessionId?: string
  readonly agent?: {
    readonly id?: string
    readonly sessionId?: string
    readonly session?: { readonly id?: string }
  }
}

export interface ToolDefinitionLike {
  readonly name: string
  readonly description: string
  readonly parameters: Record<string, unknown>
  readonly output: {
    readonly schema: Record<string, unknown>
    render(args: unknown, value: unknown): Array<{ readonly type: 'text'; readonly text: string }>
  }
  execute(args: unknown, exec: ToolRunContextLike): Promise<unknown>
  presentCall?(args: unknown): {
    readonly card: 'generic'
    readonly title: string
    readonly kind?: 'other'
    readonly rawInput?: unknown
  }
}

export interface ToolRegistryLike {
  register(definition: ToolDefinitionLike): () => void
}

export const WAKEUP_TOOL_NAMES = [
  'wakeup_schedule',
  'wakeup_list',
  'wakeup_update',
  'wakeup_complete',
  'wakeup_cancel',
] as const

function resolveSessionId(exec: ToolRunContextLike | undefined, fallback?: unknown): string {
  const candidates = [
    exec?.sessionId,
    exec?.agent?.session?.id,
    exec?.agent?.sessionId,
    exec?.agent?.id,
    typeof fallback === 'string' ? fallback : undefined,
  ]
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim() !== '') return c.trim()
  }
  return 'default'
}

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

function sanitizeTriggers(raw: unknown): TriggerSpec[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: TriggerSpec[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const type = rec.type
    const id = typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : undefined
    const label = typeof rec.label === 'string' && rec.label.trim() ? rec.label.trim() : undefined
    const pollIntervalSec =
      typeof rec.pollIntervalSec === 'number' && Number.isFinite(rec.pollIntervalSec) && rec.pollIntervalSec > 0
        ? rec.pollIntervalSec
        : undefined

    if (type === 'pid' && typeof rec.pid === 'number' && Number.isInteger(rec.pid) && rec.pid > 0) {
      out.push({ type: 'pid', pid: rec.pid, ...(id ? { id } : {}), ...(label ? { label } : {}), ...(pollIntervalSec ? { pollIntervalSec } : {}) })
    } else if (type === 'log_pattern' && typeof rec.path === 'string' && rec.path.trim() && typeof rec.pattern === 'string' && rec.pattern.trim()) {
      out.push({
        type: 'log_pattern',
        path: rec.path.trim(),
        pattern: rec.pattern,
        ...(typeof rec.flags === 'string' ? { flags: rec.flags } : {}),
        ...(typeof rec.contextLines === 'number' ? { contextLines: rec.contextLines } : {}),
        ...(typeof rec.fromStart === 'boolean' ? { fromStart: rec.fromStart } : {}),
        ...(id ? { id } : {}),
        ...(label ? { label } : {}),
        ...(pollIntervalSec ? { pollIntervalSec } : {}),
      })
    } else if (
      type === 'file_watch' &&
      typeof rec.path === 'string' &&
      rec.path.trim() &&
      (rec.condition === 'exists' || rec.condition === 'modified' || rec.condition === 'removed')
    ) {
      out.push({
        type: 'file_watch',
        path: rec.path.trim(),
        condition: rec.condition,
        ...(id ? { id } : {}),
        ...(label ? { label } : {}),
        ...(pollIntervalSec ? { pollIntervalSec } : {}),
      })
    } else if (
      type === 'stall_detect' &&
      typeof rec.path === 'string' &&
      rec.path.trim() &&
      typeof rec.stallForSec === 'number' &&
      rec.stallForSec > 0
    ) {
      out.push({
        type: 'stall_detect',
        path: rec.path.trim(),
        stallForSec: rec.stallForSec,
        ...(id ? { id } : {}),
        ...(label ? { label } : {}),
        ...(pollIntervalSec ? { pollIntervalSec } : {}),
      })
    } else if (type === 'command' && typeof rec.command === 'string' && rec.command.trim()) {
      out.push({
        type: 'command',
        command: rec.command.trim(),
        ...(typeof rec.cwd === 'string' && rec.cwd.trim() ? { cwd: rec.cwd.trim() } : {}),
        ...(typeof rec.matchPattern === 'string' && rec.matchPattern ? { matchPattern: rec.matchPattern } : {}),
        ...(typeof rec.flags === 'string' ? { flags: rec.flags } : {}),
        ...(typeof rec.triggerOnNonZero === 'boolean' ? { triggerOnNonZero: rec.triggerOnNonZero } : {}),
        ...(typeof rec.triggerOnZero === 'boolean' ? { triggerOnZero: rec.triggerOnZero } : {}),
        ...(typeof rec.timeoutSec === 'number' && rec.timeoutSec > 0 ? { timeoutSec: rec.timeoutSec } : {}),
        ...(id ? { id } : {}),
        ...(label ? { label } : {}),
        ...(pollIntervalSec ? { pollIntervalSec } : {}),
      })
    } else if (type === 'http_poll' && typeof rec.url === 'string' && rec.url.trim()) {
      const headers: Record<string, string> = {}
      if (rec.headers && typeof rec.headers === 'object' && !Array.isArray(rec.headers)) {
        for (const [k, v] of Object.entries(rec.headers as Record<string, unknown>)) {
          if (typeof v === 'string') headers[k] = v
        }
      }
      const statusIn = Array.isArray(rec.statusIn)
        ? rec.statusIn.filter((n): n is number => typeof n === 'number' && Number.isInteger(n))
        : undefined
      const statusNotIn = Array.isArray(rec.statusNotIn)
        ? rec.statusNotIn.filter((n): n is number => typeof n === 'number' && Number.isInteger(n))
        : undefined
      out.push({
        type: 'http_poll',
        url: rec.url.trim(),
        ...(rec.method === 'GET' || rec.method === 'POST' || rec.method === 'HEAD' ? { method: rec.method } : {}),
        ...(Object.keys(headers).length > 0 ? { headers } : {}),
        ...(typeof rec.body === 'string' ? { body: rec.body } : {}),
        ...(statusIn && statusIn.length > 0 ? { statusIn } : {}),
        ...(statusNotIn && statusNotIn.length > 0 ? { statusNotIn } : {}),
        ...(typeof rec.matchPattern === 'string' && rec.matchPattern ? { matchPattern: rec.matchPattern } : {}),
        ...(typeof rec.flags === 'string' ? { flags: rec.flags } : {}),
        ...(typeof rec.jsonPath === 'string' && rec.jsonPath.trim() ? { jsonPath: rec.jsonPath.trim() } : {}),
        ...(typeof rec.triggerOnChange === 'boolean' ? { triggerOnChange: rec.triggerOnChange } : {}),
        ...(typeof rec.timeoutSec === 'number' && rec.timeoutSec > 0 ? { timeoutSec: rec.timeoutSec } : {}),
        ...(id ? { id } : {}),
        ...(label ? { label } : {}),
        ...(pollIntervalSec ? { pollIntervalSec } : {}),
      })
    } else if (type === 'port_watch' && typeof rec.port === 'number' && rec.port >= 1 && rec.port <= 65535) {
      const cond = rec.condition === 'closed' ? 'closed' : 'open'
      out.push({
        type: 'port_watch',
        ...(typeof rec.host === 'string' && rec.host.trim() ? { host: rec.host.trim() } : {}),
        port: Math.trunc(rec.port),
        condition: cond,
        ...(typeof rec.timeoutSec === 'number' && rec.timeoutSec > 0 ? { timeoutSec: rec.timeoutSec } : {}),
        ...(id ? { id } : {}),
        ...(label ? { label } : {}),
        ...(pollIntervalSec ? { pollIntervalSec } : {}),
      })
    }
  }
  return out
}

function sanitizeProgressTracker(raw: unknown): ProgressTrackerSpec | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const rec = raw as Record<string, unknown>
  if (rec.source !== 'log_file' && rec.source !== 'http_poll') return undefined
  const metricPatterns: Record<string, string> = {}
  if (rec.metricPatterns && typeof rec.metricPatterns === 'object' && !Array.isArray(rec.metricPatterns)) {
    for (const [k, v] of Object.entries(rec.metricPatterns as Record<string, unknown>)) {
      if (typeof v === 'string' && v.trim()) metricPatterns[k] = v.trim()
    }
  }
  const headers: Record<string, string> = {}
  if (rec.headers && typeof rec.headers === 'object' && !Array.isArray(rec.headers)) {
    for (const [k, v] of Object.entries(rec.headers as Record<string, unknown>)) {
      if (typeof v === 'string') headers[k] = v
    }
  }
  return {
    source: rec.source,
    ...(typeof rec.path === 'string' && rec.path.trim() ? { path: rec.path.trim() } : {}),
    ...(typeof rec.url === 'string' && rec.url.trim() ? { url: rec.url.trim() } : {}),
    ...(Object.keys(headers).length > 0 ? { headers } : {}),
    ...(typeof rec.progressPattern === 'string' && rec.progressPattern.trim()
      ? { progressPattern: rec.progressPattern.trim() }
      : {}),
    ...(Object.keys(metricPatterns).length > 0 ? { metricPatterns } : {}),
    ...(typeof rec.pollIntervalSec === 'number' && rec.pollIntervalSec > 0 ? { pollIntervalSec: rec.pollIntervalSec } : {}),
    ...(typeof rec.adaptiveEta === 'boolean' ? { adaptiveEta: rec.adaptiveEta } : {}),
    ...(typeof rec.label === 'string' && rec.label.trim() ? { label: rec.label.trim() } : {}),
  }
}

function summarizeTask(
  task: WakeupTask,
  nowMs: number,
  webhookBaseUrl?: string,
  inboxDir?: string,
): Record<string, unknown> {
  const webhookPath = `${HOOK_PATH}?taskId=${encodeURIComponent(task.id)}&token=${encodeURIComponent(task.webhookToken)}`
  const webhookUrl = webhookBaseUrl ? `${webhookBaseUrl.replace(/\/$/, '')}${webhookPath}` : webhookPath
  const inboxSignalFile = inboxDir ? join(inboxDir, `${task.id}.${task.webhookToken}.json`) : undefined
  return {
    id: task.id,
    sessionId: task.sessionId,
    title: task.title,
    status: task.status,
    mode: task.mode,
    ...(task.cronExpr ? { cronExpr: task.cronExpr } : {}),
    autonomyLevel: task.autonomyLevel,
    ...(task.groupId ? { groupId: task.groupId, groupWaitFor: task.groupWaitFor ?? 'any' } : {}),
    ...(task.dependsOn && task.dependsOn.length > 0
      ? { dependsOn: task.dependsOn, dependencyPolicy: task.dependencyPolicy ?? 'all_succeeded' }
      : {}),
    consecutiveNoProgress: task.consecutiveNoProgress,
    wakeupCount: task.wakeupCount,
    maxWakeups: task.maxWakeups,
    delaySec: task.delaySec,
    nextWakeAtIso: task.nextWakeAt !== null ? new Date(task.nextWakeAt).toISOString() : null,
    remaining: task.nextWakeAt !== null ? formatCountdownMs(task.nextWakeAt - nowMs) : null,
    triggersCount: task.triggers.length,
    webhookPath,
    webhookUrl,
    ...(inboxSignalFile ? { inboxSignalFile } : {}),
    latestMetrics: task.metricsHistory.at(-1)?.values ?? null,
    outcome: task.outcome ?? null,
    outcomeSummary: task.outcomeSummary ?? null,
  }
}

export function registerWakeupTools(
  registry: ToolRegistryLike,
  deps: {
    readonly store: WakeupStore
    readonly scheduler: WakeupScheduler
    readonly getWebhookBaseUrl?: () => string | undefined
    readonly getInboxDir?: () => string | undefined
    readonly now?: () => number
  },
): () => void {
  const now = deps.now ?? (() => Date.now())
  const disposers: Array<() => void> = []

  const triggerItemSchema = {
    type: 'object',
    properties: {
      id: { type: 'string' },
      type: { type: 'string', enum: ['pid', 'log_pattern', 'file_watch', 'stall_detect', 'command', 'http_poll', 'port_watch'] },
      label: { type: 'string' },
      pollIntervalSec: { type: 'number' },
      pid: { type: 'number' },
      host: { type: 'string' },
      port: { type: 'number' },
      path: { type: 'string' },
      pattern: { type: 'string' },
      flags: { type: 'string' },
      contextLines: { type: 'number' },
      fromStart: { type: 'boolean' },
      condition: { type: 'string', enum: ['exists', 'modified', 'removed', 'open', 'closed'] },
      stallForSec: { type: 'number' },
      command: { type: 'string' },
      cwd: { type: 'string' },
      matchPattern: { type: 'string' },
      triggerOnNonZero: { type: 'boolean' },
      triggerOnZero: { type: 'boolean' },
      timeoutSec: { type: 'number' },
      url: { type: 'string' },
      method: { type: 'string', enum: ['GET', 'POST', 'HEAD'] },
      headers: { type: 'object' },
      body: { type: 'string' },
      statusIn: { type: 'array', items: { type: 'number' } },
      statusNotIn: { type: 'array', items: { type: 'number' } },
      jsonPath: { type: 'string' },
      triggerOnChange: { type: 'boolean' },
    },
    required: ['type'],
  }

  // 1. wakeup_schedule
  disposers.push(
    registry.register({
      name: 'wakeup_schedule',
      description:
        '为任意需要异步等待或周期跟进的任务（如构建/CI、文件下载、接口巡检、数据处理、定时提醒、后台训练等）预约自动唤醒；支持传入已有 taskId 续约，支持标准 Cron 表达式，也支持挂载 pid/log_pattern/file_watch/stall_detect/command/http_poll 零 Token 哨兵探针提前唤醒并返回本地 Webhook 地址。',
      parameters: {
        type: 'object',
        properties: {
          taskId: { type: 'string', description: '续约已有守望任务时传入原 taskId，保留历史状态快照与计数' },
          title: { type: 'string', description: '任务简短标题（新建时必填）' },
          goal: { type: 'string', description: '任务最终目标与完成标准（防上下文压缩遗忘）' },
          checkPlan: { type: 'string', description: '醒来后具体如何检查状态（如查哪份日志、调哪个接口或跑哪条命令）' },
          nextActionRules: { type: 'string', description: '醒来后的下一步决策分支规则（如异常重试/完成后汇总通知）' },
          delay: { type: 'string', description: '等待时长字符串，如 "2m"、"15m"、"1h30m"（与 delaySec/wakeAtIso/cronExpr 四选一）' },
          delaySec: { type: 'number', description: '等待秒数（与 delay/wakeAtIso/cronExpr 四选一）' },
          wakeAtIso: { type: 'string', description: '精确唤醒时间 ISO-8601 字符串' },
          cronExpr: { type: 'string', description: '标准 5 段 Cron 表达式（如 "0 9 * * 1-5"、"*/30 * * * *"）或 @hourly/@daily/@weekly/@weekdays' },
          mode: { type: 'string', enum: ['once', 'interval', 'backoff', 'cron'], description: '默认 once（单次自适应接力）；传 cronExpr 时自动设为 cron' },
          backoffFactor: { type: 'number', description: 'backoff 模式递增倍率，默认 2' },
          maxIntervalSec: { type: 'number', description: '周期/退避模式最大间隔秒数，默认 86400' },
          maxWakeups: { type: 'number', description: '最大唤醒轮次预算（默认读取全局配置 20）' },
          deadlineAtIso: { type: 'string', description: '任务总截止时间 ISO-8601，超时停止续约' },
          busyPolicy: { type: 'string', enum: ['defer_until_idle', 'queue', 'steer', 'skip'], description: '到期时会话正忙的礼让策略，默认 defer_until_idle' },
          missedPolicy: { type: 'string', enum: ['fire_once', 'mark_missed', 'cancel'], description: '离线/休眠逾期后的补发策略，默认 fire_once' },
          autonomyLevel: {
            type: 'string',
            enum: ['observe_only', 'auto_recover', 'full_auto'],
            description: '醒来行动权限档位：observe_only 只读汇报 | auto_recover 按规则受控自愈（默认） | full_auto 全自主推进下一步',
          },
          groupId: { type: 'string', description: '可选任务组 ID，将多个并行守望归为一组' },
          groupWaitFor: {
            type: 'string',
            enum: ['all', 'any'],
            description: '分组汇合策略：all 表示同组全部成员就绪后合并唤醒一次（异常/卡死仍立即止损）；any 表示各自独立唤醒',
          },
          dependsOn: {
            type: 'array',
            items: { type: 'string' },
            description: '可选前置依赖任务 ID 列表（DAG 链式编排），依赖未满足前处于 waiting_deps 状态',
          },
          dependencyPolicy: {
            type: 'string',
            enum: ['all_succeeded', 'all_completed', 'any_failed'],
            description: '依赖触发策略：all_succeeded 前置全部成功激活（默认）| all_completed 前置全部终态激活 | any_failed 任一失败/熔断时激活补救',
          },
          maxNoProgressStreak: { type: 'number', description: '连续零进展自动保护阈值（0 关闭，默认读取全局配置 3）' },
          triggers: { type: 'array', items: triggerItemSchema, description: '可选的零 Token 哨兵探针列表，条件命中时不等倒计时提前唤醒' },
          progressTracker: {
            type: 'object',
            description: '可选的零 Token 进度条/趋势图与动态 ETA 采集器（从日志或 HTTP 响应提取百分比、步数和数值曲线）',
            properties: {
              source: { type: 'string', enum: ['log_file', 'http_poll'] },
              path: { type: 'string' },
              url: { type: 'string' },
              progressPattern: { type: 'string', description: '1 个捕获组表示百分比，2 个捕获组表示 current/total' },
              metricPatterns: { type: 'object', description: '数值指标名到正则(1个捕获组)的映射' },
              pollIntervalSec: { type: 'number' },
              adaptiveEta: { type: 'boolean', description: '是否根据实时速率自动纠偏下次唤醒时间' },
              label: { type: 'string' },
            },
            required: ['source'],
          },
          metrics: { type: 'object', description: '当前已观测到的关键进度或数值字典（如 { progress: 45, status: "building" }）' },
          metricsNote: { type: 'string', description: '本次状态记录的简短备注' },
        },
      },
      output: {
        schema: { type: 'object' },
        render: (_args, value) => {
          const rec = value as { ok?: boolean; error?: string; task?: Record<string, unknown> }
          if (!rec?.ok || !rec.task) {
            return [{ type: 'text', text: `预约唤醒失败：${rec?.error || '未知错误'}` }]
          }
          const t = rec.task
          const lines = [
            `已预约唤醒任务「${String(t.title)}」(${String(t.id)})`,
            `- 状态：${String(t.status)} | 模式：${String(t.mode)} | 轮次：${String(t.wakeupCount)}/${String(t.maxWakeups)}`,
            `- 下次唤醒：${String(t.nextWakeAtIso)}（等待 ${formatDurationSec(Number(t.delaySec) || 0)}）`,
            `- 已挂载哨兵探针：${String(t.triggersCount)} 个`,
            ...(t.inboxSignalFile
              ? [`- 本地零端口信号触发文件：写入 JSON 到 ${String(t.inboxSignalFile)} 即可毫秒级提前唤醒`]
              : [`- 本地提前唤醒端点：POST ${String(t.webhookUrl)}`]),
            '现在可以结束当前回合释放上下文，到期或探针命中时会自动唤醒本会话。',
          ]
          return [{ type: 'text', text: lines.join('\n') }]
        },
      },
      presentCall: (args) => {
        const rec = (args ?? {}) as Record<string, unknown>
        const label = typeof rec.title === 'string' && rec.title.trim() ? rec.title.trim() : String(rec.taskId || '长任务守望')
        const when =
          typeof rec.cronExpr === 'string' && rec.cronExpr.trim()
            ? `cron ${rec.cronExpr.trim()}`
            : typeof rec.delay === 'string'
              ? rec.delay
              : typeof rec.delaySec === 'number'
                ? formatDurationSec(rec.delaySec)
                : typeof rec.wakeAtIso === 'string'
                  ? rec.wakeAtIso
                  : '续约'
        return {
          card: 'generic',
          title: `预约唤醒：${label} (${when})`,
          kind: 'other',
          rawInput: args,
        }
      },
      execute: async (rawArgs, exec) => {
        try {
          const a = (rawArgs ?? {}) as Record<string, unknown>
          const sessionId = resolveSessionId(exec, a.sessionId)
          const task = deps.scheduler.scheduleTask({
            sessionId,
            ...(typeof a.taskId === 'string' && a.taskId.trim() ? { taskId: a.taskId.trim() } : {}),
            ...(typeof a.title === 'string' ? { title: a.title } : {}),
            ...(typeof a.goal === 'string' ? { goal: a.goal } : {}),
            ...(typeof a.checkPlan === 'string' ? { checkPlan: a.checkPlan } : {}),
            ...(typeof a.nextActionRules === 'string' ? { nextActionRules: a.nextActionRules } : {}),
            ...(typeof a.delay === 'string' ? { delay: a.delay } : {}),
            ...(typeof a.delaySec === 'number' ? { delaySec: a.delaySec } : {}),
            ...(typeof a.wakeAtIso === 'string' ? { wakeAtIso: a.wakeAtIso } : {}),
            ...(typeof a.cronExpr === 'string' ? { cronExpr: a.cronExpr } : {}),
            ...(typeof a.mode === 'string' ? { mode: a.mode as ScheduleMode } : {}),
            ...(typeof a.backoffFactor === 'number' ? { backoffFactor: a.backoffFactor } : {}),
            ...(typeof a.maxIntervalSec === 'number' ? { maxIntervalSec: a.maxIntervalSec } : {}),
            ...(typeof a.maxWakeups === 'number' ? { maxWakeups: a.maxWakeups } : {}),
            ...(typeof a.deadlineAtIso === 'string' ? { deadlineAtIso: a.deadlineAtIso } : {}),
            ...(typeof a.busyPolicy === 'string' ? { busyPolicy: a.busyPolicy as BusyPolicy } : {}),
            ...(typeof a.missedPolicy === 'string' ? { missedPolicy: a.missedPolicy as MissedPolicy } : {}),
            ...(a.autonomyLevel === 'observe_only' || a.autonomyLevel === 'auto_recover' || a.autonomyLevel === 'full_auto'
              ? { autonomyLevel: a.autonomyLevel as AutonomyLevel }
              : {}),
            ...(typeof a.groupId === 'string' && a.groupId.trim() ? { groupId: a.groupId.trim() } : {}),
            ...(a.groupWaitFor === 'all' || a.groupWaitFor === 'any' ? { groupWaitFor: a.groupWaitFor as GroupWaitFor } : {}),
            ...(Array.isArray(a.dependsOn)
              ? { dependsOn: a.dependsOn.filter((x): x is string => typeof x === 'string' && x.trim().length > 0) }
              : {}),
            ...(a.dependencyPolicy === 'all_succeeded' ||
            a.dependencyPolicy === 'all_completed' ||
            a.dependencyPolicy === 'any_failed'
              ? { dependencyPolicy: a.dependencyPolicy as DependencyPolicy }
              : {}),
            ...(typeof a.maxNoProgressStreak === 'number' ? { maxNoProgressStreak: a.maxNoProgressStreak } : {}),
            ...(a.triggers !== undefined ? { triggers: sanitizeTriggers(a.triggers) } : {}),
            ...(a.progressTracker !== undefined ? { progressTracker: sanitizeProgressTracker(a.progressTracker) } : {}),
            ...(a.metrics !== undefined ? { metrics: sanitizeMetrics(a.metrics) } : {}),
            ...(typeof a.metricsNote === 'string' ? { metricsNote: a.metricsNote } : {}),
          })
          return { ok: true, task: summarizeTask(task, now(), deps.getWebhookBaseUrl?.(), deps.getInboxDir?.()) }
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) }
        }
      },
    }),
  )

  // 2. wakeup_list
  disposers.push(
    registry.register({
      name: 'wakeup_list',
      description: '列出当前会话或全局的定时唤醒守望任务、剩余倒计时、探针配置和最近观测指标。',
      parameters: {
        type: 'object',
        properties: {
          scope: { type: 'string', enum: ['session', 'all'], description: '默认 session（仅当前会话）' },
          includeCompleted: { type: 'boolean', description: '是否包含已完成/已取消/已熔断任务，默认 false' },
        },
      },
      output: {
        schema: { type: 'object' },
        render: (_args, value) => {
          const rec = value as { ok?: boolean; globalEnabled?: boolean; tasks?: Array<Record<string, unknown>> }
          const tasks = rec?.tasks ?? []
          if (tasks.length === 0) {
            return [{ type: 'text', text: `当前没有匹配的守望任务（全局总开关：${rec?.globalEnabled ? '开启' : '已暂停'}）。` }]
          }
          const lines = [`守望任务共 ${tasks.length} 个（全局总开关：${rec?.globalEnabled ? '开启' : '已暂停'}）：`]
          for (const t of tasks) {
            const rem = t.remaining ? `剩余 ${String(t.remaining)}` : String(t.status)
            lines.push(
              `- [${String(t.id)}] ${String(t.title)} | ${String(t.status)} | ${rem} | 轮次 ${String(t.wakeupCount)}/${String(t.maxWakeups)} | 探针 ${String(t.triggersCount)}`,
            )
          }
          return [{ type: 'text', text: lines.join('\n') }]
        },
      },
      presentCall: () => ({
        card: 'generic',
        title: '查看守望唤醒任务列表',
        kind: 'other',
      }),
      execute: async (rawArgs, exec) => {
        const a = (rawArgs ?? {}) as Record<string, unknown>
        const scope = a.scope === 'all' ? 'all' : 'session'
        const includeTerminal = a.includeCompleted === true
        const sessionId = scope === 'session' ? resolveSessionId(exec) : undefined
        const tasks = deps.store
          .listTasks({ sessionId, includeTerminal })
          .map((t) => summarizeTask(t, now(), deps.getWebhookBaseUrl?.()))
        return {
          ok: true,
          globalEnabled: deps.store.getSettings().globalEnabled,
          tasks,
        }
      },
    }),
  )

  // 3. wakeup_update
  disposers.push(
    registry.register({
      name: 'wakeup_update',
      description: '修改已存在的守望任务（重新排期、暂停、恢复、更新检查计划/探针或追加指标快照）。',
      parameters: {
        type: 'object',
        properties: {
          taskId: { type: 'string', description: '目标任务 ID' },
          action: { type: 'string', enum: ['update', 'reschedule', 'pause', 'resume'], description: '默认 update' },
          delay: { type: 'string' },
          delaySec: { type: 'number' },
          wakeAtIso: { type: 'string' },
          cronExpr: { type: 'string' },
          title: { type: 'string' },
          goal: { type: 'string' },
          checkPlan: { type: 'string' },
          nextActionRules: { type: 'string' },
          autonomyLevel: { type: 'string', enum: ['observe_only', 'auto_recover', 'full_auto'] },
          groupId: { type: 'string' },
          groupWaitFor: { type: 'string', enum: ['all', 'any'] },
          maxNoProgressStreak: { type: 'number' },
          triggers: { type: 'array', items: triggerItemSchema },
          metrics: { type: 'object' },
          metricsNote: { type: 'string' },
          reason: { type: 'string' },
        },
        required: ['taskId'],
      },
      output: {
        schema: { type: 'object' },
        render: (_args, value) => {
          const rec = value as { ok?: boolean; error?: string; task?: Record<string, unknown> }
          if (!rec?.ok || !rec.task) {
            return [{ type: 'text', text: `更新守望任务失败：${rec?.error || '未知错误'}` }]
          }
          const t = rec.task
          return [
            {
              type: 'text',
              text: `已更新任务「${String(t.title)}」(${String(t.id)}) -> 状态：${String(t.status)}${t.nextWakeAtIso ? `，下次唤醒：${String(t.nextWakeAtIso)}` : ''}`,
            },
          ]
        },
      },
      presentCall: (args) => {
        const a = (args ?? {}) as Record<string, unknown>
        return {
          card: 'generic',
          title: `更新守望任务 ${String(a.taskId || '')} (${String(a.action || 'update')})`,
          kind: 'other',
          rawInput: args,
        }
      },
      execute: async (rawArgs) => {
        try {
          const a = (rawArgs ?? {}) as Record<string, unknown>
          const taskId = typeof a.taskId === 'string' ? a.taskId.trim() : ''
          if (!taskId) throw new Error('必须提供 taskId')
          const action = typeof a.action === 'string' ? a.action : 'update'
          let task: WakeupTask
          if (action === 'pause') {
            task = deps.scheduler.pauseTask(taskId, typeof a.reason === 'string' ? a.reason : undefined)
          } else if (action === 'resume') {
            task = deps.scheduler.resumeTask(taskId, typeof a.delaySec === 'number' ? a.delaySec : undefined)
          } else {
            task = deps.scheduler.updateTask(taskId, {
              ...(typeof a.title === 'string' ? { title: a.title } : {}),
              ...(typeof a.goal === 'string' ? { goal: a.goal } : {}),
              ...(typeof a.checkPlan === 'string' ? { checkPlan: a.checkPlan } : {}),
              ...(typeof a.nextActionRules === 'string' ? { nextActionRules: a.nextActionRules } : {}),
              ...(a.autonomyLevel === 'observe_only' || a.autonomyLevel === 'auto_recover' || a.autonomyLevel === 'full_auto'
                ? { autonomyLevel: a.autonomyLevel as AutonomyLevel }
                : {}),
              ...(typeof a.groupId === 'string' ? { groupId: a.groupId.trim() || null } : {}),
              ...(a.groupWaitFor === 'all' || a.groupWaitFor === 'any' ? { groupWaitFor: a.groupWaitFor as GroupWaitFor } : {}),
              ...(typeof a.maxNoProgressStreak === 'number' ? { maxNoProgressStreak: a.maxNoProgressStreak } : {}),
              ...(typeof a.delay === 'string' ? { delay: a.delay } : {}),
              ...(typeof a.delaySec === 'number' ? { delaySec: a.delaySec } : {}),
              ...(typeof a.wakeAtIso === 'string' ? { wakeAtIso: a.wakeAtIso } : {}),
              ...(typeof a.cronExpr === 'string' ? { cronExpr: a.cronExpr } : {}),
              ...(a.triggers !== undefined ? { triggers: sanitizeTriggers(a.triggers) } : {}),
              ...(a.progressTracker === null
                ? { progressTracker: null }
                : a.progressTracker !== undefined
                  ? { progressTracker: sanitizeProgressTracker(a.progressTracker) }
                  : {}),
              ...(a.metrics !== undefined ? { metrics: sanitizeMetrics(a.metrics) } : {}),
              ...(typeof a.metricsNote === 'string' ? { metricsNote: a.metricsNote } : {}),
            })
          }
          return { ok: true, task: summarizeTask(task, now(), deps.getWebhookBaseUrl?.()) }
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) }
        }
      },
    }),
  )

  // 4. wakeup_complete
  disposers.push(
    registry.register({
      name: 'wakeup_complete',
      description: '终结长任务守望并记录最终结论与指标，同时在配置开启时向用户触发完成提醒。',
      parameters: {
        type: 'object',
        properties: {
          taskId: { type: 'string', description: '目标任务 ID' },
          outcome: { type: 'string', enum: ['succeeded', 'failed', 'needs_human'], description: '最终状态' },
          summary: { type: 'string', description: '清晰的最终结果总结与建议' },
          finalMetrics: { type: 'object', description: '可选的最终指标快照' },
        },
        required: ['taskId', 'outcome', 'summary'],
      },
      output: {
        schema: { type: 'object' },
        render: (_args, value) => {
          const rec = value as { ok?: boolean; error?: string; task?: Record<string, unknown> }
          if (!rec?.ok || !rec.task) {
            return [{ type: 'text', text: `结束守望任务失败：${rec?.error || '未知错误'}` }]
          }
          return [
            {
              type: 'text',
              text: `守望任务「${String(rec.task.title)}」(${String(rec.task.id)}) 已结束 (${String(rec.task.outcome)})：${String(rec.task.outcomeSummary)}`,
            },
          ]
        },
      },
      presentCall: (args) => {
        const a = (args ?? {}) as Record<string, unknown>
        return {
          card: 'generic',
          title: `完成守望任务 ${String(a.taskId || '')} (${String(a.outcome || 'succeeded')})`,
          kind: 'other',
          rawInput: args,
        }
      },
      execute: async (rawArgs) => {
        try {
          const a = (rawArgs ?? {}) as Record<string, unknown>
          const taskId = typeof a.taskId === 'string' ? a.taskId.trim() : ''
          const outcome = a.outcome
          const summary = typeof a.summary === 'string' ? a.summary.trim() : ''
          if (!taskId) throw new Error('必须提供 taskId')
          if (outcome !== 'succeeded' && outcome !== 'failed' && outcome !== 'needs_human') {
            throw new Error('outcome 必须是 succeeded / failed / needs_human')
          }
          if (!summary) throw new Error('必须提供非空 summary')
          const task = deps.scheduler.completeTask(
            taskId,
            outcome as TaskOutcome,
            summary,
            sanitizeMetrics(a.finalMetrics),
          )
          return { ok: true, task: summarizeTask(task, now(), deps.getWebhookBaseUrl?.()) }
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) }
        }
      },
    }),
  )

  // 5. wakeup_cancel
  disposers.push(
    registry.register({
      name: 'wakeup_cancel',
      description: '取消指定的定时唤醒守望任务并清理其关联的全部后台哨兵探针。',
      parameters: {
        type: 'object',
        properties: {
          taskId: { type: 'string', description: '目标任务 ID' },
          reason: { type: 'string', description: '取消原因' },
        },
        required: ['taskId'],
      },
      output: {
        schema: { type: 'object' },
        render: (_args, value) => {
          const rec = value as { ok?: boolean; error?: string; task?: Record<string, unknown> }
          if (!rec?.ok || !rec.task) {
            return [{ type: 'text', text: `取消守望任务失败：${rec?.error || '未知错误'}` }]
          }
          return [{ type: 'text', text: `已取消守望任务「${String(rec.task.title)}」(${String(rec.task.id)})。` }]
        },
      },
      presentCall: (args) => {
        const a = (args ?? {}) as Record<string, unknown>
        return {
          card: 'generic',
          title: `取消守望任务 ${String(a.taskId || '')}`,
          kind: 'other',
          rawInput: args,
        }
      },
      execute: async (rawArgs) => {
        try {
          const a = (rawArgs ?? {}) as Record<string, unknown>
          const taskId = typeof a.taskId === 'string' ? a.taskId.trim() : ''
          if (!taskId) throw new Error('必须提供 taskId')
          const task = deps.scheduler.cancelTask(taskId, typeof a.reason === 'string' ? a.reason : undefined)
          return { ok: true, task: summarizeTask(task, now(), deps.getWebhookBaseUrl?.()) }
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) }
        }
      },
    }),
  )

  return () => {
    for (const dispose of disposers) {
      try {
        dispose()
      } catch {
        // ignore
      }
    }
  }
}

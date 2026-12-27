/** Dual-channel wakeup dispatcher: live agent followup/steer/inject + cold-session typertGateway fallback. */

import { createHash } from 'node:crypto'
import { formatDurationSec } from '../shared/time.ts'
import { SOURCE_KIND, type MetricSnapshot, type TriggerEvidence, type WakeupTask } from '../shared/types.ts'
import type { DeliveryOutcome, WakeupScheduler } from './scheduler.ts'

export interface AgentInboxLike {
  readonly hasPending?: boolean | (() => boolean)
  readonly nextTurn?: readonly unknown[]
  readonly nextStep?: readonly unknown[]
  readonly size?: number
  readonly length?: number
}

export interface SessionHeaderLike {
  readonly id?: string
  readonly origin?: string
  readonly cwd?: string
}

export interface SessionLike {
  readonly id?: string
  readonly header?: SessionHeaderLike
}

export interface AgentLike {
  readonly id?: string
  readonly status?: string
  readonly inbox?: AgentInboxLike
  readonly session?: SessionLike
  followup?(message: unknown): void
  steer?(message: unknown): void
  inject?(message: unknown): void
}

export interface AgentsServiceLike {
  get?(sessionId: string): AgentLike | undefined
  list?(): readonly AgentLike[]
}

export interface TypertGatewayLike {
  invoke?(
    namespace: string,
    method: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown>
}

export interface SessionEventLike {
  readonly type?: string
  readonly seq?: number
  readonly data?: {
    readonly source?: { readonly kind?: string }
    readonly reason?: unknown
  }
}

export interface DispatcherHostLike {
  getAgents?(): AgentsServiceLike | undefined
  getGateway?(): TypertGatewayLike | undefined
  createUserMessage?: (input: {
    readonly content: readonly { readonly type: 'text'; readonly text: string }[]
    readonly source: { readonly kind: string; readonly form?: string; readonly summary?: string }
  }) => unknown
  readonly turnEndSettleMs?: number
  readonly deferredRecheckMs?: number
  readonly now?: () => number
  readonly log?: (level: 'info' | 'warn' | 'error', message: string) => void
}

interface DeferredItem {
  readonly taskId: string
  readonly evidence: TriggerEvidence
  readonly enqueuedAt: number
}

type CreateUserMessageFn = (input: {
  readonly content: readonly { readonly type: 'text'; readonly text: string }[]
  readonly source: { readonly kind: string; readonly form?: string; readonly summary?: string }
}) => unknown

let cachedDshCreateUserMessage: Promise<CreateUserMessageFn | null> | null = null

const DSH_LLM_SPECIFIER = '@deepseek-ai/dsh-llm'

function resolveHostCreateUserMessage(): Promise<CreateUserMessageFn | null> {
  if (!cachedDshCreateUserMessage) {
    cachedDshCreateUserMessage = import(/* @vite-ignore */ DSH_LLM_SPECIFIER)
      .then((mod) => {
        const fn = (mod as { createUserMessage?: unknown })?.createUserMessage
        return typeof fn === 'function' ? (fn as CreateUserMessageFn) : null
      })
      .catch(() => null)
  }
  return cachedDshCreateUserMessage
}

function fallbackCreateUserMessage(input: {
  readonly content: readonly { readonly type: 'text'; readonly text: string }[]
  readonly source: { readonly kind: string; readonly form?: string; readonly summary?: string }
}): Record<string, unknown> {
  const id = `msg_wk_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
  return Object.freeze({
    id,
    role: 'user',
    content: input.content,
    source: input.source,
    timestamp: Date.now(),
  })
}

export function isInboxBusy(agent: AgentLike): boolean {
  const inbox = agent.inbox
  if (!inbox || typeof inbox !== 'object') return false
  try {
    if (inbox.hasPending === true) return true
    if (typeof inbox.hasPending === 'function' && inbox.hasPending() === true) return true
    if (Array.isArray(inbox.nextTurn) && inbox.nextTurn.length > 0) return true
    if (Array.isArray(inbox.nextStep) && inbox.nextStep.length > 0) return true
    if (typeof inbox.size === 'number' && inbox.size > 0) return true
    if (typeof inbox.length === 'number' && inbox.length > 0) return true
  } catch {
    // ignore malformed inbox probes
  }
  return false
}

export function isSubagent(agent: AgentLike | undefined, session?: SessionLike): boolean {
  if (session?.header?.origin === 'subagent') return true
  if (agent?.session?.header?.origin === 'subagent') return true
  return false
}

function formatMetricDelta(prev: MetricSnapshot | undefined, curr: MetricSnapshot): string {
  const parts: string[] = []
  for (const [k, v] of Object.entries(curr.values)) {
    const pv = prev?.values?.[k]
    if (typeof v === 'number' && typeof pv === 'number' && Number.isFinite(v) && Number.isFinite(pv)) {
      const diff = v - pv
      const sign = diff > 0 ? '+' : ''
      const rounded = Math.abs(diff) < 0.0001 && diff !== 0 ? diff.toExponential(2) : Number(diff.toFixed(4))
      parts.push(`${k}=${v} (${sign}${rounded})`)
    } else {
      parts.push(`${k}=${String(v)}`)
    }
  }
  const noteSuffix = curr.note ? ` | ${curr.note}` : ''
  return `- 第 ${curr.wakeupIndex} 轮 (${new Date(curr.at).toISOString()}): ${parts.join(', ')}${noteSuffix}`
}

/** Build a compact, anti-compaction structured wakeup notice for the AI session. */
export function buildWakeupPrompt(task: WakeupTask, evidence: TriggerEvidence, nowMs: number): string {
  const nextRound = task.wakeupCount + 1
  const elapsedSec = Math.max(0, Math.round((nowMs - task.lastScheduledAt) / 1000))
  const lines: string[] = [
    `<wakeup_event task_id="${task.id}" round="${nextRound}/${task.maxWakeups}" mode="${task.mode}" autonomy="${task.autonomyLevel}" trigger="${evidence.kind}"${task.groupId ? ` group="${task.groupId}"` : ''}>`,
    `定时守望任务「${task.title}」已唤醒（已等待 ${formatDurationSec(elapsedSec)}）。`,
    '',
    '【触发原因】',
    `- 类型：${evidence.kind}`,
    `- 摘要：${evidence.summary}`,
  ]

  if (typeof evidence.overdueMs === 'number' && evidence.overdueMs > 0) {
    lines.push(`- 逾期时长：${formatDurationSec(evidence.overdueMs / 1000)}（主机离线或休眠恢复后合并补发一次）`)
  }
  if (evidence.detail) {
    lines.push('- 探针证据：')
    lines.push('```text')
    lines.push(evidence.detail.slice(0, 3000))
    lines.push('```')
  }
  if (evidence.payload && evidence.payload.groupBarrier === true && Array.isArray(evidence.payload.groupMembers)) {
    lines.push(
      '',
      `【任务组聚合汇总（groupId=${String(evidence.payload.groupId ?? task.groupId ?? '')}，${evidence.payload.groupBreakout ? '组内异常提前止损' : '全员汇合就绪'}）】`,
    )
    for (const m of evidence.payload.groupMembers as Array<Record<string, unknown>>) {
      const mMetrics = m.latestMetrics ? ` | 数据 ${JSON.stringify(m.latestMetrics)}` : ''
      lines.push(`- [${String(m.id)}] ${String(m.title)} (${String(m.status)}): ${String(m.trigger)}${mMetrics}`)
    }
  } else if (evidence.payload && Object.keys(evidence.payload).length > 0) {
    lines.push(`- 附加载荷：${JSON.stringify(evidence.payload).slice(0, 1200)}`)
  }

  if (task.consecutiveNoProgress >= 2) {
    lines.push(
      '',
      '【注意：连续零进展预警】',
      `该任务已连续 ${task.consecutiveNoProgress} 轮观测到相同状态/指标无明显变化（熔断阈值：${task.maxNoProgressStreak > 0 ? task.maxNoProgressStreak : '无上限'}）。请重点核查是否卡住、拉长等待间隔，或调用 wakeup_complete(outcome="needs_human") 请求人工介入。`,
    )
  }

  if (task.humanIntervenedSinceSchedule) {
    lines.push(
      '',
      '【注意：真人插话提示】',
      '在等待期间，用户在当前会话发送了新消息。请优先核对用户的最新意图，确认本任务是否仍需继续检查或调整方向。',
    )
  }

  lines.push('', '【醒来行动权限边界】')
  if (task.autonomyLevel === 'observe_only') {
    lines.push(
      '- 当前为 **只读观察模式 (observe_only)**：仅允许检查状态、日志与指标并向用户汇报；严禁修改代码/配置、重启或终止进程，也不要执行任何有副作用的写操作。若需调整请调用 wakeup_complete(outcome="needs_human") 请求用户拍板。',
    )
  } else if (task.autonomyLevel === 'full_auto') {
    lines.push(
      '- 当前为 **全自主推进模式 (full_auto)**：可自主完成状态检查、常规异常恢复，并在当前阶段完成后直接推进后续步骤（如评测、部署或汇总交付）。',
    )
  } else {
    lines.push(
      '- 当前为 **受控自愈模式 (auto_recover)**：允许按预设的「下一步决策规则」执行常规重试与修复，不要执行超出既定规则的大范围破坏性改动。',
    )
  }

  lines.push(
    '',
    '【任务上下文（防压缩检查点）】',
    `- 目标：${task.goal}`,
    `- 本次检查计划：${task.checkPlan}`,
  )
  if (task.nextActionRules) {
    lines.push(`- 下一步决策规则：${task.nextActionRules}`)
  }
  if (task.deadlineAt !== null) {
    lines.push(`- 总截止时间：${new Date(task.deadlineAt).toISOString()}`)
  }

  if (task.metricsHistory.length > 0) {
    const recent = task.metricsHistory.slice(-6)
    lines.push('', '【历史进度指标轨迹】')
    for (let i = 0; i < recent.length; i += 1) {
      lines.push(formatMetricDelta(i > 0 ? recent[i - 1] : undefined, recent[i]))
    }
  }

  lines.push('', '【醒来后操作要求】')
  lines.push('1. 立刻按「本次检查计划」核查任务最新状态（不要凭记忆猜测）。')
  if (nextRound >= task.maxWakeups) {
    lines.push(
      `2. 本次已是预算内的最后一轮唤醒（${nextRound}/${task.maxWakeups}），检查后请调用 wakeup_complete 结束守望并向用户汇报当前状态。`,
    )
  } else if (task.mode === 'once') {
    lines.push(
      `2. 若任务仍在运行：根据实测速度动态估算下次检查时间，复用 taskId="${task.id}" 再次调用 wakeup_schedule 接力并记录最新 metrics。`,
      `3. 若任务已完成、失败或需要人工决策：调用 wakeup_complete(taskId="${task.id}", outcome=..., summary=...) 结束守望并给出清晰总结。`,
    )
  } else {
    lines.push(
      `2. 当前为周期模式 (${task.mode})，若任务已完成或需终止，请调用 wakeup_complete(taskId="${task.id}", ...) 或 wakeup_cancel 停止后续轮次。`,
      `3. 若需更新指标或调整间隔，请调用 wakeup_update(taskId="${task.id}", ...)。`,
    )
  }
  lines.push('</wakeup_event>')
  return lines.join('\n')
}

function makeGatewayRequestId(taskId: string, evidence: TriggerEvidence): string {
  const hash = createHash('sha1')
    .update(`${taskId}:${evidence.kind}:${evidence.matchedAt}`)
    .digest('hex')
    .slice(0, 12)
  return `dsh-wakeup:${taskId}:${hash}`
}

export class WakeupDispatcher {
  private readonly scheduler: WakeupScheduler
  private readonly host: DispatcherHostLike
  private readonly now: () => number
  private readonly turnEndSettleMs: number
  private readonly deferredRecheckMs: number
  private readonly log: (level: 'info' | 'warn' | 'error', message: string) => void

  private readonly deferredBySession = new Map<string, DeferredItem[]>()
  private readonly settleTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private recheckTimer: ReturnType<typeof setInterval> | null = null
  private disposed = false

  constructor(scheduler: WakeupScheduler, host: DispatcherHostLike) {
    this.scheduler = scheduler
    this.host = host
    this.now = host.now ?? (() => Date.now())
    this.turnEndSettleMs = Math.max(0, host.turnEndSettleMs ?? 300)
    this.deferredRecheckMs = Math.max(0, host.deferredRecheckMs ?? 30_000)
    this.log = host.log ?? (() => {})

    if (this.deferredRecheckMs > 0) {
      this.recheckTimer = setInterval(() => {
        this.flushAllDeferred()
      }, this.deferredRecheckMs)
      if (typeof this.recheckTimer.unref === 'function') {
        this.recheckTimer.unref()
      }
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    if (this.recheckTimer) {
      clearInterval(this.recheckTimer)
      this.recheckTimer = null
    }
    for (const timer of this.settleTimers.values()) {
      clearTimeout(timer)
    }
    this.settleTimers.clear()
    this.deferredBySession.clear()
  }

  /** Forward DSH host `session/event` here so dispatcher respects busy turns and human input. */
  onSessionEvent(session: SessionLike | undefined, event: SessionEventLike | undefined): void {
    if (this.disposed || !session || !event) return
    const sessionId = typeof session.id === 'string' ? session.id : session.header?.id || ''
    if (!sessionId) return
    const type = event.type

    if (type === 'user/message') {
      if (event.data?.source?.kind === 'user') {
        this.scheduler.markHumanIntervention(sessionId)
      }
      return
    }

    if (type === 'turn/start') {
      const pendingTimer = this.settleTimers.get(sessionId)
      if (pendingTimer) {
        clearTimeout(pendingTimer)
        this.settleTimers.delete(sessionId)
      }
      return
    }

    if (type === 'turn/end') {
      const queue = this.deferredBySession.get(sessionId)
      if (!queue || queue.length === 0) return
      const prevTimer = this.settleTimers.get(sessionId)
      if (prevTimer) clearTimeout(prevTimer)
      const timer = setTimeout(() => {
        this.settleTimers.delete(sessionId)
        void this.flushSessionDeferred(sessionId)
      }, this.turnEndSettleMs)
      this.settleTimers.set(sessionId, timer)
    }
  }

  getDeferredCount(sessionId?: string): number {
    if (sessionId) return this.deferredBySession.get(sessionId)?.length ?? 0
    let total = 0
    for (const q of this.deferredBySession.values()) total += q.length
    return total
  }

  /** Deliver a due wakeup event via live agent or cold-session gateway fallback. */
  async dispatch(task: WakeupTask, evidence: TriggerEvidence): Promise<DeliveryOutcome> {
    if (this.disposed) {
      return { ok: false, error: 'dispatcher已销毁' }
    }

    const agents = this.host.getAgents?.()
    const liveAgent = agents?.get?.(task.sessionId)

    if (liveAgent) {
      if (isSubagent(liveAgent)) {
        const outcome: DeliveryOutcome = {
          ok: false,
          error: '目标会话是子代理会话 (subagent)，禁止插件独立唤醒以免破坏执行树',
        }
        this.scheduler.reportDeliveryOutcome(task.id, outcome)
        return outcome
      }

      const busy = liveAgent.status === 'running' || isInboxBusy(liveAgent)
      if (busy) {
        if (task.busyPolicy === 'skip') {
          const outcome: DeliveryOutcome = {
            ok: true,
            detail: '会话忙碌且策略为 skip，已跳过本轮唤醒',
          }
          this.scheduler.reportDeliveryOutcome(task.id, outcome)
          return outcome
        }

        // Keep both `defer_until_idle` and `queue` in plugin memory until turn/end settles,
        // avoiding polluting DSH's input-box queued-message bar (`agent.followup` inbox).
        if (task.busyPolicy === 'defer_until_idle' || task.busyPolicy === 'queue') {
          this.enqueueDeferred(task.sessionId, task.id, evidence)
          const outcome: DeliveryOutcome = {
            ok: false,
            deferred: true,
            detail: '会话正在运行或收件箱忙碌，已在后台礼让等待本轮空闲后自动唤醒（不占用输入框排队栏）',
          }
          this.scheduler.reportDeliveryOutcome(task.id, outcome)
          return outcome
        }
      }

      const outcome = await this.deliverToLiveAgent(liveAgent, task, evidence, busy)
      this.scheduler.reportDeliveryOutcome(task.id, outcome)
      return outcome
    }

    // No live agent (e.g. DSH restarted or session not open): fallback to typertGateway session/prompt
    const gatewayOutcome = await this.deliverViaGateway(task, evidence)
    this.scheduler.reportDeliveryOutcome(task.id, gatewayOutcome)
    return gatewayOutcome
  }

  private async deliverToLiveAgent(
    agent: AgentLike,
    task: WakeupTask,
    evidence: TriggerEvidence,
    busy: boolean,
  ): Promise<DeliveryOutcome> {
    const text = buildWakeupPrompt(task, evidence, this.now())
    const createMsg =
      this.host.createUserMessage ?? (await resolveHostCreateUserMessage()) ?? fallbackCreateUserMessage

    const message = createMsg({
      content: [{ type: 'text', text }],
      source: {
        kind: SOURCE_KIND,
        form: 'notice',
        summary: `wakeup:${task.title}`,
      },
    })

    try {
      if (busy && task.busyPolicy === 'steer') {
        if (typeof agent.inject === 'function') {
          agent.inject(message)
          return { ok: true, channel: 'live_inject', detail: '会话运行中，已按 steer 策略注入下一步（不占用输入框排队栏）' }
        }
        if (typeof agent.steer === 'function') {
          agent.steer(message)
          return { ok: true, channel: 'live_steer', detail: '会话运行中，已按 steer 策略立即唤醒' }
        }
      }

      // Idle path: prefer `agent.steer` (starts a new turn directly without showing a queued message above the composer);
      // fall back to `agent.followup` only if `steer` is unavailable on this host.
      if (typeof agent.steer === 'function') {
        agent.steer(message)
        return { ok: true, channel: 'live_steer', detail: '已通过热会话 agent.steer 直接唤醒 AI' }
      }
      if (typeof agent.followup === 'function') {
        agent.followup(message)
        return { ok: true, channel: 'live_followup', detail: '已通过热会话 agent.followup 唤醒 AI' }
      }
      return { ok: false, error: '热会话 agent 既无 steer 也无 followup 方法' }
    } catch (err) {
      return {
        ok: false,
        error: `热会话投递异常：${err instanceof Error ? err.message : String(err)}`,
      }
    }
  }

  private async deliverViaGateway(task: WakeupTask, evidence: TriggerEvidence): Promise<DeliveryOutcome> {
    const gateway = this.host.getGateway?.()
    if (!gateway || typeof gateway.invoke !== 'function') {
      return {
        ok: false,
        error: `会话 ${task.sessionId} 无 live agent 且宿主未提供 typertGateway`,
      }
    }

    const text = buildWakeupPrompt(task, evidence, this.now())
    const requestId = makeGatewayRequestId(task.id, evidence)
    const mode = task.busyPolicy === 'steer' ? 'steer' : 'queue'

    try {
      await gateway.invoke('session', 'prompt', {
        request: {
          sessionId: task.sessionId,
          content: [{ type: 'text', text }],
          mode,
          requestId,
        },
      })
      return {
        ok: true,
        channel: 'gateway_prompt',
        detail: `会话未在内存中，已通过 typertGateway session/prompt (${mode}) 冷启动唤醒`,
      }
    } catch (err) {
      return {
        ok: false,
        error: `冷会话 gateway 唤醒失败：${err instanceof Error ? err.message : String(err)}`,
      }
    }
  }

  private enqueueDeferred(sessionId: string, taskId: string, evidence: TriggerEvidence): void {
    let queue = this.deferredBySession.get(sessionId)
    if (!queue) {
      queue = []
      this.deferredBySession.set(sessionId, queue)
    }
    const existingIdx = queue.findIndex((item) => item.taskId === taskId)
    const entry: DeferredItem = { taskId, evidence, enqueuedAt: this.now() }
    if (existingIdx >= 0) {
      queue[existingIdx] = entry
    } else {
      queue.push(entry)
    }
  }

  private flushAllDeferred(): void {
    for (const sessionId of [...this.deferredBySession.keys()]) {
      void this.flushSessionDeferred(sessionId)
    }
  }

  async flushSessionDeferred(sessionId: string): Promise<void> {
    if (this.disposed) return
    const queue = this.deferredBySession.get(sessionId)
    if (!queue || queue.length === 0) return

    const agents = this.host.getAgents?.()
    const liveAgent = agents?.get?.(sessionId)
    if (liveAgent && (liveAgent.status === 'running' || isInboxBusy(liveAgent))) {
      return
    }

    // Pop one item at a time so each wakeup gets its own turn rather than flooding
    const next = queue.shift()
    if (queue.length === 0) {
      this.deferredBySession.delete(sessionId)
    }
    if (!next) return

    const latestTask = this.getTaskForFlush(next.taskId)
    if (!latestTask || latestTask.status === 'completed' || latestTask.status === 'cancelled' || latestTask.status === 'paused') {
      return
    }
    this.log('info', `会话 ${sessionId} 已空闲，开始投递延后的唤醒任务 ${next.taskId}`)
    await this.dispatch(latestTask, next.evidence)
  }

  private getTaskForFlush(taskId: string): WakeupTask | undefined {
    // Scheduler exposes store updates via reportDeliveryOutcome; keep a clean lookup hook via host or optional getter
    return this.taskLookup?.(taskId)
  }

  private taskLookup?: (taskId: string) => WakeupTask | undefined

  setTaskLookup(fn: (taskId: string) => WakeupTask | undefined): void {
    this.taskLookup = fn
  }
}

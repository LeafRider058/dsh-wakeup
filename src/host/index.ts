/** Full DSH Host Plugin entry for dsh-wakeup. */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import type { Duplex } from 'node:stream'
import { WebSocket, WebSocketServer } from 'ws'
import { isInQuietHours } from '../shared/quiet-hours.ts'
import { formatTaskReportMarkdown } from '../shared/report.ts'
import { formatCountdownMs } from '../shared/time.ts'
import {
  HOOK_PATH,
  HOOK_PREFIX,
  NOTIFY_TEST_PATH,
  PAIR_PATH,
  PLUGIN_ID,
  SETTINGS_PATH,
  STATUS_PATH,
  TASKS_PATH,
  WS_PATH,
  type AutonomyLevel,
  type DependencyPolicy,
  type GroupWaitFor,
  type HostWsMessage,
  type ProgressTrackerSpec,
  type ScheduleMode,
  type TaskOutcome,
  type TriggerSpec,
  type WakeupSettings,
} from '../shared/types.ts'
import { registerWakeupCommand, type CommandRegistryLike } from './commands.ts'
import {
  WakeupDispatcher,
  type AgentsServiceLike,
  type SessionEventLike,
  type SessionLike,
  type TypertGatewayLike,
} from './dispatcher.ts'
import { SignalInboxWatcher } from './inbox.ts'
import { KeepAwakeManager } from './keep-awake.ts'
import { checkRouteAccess, type ConnectionTrustLike } from './local-auth.ts'
import { buildTaskPushPayload, sendPushNotification } from './notifier.ts'
import { NtfyRemoteListener } from './ntfy-remote.ts'
import { ProgressTrackerEngine } from './progress-tracker.ts'
import { QrPairingManager } from './qr-pairing.ts'
import { WakeupScheduler } from './scheduler.ts'
import { loadWakeupSkill } from './skill-loader.ts'
import { WakeupStore } from './store.ts'
import { registerWakeupTools, type ToolRegistryLike } from './tools.ts'
import { TriggerEngine } from './triggers.ts'
import { handleWebhookRequest, readRequestBody } from './webhook.ts'

declare const __DSH_WAKEUP_VERSION__: string | undefined

export const name = PLUGIN_ID
export const inject = ['webServer']

export interface HostWebServerLike {
  readonly baseUrl?: string
  readonly origin?: string
  register(route: {
    readonly kind: 'exact' | 'prefix'
    readonly path: string
    readonly auth?: 'required' | 'optional' | 'none' | 'anonymous' | 'deny'
    handler: (req: IncomingMessage, res: ServerResponse, peer?: unknown) => void | Promise<void>
  }): () => void
  registerUpgrade(route: {
    readonly path: string
    readonly auth?: 'required' | 'optional' | 'none' | 'anonymous' | 'deny'
    handler: (req: IncomingMessage, socket: Duplex, head: Buffer, peer?: unknown) => void | Promise<void>
  }): () => void
}

export interface SystemPromptServiceLike {
  getSectionOrder?(name: string): number
  section?(definition: {
    readonly name: string
    readonly order?: number
    readonly text: (context: {
      readonly agent?: { readonly id?: string; readonly session?: { readonly id?: string } }
    }) => string
  }): () => void
}

export interface HostContextLike {
  webServer: HostWebServerLike
  connection?: ConnectionTrustLike
  agents?: AgentsServiceLike
  typertGateway?: TypertGatewayLike
  tools?: ToolRegistryLike
  skills?: { register(skill: unknown): () => void }
  commands?: CommandRegistryLike
  systemPrompt?: SystemPromptServiceLike
  get?(serviceName: string): unknown
  inject?(services: string[], callback: (scope: HostContextLike) => void): () => void
  on?(event: string, listener: (...args: unknown[]) => void): () => void
  logger?: {
    info?(msg: string): void
    warn?(msg: string): void
    error?(msg: string): void
  }
  effect(fn: () => (() => void | Promise<void>) | void, label?: string): () => void
}

const HEARTBEAT_MS = 20_000
const WS_MAX_PAYLOAD = 256 * 1024

function sendWs(ws: WebSocket, msg: HostWsMessage): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(msg))
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(JSON.stringify(body))
}

function refuseUpgrade(socket: Duplex, status: number, reason: string): void {
  const safeReason = reason.replace(/[\r\n]+/g, ' ')
  try {
    socket.write(`HTTP/1.1 ${status} Forbidden\r\nConnection: close\r\nContent-Type: text/plain\r\n\r\n${safeReason}`)
  } catch {
    // ignore
  }
  socket.destroy()
}

/** Lightweight system prompt hint listing active wakeup tasks in the current session (zero tokens when none). */
export function buildActiveTasksSystemHint(store: WakeupStore, sessionId: string, nowMs = Date.now()): string {
  if (!sessionId) return ''
  const active = store
    .listTasks({ sessionId, includeTerminal: false })
    .filter((t) => t.status === 'armed' || t.status === 'waking' || t.status === 'paused')
  if (active.length === 0) return ''

  const enabled = store.getSettings().globalEnabled
  const lines = [
    `[dsh-wakeup 当前会话活跃守望（共 ${active.length} 个，全局开关：${enabled ? '开启' : '已暂停'}）]`,
  ]
  for (const t of active.slice(0, 6)) {
    const rem = t.nextWakeAt !== null ? `剩余 ${formatCountdownMs(t.nextWakeAt - nowMs)}` : t.status
    lines.push(
      `- ${t.id} 「${t.title}」(${t.status}, ${rem}, 轮次 ${t.wakeupCount}/${t.maxWakeups}, 探针 ${t.triggers.length})`,
    )
  }
  lines.push('续约同一长任务时请复用上述 taskId，避免重复创建守望；任务结束后请调用 wakeup_complete。')
  return lines.join('\n')
}

export function apply(ctx: HostContextLike, opts?: { readonly storageDir?: string }): void {
  const pkgVersion = typeof __DSH_WAKEUP_VERSION__ === 'string' ? __DSH_WAKEUP_VERSION__ : '0.1.0'
  const log = (level: 'info' | 'warn' | 'error', message: string): void => {
    const prefix = `[dsh-wakeup@${pkgVersion}] ${message}`
    if (level === 'error') ctx.logger?.error?.(prefix)
    else if (level === 'warn') ctx.logger?.warn?.(prefix)
    else ctx.logger?.info?.(prefix)
  }

  const safeGetService = <T>(serviceName: string, fallbackRead: () => T | undefined): T | undefined => {
    if (typeof ctx.get === 'function') {
      try {
        const val = ctx.get(serviceName)
        if (val !== undefined) return val as T
      } catch {
        // ignore
      }
    }
    if (typeof ctx.inject !== 'function') {
      try {
        return fallbackRead()
      } catch {
        // ignore
      }
    }
    return undefined
  }

  let agentsRef: AgentsServiceLike | undefined
  let gatewayRef: TypertGatewayLike | undefined
  let connectionRef: ConnectionTrustLike | undefined

  const store = new WakeupStore(opts?.storageDir)
  const scheduler = new WakeupScheduler(store, { log })
  const dispatcher = new WakeupDispatcher(scheduler, {
    getAgents: () => agentsRef ?? safeGetService<AgentsServiceLike>('agents', () => ctx.agents),
    getGateway: () => gatewayRef ?? safeGetService<TypertGatewayLike>('typertGateway', () => ctx.typertGateway),
    log,
  })
  dispatcher.setTaskLookup((id) => store.getTask(id))

  const triggers = new TriggerEngine({
    getSettings: () => store.getSettings(),
    onTriggerHit: (taskId, evidence) => {
      scheduler.handleTriggerHit(taskId, evidence)
    },
    log,
  })

  const keepAwake = new KeepAwakeManager({ log })
  const inboxWatcher = new SignalInboxWatcher({
    inboxDir: join(store.getStorageDir(), 'inbox'),
    store,
    scheduler,
    log,
  })
  const progressTracker = new ProgressTrackerEngine({
    getSettings: () => store.getSettings(),
    getTask: (id) => store.getTask(id),
    onProgressSample: (taskId, progress, numericMetrics) => {
      scheduler.recordProgressSample(taskId, progress, numericMetrics)
    },
    onAdaptiveEtaAdjust: (taskId, suggestedWakeAt, reason) => {
      scheduler.adjustWakeTimeFromEta(taskId, suggestedWakeAt, reason)
    },
    log,
  })

  const ntfyRemote = new NtfyRemoteListener({
    getPushConfig: () => store.getSettings().push,
    onRemoteCommand: async (cmd) => {
      const task = store.getTask(cmd.taskId)
      if (!task) return { ok: false, summary: `未找到任务 ${cmd.taskId}` }
      let summary = ''
      try {
        if (cmd.action === 'wake_now') {
          if (task.status === 'paused' || task.status === 'waking' || task.status === 'completed') {
            scheduler.scheduleTask({
              taskId: task.status === 'completed' ? undefined : task.id,
              sessionId: task.sessionId,
              title: task.title,
              goal: task.goal,
              checkPlan: task.checkPlan,
              delaySec: Math.max(store.getSettings().minIntervalSec, 30),
            })
          }
          scheduler.handleTriggerHit(task.id, {
            kind: 'remote_action',
            summary: '用户通过手机锁屏按钮批准立即继续执行',
            matchedAt: Date.now(),
          }) || scheduler.triggerNow(task.id, '手机锁屏按钮批准立即继续执行')
          summary = `已批准并立即唤醒「${task.title}」`
        } else if (cmd.action === 'snooze') {
          const sec = cmd.delaySec ?? 1800
          scheduler.snoozeTask(task.id, sec, '手机锁屏按钮远程延后')
          summary = `已将「${task.title}」延后 ${Math.round(sec / 60)} 分钟`
        } else if (cmd.action === 'pause') {
          scheduler.pauseTask(task.id, '手机锁屏按钮远程暂停')
          summary = `已暂停守望「${task.title}」`
        } else if (cmd.action === 'cancel') {
          scheduler.cancelTask(task.id, '手机锁屏按钮远程取消')
          summary = `已取消守望「${task.title}」`
        }
        const pushCfg = store.getSettings().push
        if (pushCfg.enabled && pushCfg.provider === 'ntfy') {
          void sendPushNotification(pushCfg, {
            event: 'test',
            title: `[dsh-wakeup] 远程指令已执行`,
            body: summary,
          })
        }
        return { ok: true, summary }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        log('warn', `执行手机远程指令失败 (${cmd.action} ${cmd.taskId}): ${msg}`)
        return { ok: false, summary: msg }
      }
    },
    log,
  })

  const syncRuntimeSidecars = (armedCount?: number): void => {
    const settings = store.getSettings()
    const allTasks = store.listTasks({ includeTerminal: true })
    const count =
      armedCount ?? allTasks.filter((t) => t.status === 'armed').length
    const hasPendingOrNeedsHuman =
      count > 0 ||
      allTasks.some(
        (t) =>
          t.status === 'waking' ||
          t.status === 'waiting_group' ||
          t.status === 'waiting_deps' ||
          t.outcome === 'needs_human',
      )
    keepAwake.sync(settings.globalEnabled && settings.keepAwakeWhileArmed && count > 0)
    inboxWatcher.syncActive(settings.globalEnabled && count > 0)
    ntfyRemote.sync(settings.globalEnabled && hasPendingOrNeedsHuman)
  }

  const wss = new WebSocketServer({ noServer: true, maxPayload: WS_MAX_PAYLOAD })
  const alive = new WeakMap<WebSocket, boolean>()

  const broadcast = (msg: HostWsMessage): void => {
    for (const client of wss.clients) {
      sendWs(client, msg)
    }
  }

  const pairing = new QrPairingManager({
    getPushConfig: () => store.getSettings().push,
    savePushConfig: (patch) => {
      const current = store.getSettings().push
      const updated = store.updateSettings({ push: { ...current, ...patch } })
      return updated.push
    },
    onSessionChanged: (session) => {
      broadcast({ type: 'pairing_updated', pairing: session, serverNow: Date.now() })
    },
    log,
  })

  scheduler.setHooks({
    onWakeupDue: (task, evidence) => {
      void dispatcher.dispatch(task, evidence)
      const settings = store.getSettings()
      if (settings.push.enabled && settings.push.notifyOnWakeup && !isInQuietHours(settings.quietHours)) {
        void sendPushNotification(settings.push, {
          event: 'wakeup',
          title: `[dsh-wakeup] 定时唤醒触发：${task.title}`,
          body: `触发类型：${evidence.kind}\n摘要：${evidence.summary}`,
          taskId: task.id,
          sessionId: task.sessionId,
          status: task.status,
        }).then((r) => {
          if (!r.ok) log('warn', `离屏推送失败 (${r.provider}): ${r.error ?? 'unknown'}`)
        })
      }
    },
    onArmedTasksChanged: (armed) => {
      triggers.syncArmedTasks(armed)
      progressTracker.syncArmedTasks(armed)
      syncRuntimeSidecars(armed.length)
    },
    onTaskCompleted: (task) => {
      const settings = store.getSettings()
      const quiet = isInQuietHours(settings.quietHours)
      if (settings.desktopNotifications && !quiet) {
        broadcast({
          type: 'notification',
          taskId: task.id,
          sessionId: task.sessionId,
          title: `守望结束：${task.title}`,
          body: task.outcomeSummary || `任务状态：${task.status}`,
          outcome: task.outcome,
        })
      }
      if (settings.push.enabled && !quiet) {
        void sendPushNotification(settings.push, buildTaskPushPayload(task)).then((r) => {
          if (!r.ok) log('warn', `离屏推送失败 (${r.provider}): ${r.error ?? 'unknown'}`)
        })
      }
    },
  })

  const disposeStoreSub = store.subscribe({
    onTaskUpdated: (task) =>
      broadcast({ type: 'task_updated', task, keepAwakeActive: keepAwake.isActive(), serverNow: Date.now() }),
    onTaskDeleted: (taskId) => broadcast({ type: 'task_deleted', taskId, serverNow: Date.now() }),
    onSettingsUpdated: (settings) => {
      syncRuntimeSidecars()
      broadcast({ type: 'settings_updated', settings, serverNow: Date.now() })
    },
  })

  const heartbeat = setInterval(() => {
    for (const client of wss.clients) {
      if (alive.get(client) === false) {
        client.terminate()
        continue
      }
      alive.set(client, false)
      client.ping()
    }
  }, HEARTBEAT_MS)
  if (typeof heartbeat.unref === 'function') heartbeat.unref()

  wss.on('connection', (ws: WebSocket) => {
    alive.set(ws, true)
    ws.on('pong', () => {
      alive.set(ws, true)
    })
    sendWs(ws, {
      type: 'snapshot',
      tasks: store.listTasks({ includeTerminal: true }),
      settings: store.getSettings(),
      keepAwakeActive: keepAwake.isActive(),
      inQuietHours: isInQuietHours(store.getSettings().quietHours),
      remoteControlConnected: ntfyRemote.isConnected(),
      inboxDir: inboxWatcher.getInboxDir(),
      serverNow: Date.now(),
    })
    const activePair = pairing.getSession()
    if (activePair) {
      sendWs(ws, { type: 'pairing_updated', pairing: activePair, serverNow: Date.now() })
    }
  })

  const getConnection = (): ConnectionTrustLike | undefined =>
    connectionRef ?? safeGetService<ConnectionTrustLike>('connection', () => ctx.connection)

  const getWebhookBaseUrl = (): string | undefined => {
    try {
      const origin = ctx.webServer?.origin
      if (typeof origin === 'string' && origin.trim()) return origin.trim()
    } catch {
      // DSH 0.4.x throws when reading `webServer.origin` before the listener binds a port
    }
    try {
      const baseUrl = ctx.webServer?.baseUrl
      if (typeof baseUrl === 'string' && baseUrl.trim()) return baseUrl.trim()
    } catch {
      // ignore
    }
    return undefined
  }

  // 1. REST API: GET /api/dsh-wakeup/status
  const disposeStatusRoute = ctx.webServer.register({
    kind: 'exact',
    path: STATUS_PATH,
    auth: 'required',
    handler: (req, res, peer) => {
      const access = checkRouteAccess(getConnection(), req, peer)
      if (!access.ok) {
        sendJson(res, access.status, { ok: false, error: access.reason })
        return
      }
      const all = store.listTasks({ includeTerminal: true })
      const armed = all.filter((t) => t.status === 'armed').length
      const waking = all.filter((t) => t.status === 'waking').length
      sendJson(res, 200, {
        ok: true,
        version: pkgVersion,
        serverNow: Date.now(),
        settings: store.getSettings(),
        keepAwakeActive: keepAwake.isActive(),
        inQuietHours: isInQuietHours(store.getSettings().quietHours),
        stats: {
          total: all.length,
          armed,
          waking,
          activeProbes: triggers.getActiveProbeCount(),
          deferredDeliveries: dispatcher.getDeferredCount(),
        },
      })
    },
  })

  // 2. REST API: GET/POST /api/dsh-wakeup/tasks
  const disposeTasksRoute = ctx.webServer.register({
    kind: 'exact',
    path: TASKS_PATH,
    auth: 'required',
    handler: async (req, res, peer) => {
      const access = checkRouteAccess(getConnection(), req, peer)
      if (!access.ok) {
        sendJson(res, access.status, { ok: false, error: access.reason })
        return
      }

      if (req.method === 'GET') {
        let sessionId: string | undefined
        let includeTerminal = true
        try {
          const url = new URL(req.url || '/', 'http://127.0.0.1')
          const sid = url.searchParams.get('sessionId')
          if (sid) sessionId = sid
          if (url.searchParams.get('includeTerminal') === 'false') includeTerminal = false
        } catch {
          // ignore
        }
        sendJson(res, 200, {
          ok: true,
          serverNow: Date.now(),
          settings: store.getSettings(),
          inboxDir: inboxWatcher.getInboxDir(),
          remoteControlConnected: ntfyRemote.isConnected(),
          tasks: store.listTasks({ sessionId, includeTerminal }),
        })
        return
      }

      if (req.method === 'POST') {
        try {
          const raw = await readRequestBody(req)
          const body = raw.trim() ? (JSON.parse(raw) as Record<string, unknown>) : {}
          const action = typeof body.action === 'string' ? body.action : ''
          const taskId = typeof body.taskId === 'string' ? body.taskId.trim() : ''

          if (action === 'create') {
            const sessionId =
              typeof body.sessionId === 'string' && body.sessionId.trim() ? body.sessionId.trim() : 'default'
            const task = scheduler.scheduleTask({
              sessionId,
              title: typeof body.title === 'string' ? body.title : '',
              goal: typeof body.goal === 'string' ? body.goal : undefined,
              checkPlan: typeof body.checkPlan === 'string' ? body.checkPlan : '',
              nextActionRules: typeof body.nextActionRules === 'string' ? body.nextActionRules : undefined,
              ...(typeof body.delay === 'string' && body.delay.trim() ? { delay: body.delay.trim() } : {}),
              ...(typeof body.delaySec === 'number' ? { delaySec: body.delaySec } : {}),
              ...(typeof body.wakeAtIso === 'string' && body.wakeAtIso.trim() ? { wakeAtIso: body.wakeAtIso.trim() } : {}),
              ...(typeof body.cronExpr === 'string' && body.cronExpr.trim() ? { cronExpr: body.cronExpr.trim() } : {}),
              ...(typeof body.mode === 'string' ? { mode: body.mode as ScheduleMode } : {}),
              ...(typeof body.maxWakeups === 'number' ? { maxWakeups: body.maxWakeups } : {}),
              ...(body.autonomyLevel === 'observe_only' ||
              body.autonomyLevel === 'auto_recover' ||
              body.autonomyLevel === 'full_auto'
                ? { autonomyLevel: body.autonomyLevel as AutonomyLevel }
                : {}),
              ...(typeof body.groupId === 'string' && body.groupId.trim() ? { groupId: body.groupId.trim() } : {}),
              ...(body.groupWaitFor === 'all' || body.groupWaitFor === 'any'
                ? { groupWaitFor: body.groupWaitFor as GroupWaitFor }
                : {}),
              ...(Array.isArray(body.dependsOn)
                ? { dependsOn: body.dependsOn.filter((x): x is string => typeof x === 'string' && x.trim().length > 0) }
                : {}),
              ...(body.dependencyPolicy === 'all_succeeded' ||
              body.dependencyPolicy === 'all_completed' ||
              body.dependencyPolicy === 'any_failed'
                ? { dependencyPolicy: body.dependencyPolicy as DependencyPolicy }
                : {}),
              ...(Array.isArray(body.triggers) ? { triggers: body.triggers as TriggerSpec[] } : {}),
              ...(body.progressTracker && typeof body.progressTracker === 'object'
                ? { progressTracker: body.progressTracker as ProgressTrackerSpec }
                : {}),
            })
            sendJson(res, 200, { ok: true, task })
            return
          }
          if (action === 'update') {
            if (!taskId) {
              sendJson(res, 400, { ok: false, error: '缺少 taskId' })
              return
            }
            const task = scheduler.updateTask(taskId, {
              ...(typeof body.title === 'string' && body.title.trim() ? { title: body.title.trim() } : {}),
              ...(typeof body.goal === 'string' && body.goal.trim() ? { goal: body.goal.trim() } : {}),
              ...(typeof body.checkPlan === 'string' && body.checkPlan.trim() ? { checkPlan: body.checkPlan.trim() } : {}),
              ...(typeof body.delay === 'string' && body.delay.trim() ? { delay: body.delay.trim() } : {}),
              ...(typeof body.delaySec === 'number' ? { delaySec: body.delaySec } : {}),
              ...(typeof body.cronExpr === 'string' ? { cronExpr: body.cronExpr.trim() || null } : {}),
              ...(typeof body.mode === 'string' ? { mode: body.mode as ScheduleMode } : {}),
              ...(typeof body.maxWakeups === 'number' ? { maxWakeups: body.maxWakeups } : {}),
              ...(body.autonomyLevel === 'observe_only' ||
              body.autonomyLevel === 'auto_recover' ||
              body.autonomyLevel === 'full_auto'
                ? { autonomyLevel: body.autonomyLevel as AutonomyLevel }
                : {}),
            })
            sendJson(res, 200, { ok: true, task })
            return
          }
          if (action === 'export_report') {
            if (!taskId) {
              sendJson(res, 400, { ok: false, error: '缺少 taskId' })
              return
            }
            const task = store.getTask(taskId)
            if (!task) {
              sendJson(res, 404, { ok: false, error: `未找到任务: ${taskId}` })
              return
            }
            sendJson(res, 200, { ok: true, markdown: formatTaskReportMarkdown(task) })
            return
          }
          if (action === 'snooze') {
            if (!taskId) {
              sendJson(res, 400, { ok: false, error: '缺少 taskId' })
              return
            }
            const extraSec = typeof body.delaySec === 'number' && body.delaySec > 0 ? Math.trunc(body.delaySec) : 30
            const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim() : '防打断临时延后'
            const task = scheduler.snoozeTask(taskId, extraSec, reason)
            sendJson(res, 200, { ok: true, task })
            return
          }
          if (action === 'clear_terminal') {
            const count = store.clearTerminalTasks(
              typeof body.sessionId === 'string' && body.sessionId.trim() ? body.sessionId.trim() : undefined,
            )
            sendJson(res, 200, { ok: true, cleared: count })
            return
          }
          if (!taskId) {
            sendJson(res, 400, { ok: false, error: '缺少 taskId' })
            return
          }
          if (action === 'now') {
            const task = scheduler.triggerNow(taskId, '用户在面板点击立即唤醒')
            sendJson(res, 200, { ok: true, task })
            return
          }
          if (action === 'delay') {
            const extraSec = typeof body.delaySec === 'number' && body.delaySec > 0 ? Math.trunc(body.delaySec) : 600
            const existing = store.getTask(taskId)
            if (!existing) {
              sendJson(res, 404, { ok: false, error: `未找到任务: ${taskId}` })
              return
            }
            const baseMs = Math.max(Date.now(), existing.nextWakeAt ?? Date.now())
            const task = scheduler.updateTask(taskId, {
              wakeAtIso: new Date(baseMs + extraSec * 1000).toISOString(),
            })
            sendJson(res, 200, { ok: true, task })
            return
          }
          if (action === 'pause') {
            const task = scheduler.pauseTask(taskId, typeof body.reason === 'string' ? body.reason : '用户在面板暂停')
            sendJson(res, 200, { ok: true, task })
            return
          }
          if (action === 'resume') {
            const task = scheduler.resumeTask(taskId)
            sendJson(res, 200, { ok: true, task })
            return
          }
          if (action === 'cancel') {
            const task = scheduler.cancelTask(taskId, typeof body.reason === 'string' ? body.reason : '用户在面板取消')
            sendJson(res, 200, { ok: true, task })
            return
          }
          if (action === 'complete') {
            const outcome: TaskOutcome =
              body.outcome === 'failed' || body.outcome === 'needs_human' ? body.outcome : 'succeeded'
            const summary = typeof body.summary === 'string' && body.summary.trim() ? body.summary.trim() : '用户手动标记完成'
            const task = scheduler.completeTask(taskId, outcome, summary)
            sendJson(res, 200, { ok: true, task })
            return
          }
          if (action === 'delete') {
            const removed = store.deleteTask(taskId)
            sendJson(res, 200, { ok: true, removed })
            return
          }
          sendJson(res, 400, { ok: false, error: `不支持的 action: ${action}` })
        } catch (err) {
          sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) })
        }
        return
      }

      sendJson(res, 405, { ok: false, error: 'Method Not Allowed' })
    },
  })

  // 3. REST API: GET/PUT /api/dsh-wakeup/settings
  const disposeSettingsRoute = ctx.webServer.register({
    kind: 'exact',
    path: SETTINGS_PATH,
    auth: 'required',
    handler: async (req, res, peer) => {
      const access = checkRouteAccess(getConnection(), req, peer)
      if (!access.ok) {
        sendJson(res, access.status, { ok: false, error: access.reason })
        return
      }
      if (req.method === 'PUT' || req.method === 'POST') {
        try {
          const raw = await readRequestBody(req)
          const body = raw.trim() ? (JSON.parse(raw) as Partial<WakeupSettings>) : {}
          const settings = store.updateSettings(body)
          sendJson(res, 200, { ok: true, settings })
        } catch (err) {
          sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) })
        }
        return
      }
      sendJson(res, 200, { ok: true, settings: store.getSettings() })
    },
  })

  // 3b. REST API: POST /api/dsh-wakeup/notify-test (test off-screen push channel)
  const disposeNotifyTestRoute = ctx.webServer.register({
    kind: 'exact',
    path: NOTIFY_TEST_PATH,
    auth: 'required',
    handler: async (req, res, peer) => {
      const access = checkRouteAccess(getConnection(), req, peer)
      if (!access.ok) {
        sendJson(res, access.status, { ok: false, error: access.reason })
        return
      }
      if (req.method !== 'POST') {
        sendJson(res, 405, { ok: false, error: 'Method Not Allowed' })
        return
      }
      try {
        const raw = await readRequestBody(req)
        const body = raw.trim() ? (JSON.parse(raw) as { readonly push?: WakeupSettings['push'] }) : {}
        const targetConfig = body.push ? { ...store.getSettings().push, ...body.push } : store.getSettings().push
        const result = await sendPushNotification(targetConfig, {
          event: 'test',
          title: '[dsh-wakeup] 测试推送成功',
          body: `来自本机 DeepSeek Harness dsh-wakeup@${pkgVersion} 的离屏通知测试，时间：${new Date().toLocaleString()}`,
        })
        sendJson(res, result.ok ? 200 : 400, result)
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) })
      }
    },
  })

  // 3c. REST API: GET/POST /api/dsh-wakeup/pair (QR onboarding & mobile pairing)
  const disposePairRoute = ctx.webServer.register({
    kind: 'exact',
    path: PAIR_PATH,
    auth: 'required',
    handler: async (req, res, peer) => {
      const access = checkRouteAccess(getConnection(), req, peer)
      if (!access.ok) {
        sendJson(res, access.status, { ok: false, error: access.reason })
        return
      }
      if (req.method === 'GET') {
        sendJson(res, 200, { ok: true, pairing: pairing.getSession() })
        return
      }
      if (req.method !== 'POST') {
        sendJson(res, 405, { ok: false, error: 'Method Not Allowed' })
        return
      }
      try {
        const raw = await readRequestBody(req)
        const body = (raw.trim() ? JSON.parse(raw) : {}) as Record<string, unknown>
        const action = typeof body.action === 'string' ? body.action : ''
        if (action === 'cancel') {
          pairing.cancel()
          sendJson(res, 200, { ok: true, pairing: null })
          return
        }
        if (action === 'start_ntfy') {
          const session = pairing.startNtfy({
            serverBase: typeof body.serverBase === 'string' ? body.serverBase : undefined,
            regenerate: Boolean(body.regenerate),
          })
          sendJson(res, 200, { ok: true, pairing: session, settings: store.getSettings() })
          return
        }
        sendJson(res, 400, { ok: false, error: `未知的扫码配对操作：${action || '(空)'}` })
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) })
      }
    },
  })

  // 4. Local loopback Webhook route (host-authenticated; external scripts should drop JSON into inboxDir)
  const disposeHookExactRoute = ctx.webServer.register({
    kind: 'exact',
    path: HOOK_PATH,
    auth: 'required',
    handler: async (req, res) => {
      await handleWebhookRequest(req, res, { store, scheduler })
    },
  })
  const disposeHookRoute = ctx.webServer.register({
    kind: 'prefix',
    path: HOOK_PREFIX,
    auth: 'required',
    handler: async (req, res) => {
      await handleWebhookRequest(req, res, { store, scheduler })
    },
  })

  // 5. WebSocket upgrade for live countdown/status push
  const disposeUpgrade = ctx.webServer.registerUpgrade({
    path: WS_PATH,
    auth: 'required',
    handler: (req, socket, head, peer) => {
      const access = checkRouteAccess(getConnection(), req, peer)
      if (!access.ok) {
        refuseUpgrade(socket, access.status, access.reason)
        return
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit('connection', ws, req)
      })
    },
  })

  // 6. Reactive Cordis service injections
  let disposeDirectTools: (() => void) | undefined
  let disposeDirectCommands: (() => void) | undefined
  let disposeDirectSkill: (() => void) | undefined
  let disposeDirectPrompt: (() => void) | undefined

  if (typeof ctx.inject === 'function') {
    ctx.inject(['connection'], (scope) => {
      connectionRef = scope.connection
      scope.effect(() => () => {
        connectionRef = undefined
      }, 'dsh-wakeup: connection')
    })

    ctx.inject(['agents'], (scope) => {
      agentsRef = scope.agents
      scope.effect(() => () => {
        agentsRef = undefined
      }, 'dsh-wakeup: agents')
    })

    ctx.inject(['typertGateway'], (scope) => {
      gatewayRef = scope.typertGateway
      scope.effect(() => () => {
        gatewayRef = undefined
      }, 'dsh-wakeup: typertGateway')
    })

    ctx.inject(['tools'], (scope) => {
      if (!scope.tools) return
      const dispose = registerWakeupTools(scope.tools, {
        store,
        scheduler,
        getWebhookBaseUrl,
        getInboxDir: () => inboxWatcher.getInboxDir(),
      })
      scope.effect(() => dispose, 'dsh-wakeup: tools')
    })

    ctx.inject(['skills'], (scope) => {
      if (!scope.skills?.register) return
      scope.effect(() => {
        try {
          return scope.skills!.register(loadWakeupSkill())
        } catch (err) {
          log('warn', `加载内置 SKILL.md 失败：${err instanceof Error ? err.message : String(err)}`)
          return () => {}
        }
      }, 'dsh-wakeup: skill')
    })

    ctx.inject(['commands'], (scope) => {
      if (!scope.commands) return
      const dispose = registerWakeupCommand(scope.commands, { store, scheduler })
      scope.effect(() => dispose, 'dsh-wakeup: commands')
    })

    ctx.inject(['systemPrompt'], (scope) => {
      if (!scope.systemPrompt?.section) return
      const baseOrder =
        typeof scope.systemPrompt.getSectionOrder === 'function'
          ? scope.systemPrompt.getSectionOrder('PLAN_POLICY')
          : 500
      const dispose = scope.systemPrompt.section({
        name: 'dsh-wakeup:active',
        order: baseOrder + 20,
        text: (promptCtx) => {
          const sid = promptCtx?.agent?.session?.id || promptCtx?.agent?.id || ''
          return buildActiveTasksSystemHint(store, sid)
        },
      })
      scope.effect(() => dispose, 'dsh-wakeup: systemPrompt')
    })
  } else {
    if (ctx.tools) {
      disposeDirectTools = registerWakeupTools(ctx.tools, {
        store,
        scheduler,
        getWebhookBaseUrl,
        getInboxDir: () => inboxWatcher.getInboxDir(),
      })
    }
    if (ctx.commands) {
      disposeDirectCommands = registerWakeupCommand(ctx.commands, { store, scheduler })
    }
    if (ctx.skills?.register) {
      try {
        disposeDirectSkill = ctx.skills.register(loadWakeupSkill())
      } catch {
        // ignore
      }
    }
    if (ctx.systemPrompt?.section) {
      disposeDirectPrompt = ctx.systemPrompt.section({
        name: 'dsh-wakeup:active',
        order: 520,
        text: (promptCtx) => {
          const sid = promptCtx?.agent?.session?.id || promptCtx?.agent?.id || ''
          return buildActiveTasksSystemHint(store, sid)
        },
      })
    }
  }

  const disposeSessionEvent =
    typeof ctx.on === 'function'
      ? ctx.on('session/event', (session, event) => {
          dispatcher.onSessionEvent(session as SessionLike | undefined, event as SessionEventLike | undefined)
        })
      : undefined

  scheduler.start()

  ctx.effect(() => () => {
    clearInterval(heartbeat)
    disposeStoreSub()
    disposeSessionEvent?.()
    disposeDirectTools?.()
    disposeDirectCommands?.()
    disposeDirectSkill?.()
    disposeDirectPrompt?.()
    disposeUpgrade()
    disposeHookExactRoute()
    disposeHookRoute()
    disposePairRoute()
    disposeNotifyTestRoute()
    disposeSettingsRoute()
    disposeTasksRoute()
    disposeStatusRoute()
    for (const client of wss.clients) {
      try {
        client.terminate()
      } catch {
        // ignore
      }
    }
    try {
      wss.close()
    } catch {
      // ignore
    }
    pairing.dispose()
    ntfyRemote.dispose()
    inboxWatcher.dispose()
    progressTracker.dispose()
    keepAwake.dispose()
    triggers.dispose()
    dispatcher.dispose()
    scheduler.dispose()
  }, 'dsh-wakeup: host')
}

export default { name, inject, apply }

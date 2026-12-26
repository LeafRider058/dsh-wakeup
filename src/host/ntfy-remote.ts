/** Zero-server two-way remote approval & control over ntfy Action Buttons + signed SSE reply topic. */

import { createHmac, timingSafeEqual } from 'node:crypto'
import type { PushNotificationConfig } from '../shared/types.ts'
import type { PushMessagePayload } from './notifier.ts'

export type RemoteActionKind = 'wake_now' | 'snooze' | 'pause' | 'cancel'

export interface RemoteActionCommand {
  readonly v: 1
  readonly taskId: string
  readonly action: RemoteActionKind
  readonly delaySec?: number
  readonly sig: string
}

export interface NtfyRemoteDeps {
  readonly getPushConfig: () => PushNotificationConfig
  readonly onRemoteCommand: (cmd: RemoteActionCommand) => Promise<{ readonly ok: boolean; readonly summary: string }>
  readonly onConnectionChanged?: (connected: boolean) => void
  readonly fetchImpl?: typeof fetch
  readonly log?: (level: 'info' | 'warn' | 'error', message: string) => void
}

const VALID_ACTIONS = new Set<RemoteActionKind>(['wake_now', 'snooze', 'pause', 'cancel'])

export function resolveNtfyBaseUrl(topicOrUrl: string): string {
  const raw = topicOrUrl.trim()
  if (/^https?:\/\//i.test(raw)) {
    try {
      return new URL(raw).origin
    } catch {
      return 'https://ntfy.sh'
    }
  }
  return 'https://ntfy.sh'
}

export function resolveNtfyReplyUrl(config: PushNotificationConfig): string | null {
  const topic = config.ntfyReplyTopic?.trim()
  if (!topic) return null
  if (/^https?:\/\//i.test(topic)) return topic.replace(/\/+$/, '')
  const base = resolveNtfyBaseUrl(config.webhookUrl || 'https://ntfy.sh')
  return `${base.replace(/\/+$/, '')}/${topic.replace(/^\/+/, '')}`
}

export function signNtfyAction(
  secret: string,
  taskId: string,
  action: RemoteActionKind,
  delaySec = 0,
): string {
  return createHmac('sha256', secret)
    .update(`v1:${taskId}:${action}:${delaySec}`)
    .digest('hex')
    .slice(0, 24)
}

export function verifyNtfyActionSignature(
  secret: string,
  cmd: { readonly taskId: string; readonly action: RemoteActionKind; readonly delaySec?: number; readonly sig: string },
): boolean {
  if (!secret || !cmd.sig) return false
  const expected = signNtfyAction(secret, cmd.taskId, cmd.action, cmd.delaySec ?? 0)
  const a = Buffer.from(expected, 'utf8')
  const b = Buffer.from(cmd.sig, 'utf8')
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

/**
 * Build ntfy `Actions` header (JSON format supported by ntfy v2+) with HMAC-signed one-tap lockscreen buttons.
 * Attached on needs_human / tripped / wakeup alerts so users can approve, snooze, or pause straight from phone lockscreen.
 */
export function buildNtfyActionsHeader(
  config: PushNotificationConfig,
  msg: PushMessagePayload,
): string | undefined {
  if (config.provider !== 'ntfy' || !config.ntfyRemoteControl) return undefined
  if (!msg.taskId || !config.ntfyReplySecret) return undefined
  if (msg.event !== 'needs_human' && msg.event !== 'tripped' && msg.event !== 'wakeup') return undefined

  const replyUrl = resolveNtfyReplyUrl(config)
  if (!replyUrl) return undefined

  const makeBtn = (label: string, action: RemoteActionKind, delaySec?: number) => {
    const payload: RemoteActionCommand = {
      v: 1,
      taskId: msg.taskId!,
      action,
      ...(delaySec ? { delaySec } : {}),
      sig: signNtfyAction(config.ntfyReplySecret!, msg.taskId!, action, delaySec ?? 0),
    }
    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    if (config.secretOrToken.trim()) {
      headers.Authorization = `Bearer ${config.secretOrToken.trim()}`
    }
    return {
      action: 'http',
      label,
      url: replyUrl,
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      clear: true,
    }
  }

  return JSON.stringify([
    makeBtn('Continue Now', 'wake_now'),
    makeBtn('Snooze 30m', 'snooze', 1800),
    makeBtn('Pause', 'pause'),
  ])
}

export class NtfyRemoteListener {
  private readonly deps: NtfyRemoteDeps
  private readonly fetchFn: typeof fetch
  private readonly log: (level: 'info' | 'warn' | 'error', message: string) => void
  private activeUrl: string | null = null
  private abortController: AbortController | null = null
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private backoffMs = 2_000
  private connected = false
  private disposed = false
  private readonly seenMessageIds = new Set<string>()

  constructor(deps: NtfyRemoteDeps) {
    this.deps = deps
    this.fetchFn = deps.fetchImpl ?? fetch
    this.log = deps.log ?? (() => {})
  }

  isConnected(): boolean {
    return this.connected
  }

  /** Enable SSE listener only when ntfy remote control is configured AND there is something to control. */
  sync(shouldListen: boolean): void {
    if (this.disposed) return
    const cfg = this.deps.getPushConfig()
    const replyUrl =
      shouldListen &&
      cfg.enabled &&
      cfg.provider === 'ntfy' &&
      cfg.ntfyRemoteControl &&
      cfg.ntfyReplySecret
        ? resolveNtfyReplyUrl(cfg)
        : null

    if (!replyUrl) {
      this.stop()
      return
    }
    if (this.activeUrl === replyUrl && (this.abortController || this.reconnectTimer)) {
      return
    }
    this.stop()
    this.activeUrl = replyUrl
    this.backoffMs = 2_000
    void this.connectLoop(replyUrl)
  }

  stop(): void {
    this.activeUrl = null
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    if (this.abortController) {
      try {
        this.abortController.abort()
      } catch {
        // ignore
      }
      this.abortController = null
    }
    this.setConnected(false)
  }

  dispose(): void {
    this.disposed = true
    this.stop()
  }

  private setConnected(next: boolean): void {
    if (this.connected === next) return
    this.connected = next
    this.deps.onConnectionChanged?.(next)
  }

  /** Parse and execute one ntfy JSON event message (exposed for deterministic unit tests). */
  async handleNtfyEventLine(dataJson: string): Promise<{ readonly handled: boolean; readonly summary?: string }> {
    let envelope: { readonly id?: string; readonly event?: string; readonly message?: string }
    try {
      envelope = JSON.parse(dataJson) as { id?: string; event?: string; message?: string }
    } catch {
      return { handled: false }
    }
    if (envelope.event !== 'message' || typeof envelope.message !== 'string') {
      return { handled: false }
    }
    if (envelope.id) {
      if (this.seenMessageIds.has(envelope.id)) return { handled: false }
      this.seenMessageIds.add(envelope.id)
      if (this.seenMessageIds.size > 200) {
        const first = this.seenMessageIds.values().next().value
        if (first) this.seenMessageIds.delete(first)
      }
    }

    let cmd: Partial<RemoteActionCommand>
    try {
      cmd = JSON.parse(envelope.message) as Partial<RemoteActionCommand>
    } catch {
      return { handled: false }
    }
    if (
      cmd.v !== 1 ||
      typeof cmd.taskId !== 'string' ||
      !cmd.taskId.trim() ||
      typeof cmd.action !== 'string' ||
      !VALID_ACTIONS.has(cmd.action as RemoteActionKind) ||
      typeof cmd.sig !== 'string'
    ) {
      return { handled: false }
    }

    const cfg = this.deps.getPushConfig()
    const secret = cfg.ntfyReplySecret?.trim() || ''
    const validCmd: RemoteActionCommand = {
      v: 1,
      taskId: cmd.taskId.trim(),
      action: cmd.action as RemoteActionKind,
      ...(typeof cmd.delaySec === 'number' && Number.isFinite(cmd.delaySec) && cmd.delaySec > 0
        ? { delaySec: Math.trunc(cmd.delaySec) }
        : {}),
      sig: cmd.sig,
    }
    if (!verifyNtfyActionSignature(secret, validCmd)) {
      this.log('warn', `收到无效签名的 ntfy 远程控制指令，已丢弃 (taskId=${validCmd.taskId})`)
      return { handled: false }
    }

    const res = await this.deps.onRemoteCommand(validCmd)
    return { handled: res.ok, summary: res.summary }
  }

  private async connectLoop(replyUrl: string): Promise<void> {
    if (this.disposed || this.activeUrl !== replyUrl) return
    const controller = new AbortController()
    this.abortController = controller
    const cfg = this.deps.getPushConfig()
    const headers: Record<string, string> = { Accept: 'text/event-stream' }
    if (cfg.secretOrToken.trim()) {
      headers.Authorization = `Bearer ${cfg.secretOrToken.trim()}`
    }

    try {
      const res = await this.fetchFn(`${replyUrl}/sse`, {
        method: 'GET',
        headers,
        signal: controller.signal,
      })
      if (!res.ok || !res.body) {
        throw new Error(`HTTP ${res.status}`)
      }
      this.backoffMs = 2_000
      this.setConnected(true)

      const reader = res.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      while (!this.disposed && this.activeUrl === replyUrl) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        let idx = buffer.indexOf('\n')
        while (idx !== -1) {
          const line = buffer.slice(0, idx).replace(/\r$/, '')
          buffer = buffer.slice(idx + 1)
          if (line.startsWith('data:')) {
            const payload = line.slice(5).trim()
            if (payload) {
              await this.handleNtfyEventLine(payload).catch(() => {})
            }
          }
          idx = buffer.indexOf('\n')
        }
      }
    } catch {
      // reconnect below
    } finally {
      if (this.abortController === controller) {
        this.abortController = null
      }
      this.setConnected(false)
    }

    if (!this.disposed && this.activeUrl === replyUrl) {
      const delay = this.backoffMs
      this.backoffMs = Math.min(60_000, Math.round(this.backoffMs * 1.8))
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null
        void this.connectLoop(replyUrl)
      }, delay)
      if (typeof this.reconnectTimer.unref === 'function') this.reconnectTimer.unref()
    }
  }
}

/** Singleton reactive client store backed by DSH Host WS + REST API. */

import {
  DEFAULT_SETTINGS,
  NOTIFY_TEST_PATH,
  PAIR_PATH,
  SETTINGS_PATH,
  TASKS_PATH,
  WS_PATH,
  type HostWsMessage,
  type PairingSessionView,
  type PushNotificationConfig,
  type WakeupSettings,
  type WakeupTask,
} from '../shared/types.ts'
import { resolveHttpUrl, resolveWsUrl } from './transport-url.ts'

export interface ClientSnapshot {
  readonly tasks: readonly WakeupTask[]
  readonly settings: WakeupSettings
  readonly pairing: PairingSessionView | null
  readonly keepAwakeActive: boolean
  readonly inQuietHours: boolean
  readonly remoteControlConnected: boolean
  readonly inboxDir: string
  readonly connected: boolean
  readonly loading: boolean
  readonly clockOffsetMs: number
  readonly error: string | null
}

type Listener = () => void

const TERMINAL = new Set(['completed', 'cancelled', 'tripped', 'missed'])

function sortTasks(list: readonly WakeupTask[]): WakeupTask[] {
  return [...list].sort((a, b) => {
    const aActive = !TERMINAL.has(a.status)
    const bActive = !TERMINAL.has(b.status)
    if (aActive !== bActive) return aActive ? -1 : 1
    if (a.nextWakeAt !== null && b.nextWakeAt !== null && a.nextWakeAt !== b.nextWakeAt) {
      return a.nextWakeAt - b.nextWakeAt
    }
    return b.updatedAt - a.updatedAt
  })
}

function showDesktopNotification(title: string, body: string): void {
  if (typeof Notification === 'undefined') return
  try {
    if (Notification.permission === 'granted') {
      new Notification(title, { body })
    }
  } catch {
    // ignore notification errors in headless/restricted environments
  }
}

class WakeupClientStore {
  private snapshot: ClientSnapshot = {
    tasks: [],
    settings: { ...DEFAULT_SETTINGS },
    pairing: null,
    keepAwakeActive: false,
    inQuietHours: false,
    remoteControlConnected: false,
    inboxDir: '',
    connected: false,
    loading: true,
    clockOffsetMs: 0,
    error: null,
  }
  private readonly listeners = new Set<Listener>()
  private ws: WebSocket | null = null
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private disconnectTimer: ReturnType<typeof setTimeout> | null = null
  private inFlightRefresh: Promise<void> | null = null
  private backoffMs = 1000
  private refCount = 0

  readonly getSnapshot = (): ClientSnapshot => this.snapshot

  getServerNow(): number {
    return Date.now() + this.snapshot.clockOffsetMs
  }

  readonly subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener)
    this.refCount += 1
    if (this.disconnectTimer) {
      clearTimeout(this.disconnectTimer)
      this.disconnectTimer = null
    }
    if (this.refCount === 1) {
      if (this.snapshot.loading && (!this.ws || this.ws.readyState !== WebSocket.OPEN)) {
        void this.refresh()
      }
      if (!this.ws || (this.ws.readyState !== WebSocket.OPEN && this.ws.readyState !== WebSocket.CONNECTING)) {
        this.connectWs()
      }
    }
    return () => {
      if (!this.listeners.delete(listener)) return
      this.refCount = Math.max(0, this.refCount - 1)
      if (this.refCount === 0 && !this.disconnectTimer) {
        // Grace period prevents tearing down/recreating WS on transient route or React StrictMode remounts
        this.disconnectTimer = setTimeout(() => {
          this.disconnectTimer = null
          if (this.refCount === 0) {
            this.disconnectWs()
          }
        }, 500)
      }
    }
  }

  private emit(patch: Partial<ClientSnapshot>): void {
    const prev = this.snapshot
    let changed = false
    for (const key of Object.keys(patch) as Array<keyof ClientSnapshot>) {
      if (key === 'clockOffsetMs') {
        const nextVal = patch.clockOffsetMs
        if (typeof nextVal === 'number' && Math.abs(nextVal - prev.clockOffsetMs) >= 1000) {
          changed = true
          break
        }
        continue
      }
      if (!Object.is(prev[key], patch[key])) {
        changed = true
        break
      }
    }
    if (!changed) return
    this.snapshot = { ...prev, ...patch }
    for (const listener of this.listeners) {
      listener()
    }
  }

  async refresh(): Promise<void> {
    if (this.inFlightRefresh) return this.inFlightRefresh
    const task = (async () => {
      try {
        const res = await fetch(resolveHttpUrl(TASKS_PATH), { cache: 'no-store' })
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        const data = (await res.json()) as {
          readonly tasks?: readonly WakeupTask[]
          readonly settings?: WakeupSettings
          readonly inboxDir?: string
          readonly remoteControlConnected?: boolean
          readonly serverNow?: number
        }
        this.emit({
          tasks: sortTasks(data.tasks ?? []),
          settings: data.settings ?? this.snapshot.settings,
          ...(typeof data.inboxDir === 'string' ? { inboxDir: data.inboxDir } : {}),
          ...(typeof data.remoteControlConnected === 'boolean'
            ? { remoteControlConnected: data.remoteControlConnected }
            : {}),
          clockOffsetMs: typeof data.serverNow === 'number' ? data.serverNow - Date.now() : this.snapshot.clockOffsetMs,
          loading: false,
          error: null,
        })
      } catch (err) {
        this.emit({
          loading: false,
          error: err instanceof Error ? err.message : String(err),
        })
      } finally {
        this.inFlightRefresh = null
      }
    })()
    this.inFlightRefresh = task
    return task
  }

  async sendTaskAction(body: Record<string, unknown>): Promise<{ readonly ok: boolean; readonly error?: string }> {
    try {
      const res = await fetch(resolveHttpUrl(TASKS_PATH), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      const data = (await res.json().catch(() => ({}))) as { readonly ok?: boolean; readonly error?: string }
      if (!res.ok || data.ok === false) {
        return { ok: false, error: data.error || `HTTP ${res.status}` }
      }
      if (!this.snapshot.connected) {
        await this.refresh()
      }
      return { ok: true }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  async updateSettings(patch: Partial<WakeupSettings>): Promise<{ readonly ok: boolean; readonly settings?: WakeupSettings; readonly error?: string }> {
    try {
      const res = await fetch(resolveHttpUrl(SETTINGS_PATH), {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(patch),
      })
      const data = (await res.json().catch(() => ({}))) as {
        readonly ok?: boolean
        readonly settings?: WakeupSettings
        readonly error?: string
      }
      if (!res.ok || data.ok === false) {
        return { ok: false, error: data.error || `HTTP ${res.status}` }
      }
      if (data.settings) {
        this.emit({ settings: data.settings })
      }
      return { ok: true, settings: data.settings }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  async exportTaskReport(
    taskId: string,
  ): Promise<{ readonly ok: boolean; readonly markdown?: string; readonly error?: string }> {
    try {
      const res = await fetch(resolveHttpUrl(TASKS_PATH), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'export_report', taskId }),
      })
      const data = (await res.json().catch(() => ({}))) as {
        readonly ok?: boolean
        readonly markdown?: string
        readonly error?: string
      }
      if (!res.ok || data.ok === false || typeof data.markdown !== 'string') {
        return { ok: false, error: data.error || `HTTP ${res.status}` }
      }
      return { ok: true, markdown: data.markdown }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  async snoozeTask(
    taskId: string,
    delaySec = 30,
    reason?: string,
  ): Promise<{ readonly ok: boolean; readonly error?: string }> {
    return this.sendTaskAction({ action: 'snooze', taskId, delaySec, ...(reason ? { reason } : {}) })
  }

  async testPushNotification(
    push?: PushNotificationConfig,
  ): Promise<{ readonly ok: boolean; readonly provider?: string; readonly error?: string }> {
    try {
      const res = await fetch(resolveHttpUrl(NOTIFY_TEST_PATH), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(push ? { push } : {}),
      })
      const data = (await res.json().catch(() => ({}))) as {
        readonly ok?: boolean
        readonly provider?: string
        readonly error?: string
      }
      if (!res.ok || data.ok === false) {
        return { ok: false, provider: data.provider, error: data.error || `HTTP ${res.status}` }
      }
      return { ok: true, provider: data.provider }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  async sendPairAction(
    body: Record<string, unknown>,
  ): Promise<{ readonly ok: boolean; readonly pairing?: PairingSessionView | null; readonly error?: string }> {
    try {
      const res = await fetch(resolveHttpUrl(PAIR_PATH), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      const data = (await res.json().catch(() => ({}))) as {
        readonly ok?: boolean
        readonly pairing?: PairingSessionView | null
        readonly settings?: WakeupSettings
        readonly error?: string
      }
      if (!res.ok || data.ok === false) {
        return { ok: false, error: data.error || `HTTP ${res.status}` }
      }
      this.emit({
        pairing: data.pairing ?? null,
        ...(data.settings ? { settings: data.settings } : {}),
      })
      return { ok: true, pairing: data.pairing ?? null }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  private connectWs(): void {
    if (typeof WebSocket === 'undefined' || this.refCount === 0) return
    this.disconnectWs(false)
    try {
      const socket = new WebSocket(resolveWsUrl(WS_PATH))
      this.ws = socket
      socket.onopen = () => {
        if (this.ws !== socket) return
        this.backoffMs = 1000
        this.emit({ connected: true, error: null })
      }
      socket.onmessage = (ev) => {
        if (this.ws !== socket || typeof ev.data !== 'string') return
        try {
          const msg = JSON.parse(ev.data) as HostWsMessage
          this.handleMessage(msg)
        } catch {
          // ignore malformed frames
        }
      }
      socket.onclose = () => {
        if (this.ws !== socket) return
        this.ws = null
        this.emit({ connected: false })
        this.scheduleReconnect()
      }
      socket.onerror = () => {
        // close event will schedule reconnect
      }
    } catch {
      this.scheduleReconnect()
    }
  }

  private scheduleReconnect(): void {
    if (this.refCount === 0 || this.reconnectTimer) return
    const delay = this.backoffMs
    this.backoffMs = Math.min(15_000, Math.round(this.backoffMs * 1.6))
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      this.connectWs()
    }, delay)
  }

  private disconnectWs(clearReconnect = true): void {
    if (clearReconnect && this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    if (this.ws) {
      const old = this.ws
      this.ws = null
      try {
        old.close()
      } catch {
        // ignore
      }
    }
  }

  private handleMessage(msg: HostWsMessage): void {
    if (msg.type === 'snapshot') {
      this.emit({
        tasks: sortTasks(msg.tasks),
        settings: msg.settings,
        keepAwakeActive: Boolean(msg.keepAwakeActive),
        inQuietHours: Boolean(msg.inQuietHours),
        ...(typeof msg.remoteControlConnected === 'boolean'
          ? { remoteControlConnected: msg.remoteControlConnected }
          : {}),
        ...(typeof msg.inboxDir === 'string' ? { inboxDir: msg.inboxDir } : {}),
        clockOffsetMs: msg.serverNow - Date.now(),
        loading: false,
        error: null,
      })
      return
    }
    if (msg.type === 'task_updated') {
      const rest = this.snapshot.tasks.filter((t) => t.id !== msg.task.id)
      this.emit({
        tasks: sortTasks([...rest, msg.task]),
        ...(typeof msg.keepAwakeActive === 'boolean' ? { keepAwakeActive: msg.keepAwakeActive } : {}),
        clockOffsetMs: msg.serverNow - Date.now(),
      })
      return
    }
    if (msg.type === 'task_deleted') {
      this.emit({
        tasks: this.snapshot.tasks.filter((t) => t.id !== msg.taskId),
        clockOffsetMs: msg.serverNow - Date.now(),
      })
      return
    }
    if (msg.type === 'settings_updated') {
      this.emit({
        settings: msg.settings,
        clockOffsetMs: msg.serverNow - Date.now(),
      })
      return
    }
    if (msg.type === 'pairing_updated') {
      this.emit({
        pairing: msg.pairing,
        clockOffsetMs: msg.serverNow - Date.now(),
      })
      return
    }
    if (msg.type === 'notification') {
      if (this.snapshot.settings.desktopNotifications) {
        showDesktopNotification(msg.title, msg.body)
      }
    }
  }
}

export const wakeupClientStore = new WakeupClientStore()

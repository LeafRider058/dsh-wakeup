/** Full DSH Client Plugin entry for dsh-wakeup with idempotent cleanup and re-entry safety. */

import type { ReactNode } from 'react'
import { PLUGIN_ID, TAB_KIND } from '../shared/types.ts'
import { WakeupHeaderBadge } from './components/WakeupHeaderBadge.tsx'
import { WakeupIcon } from './components/WakeupIcon.tsx'
import { WakeupPanel, type WakeupPanelProps } from './components/WakeupPanel.tsx'
import { WakeupSettingsSection } from './components/WakeupSettingsSection.tsx'

export const name = PLUGIN_ID
export const inject = ['slots', 'sidebarRight', 'sidebarRightTabs']

export interface ClientContextLike {
  slots: {
    inject(slotName: string, factory: () => () => void): () => void
    register(options: Record<string, unknown>, component: unknown): () => void
  }
  sidebarRight?: {
    openTab?(
      kind: string,
      options?: {
        readonly params?: Record<string, unknown>
        readonly revealIfOpened?: boolean
        readonly preferNewPane?: boolean
      },
    ): void
    focus?(tabId: string): void
    isExpanded?(): boolean
    toggleExpanded?(): void
    openTabs?: {
      getSnapshot(): readonly { readonly sessionId: string; readonly tabId: string; readonly kind: string }[]
    }
    mounted?: {
      getSnapshot(): string | undefined
      subscribe?(listener: () => void): () => void
    }
  }
  sidebarRightTabs: {
    register(definition: Record<string, unknown>): () => void
  }
  effect(fn: () => (() => void) | void, label?: string): () => void
}

const GLOBAL_DISPOSE_KEY = '__dsh_wakeup_client_dispose__'

function readGlobalDispose(): (() => void) | undefined {
  const g = globalThis as Record<string, unknown>
  return typeof g[GLOBAL_DISPOSE_KEY] === 'function' ? (g[GLOBAL_DISPOSE_KEY] as () => void) : undefined
}

function writeGlobalDispose(fn: (() => void) | undefined): void {
  const g = globalThis as Record<string, unknown>
  if (fn) g[GLOBAL_DISPOSE_KEY] = fn
  else delete g[GLOBAL_DISPOSE_KEY]
}

function WakeupTabTitle(): ReactNode {
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
      <WakeupIcon size={14} />
      <span>任务守望</span>
    </span>
  )
}

function WakeupSettingsIcon({ size = 16 }: { readonly size?: number }): ReactNode {
  return <WakeupIcon size={size} />
}

export function apply(ctx: ClientContextLike): void {
  const openOrFocusPanel = (sessionId?: string): void => {
    const activeSession = sessionId || ctx.sidebarRight?.mounted?.getSnapshot?.()
    const existing = ctx.sidebarRight?.openTabs?.getSnapshot?.().find(
      (t) => t.kind === TAB_KIND && (!activeSession || t.sessionId === activeSession),
    )
    if (existing) {
      ctx.sidebarRight?.focus?.(existing.tabId)
      if (typeof ctx.sidebarRight?.isExpanded === 'function' && !ctx.sidebarRight.isExpanded()) {
        ctx.sidebarRight.toggleExpanded?.()
      }
      return
    }
    ctx.sidebarRight?.openTab?.(TAB_KIND, { revealIfOpened: true })
  }

  ctx.effect(() => {
    // Clean up any previous client mount first (prevents duplicate registration on plugin page hot-sync)
    const prevDispose = readGlobalDispose()
    if (prevDispose) {
      writeGlobalDispose(undefined)
      try {
        prevDispose()
      } catch {
        // ignore stale disposer errors
      }
    }

    const disposers: Array<() => void> = []
    let disposed = false

    const cleanup = (): void => {
      if (disposed) return
      disposed = true
      if (readGlobalDispose() === cleanup) {
        writeGlobalDispose(undefined)
      }
      for (let i = disposers.length - 1; i >= 0; i -= 1) {
        try {
          disposers[i]()
        } catch {
          // ignore cleanup errors
        }
      }
      disposers.length = 0
    }

    const safeMount = (fn: () => (() => void) | void, ignoreAlreadyRegistered = false): void => {
      try {
        const d = fn()
        if (typeof d === 'function') disposers.push(d)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        if (ignoreAlreadyRegistered && /already registered/i.test(msg)) {
          return
        }
        // Optional slot failures must not leak prior registrations or break plugin sync
        if (typeof console !== 'undefined' && typeof console.warn === 'function') {
          console.warn(`[dsh-wakeup] client mount warning: ${msg}`)
        }
      }
    }

    try {
      safeMount(
        () =>
          ctx.sidebarRightTabs.register({
            id: PLUGIN_ID,
            kind: TAB_KIND,
            multiple: false,
            keepMounted: true,
            priority: 'extension',
            title: () => '任务守望',
            guide: [
              {
                id: 'open',
                order: 30,
                title: () => '任务守望 (Wakeup)',
                description: () => '查看长任务定时唤醒倒计时、探针与进度轨迹',
                icon: WakeupIcon,
              },
            ],
          }),
        true,
      )

      safeMount(
        () =>
          ctx.slots.inject('sidebar.right.pane.tab', () =>
            ctx.slots.register(
              {
                name: 'sidebar.right.pane.tab',
                key: PLUGIN_ID,
                inject: (sessionId: string): WakeupPanelProps => ({ sessionId }),
              },
              WakeupPanel as unknown as (props: WakeupPanelProps) => unknown,
            ),
          ),
        true,
      )

      safeMount(
        () =>
          ctx.slots.inject('sidebar.right.pane.tab.title', () =>
            ctx.slots.register(
              {
                name: 'sidebar.right.pane.tab.title',
                key: PLUGIN_ID,
              },
              WakeupTabTitle,
            ),
          ),
        true,
      )

      // Mount header badge using DSH 0.3.0-rc.5 `id + order + label` slot contract
      safeMount(
        () =>
          ctx.slots.inject('conversation.session.header.utilities', () =>
            ctx.slots.register(
              {
                name: 'conversation.session.header.utilities',
                id: 'dsh-wakeup-header-badge',
                order: 35,
                label: '任务守望',
                inject: (sessionId: string) => ({ sessionId }),
              },
              (props?: { readonly sessionId?: string }) => (
                <WakeupHeaderBadge
                  sessionId={props?.sessionId ?? ctx.sidebarRight?.mounted?.getSnapshot?.()}
                  onOpenPanel={() => openOrFocusPanel(props?.sessionId)}
                />
              ),
            ),
          ),
        true,
      )

      safeMount(
        () =>
          ctx.slots.inject('settings.section', () =>
            ctx.slots.register(
              {
                name: 'settings.section',
                id: 'wakeup',
                order: 48,
                label: () => '长任务守望',
              },
              WakeupSettingsSection,
            ),
          ),
        true,
      )

      safeMount(
        () =>
          ctx.slots.inject('settings.section.icon', () =>
            ctx.slots.register(
              {
                name: 'settings.section.icon',
                id: 'wakeup',
                order: 0,
              },
              WakeupSettingsIcon as unknown as (props: { readonly size?: number }) => unknown,
            ),
          ),
        true,
      )

      writeGlobalDispose(cleanup)
      return cleanup
    } catch (err) {
      cleanup()
      throw err
    }
  }, 'dsh-wakeup: client')
}

export default { name, inject, apply }

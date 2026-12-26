/** Compact countdown badge with 15s imminent-wakeup warning (+10m click) and typing-deference guard. */

import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { formatCountdownMs } from '../../shared/time.ts'
import { wakeupClientStore } from '../api-client.ts'
import { pickText, useWakeupLocale } from '../i18n.ts'
import { ensureStyles } from '../styles.ts'
import { WakeupIcon } from './WakeupIcon.tsx'

export interface WakeupHeaderBadgeProps {
  readonly sessionId?: string
  readonly onOpenPanel?: () => void
}

const IMMINENT_WARN_MS = 15_000
const TYPING_DEFER_WINDOW_MS = 4_000
const TYPING_DEFER_THRESHOLD_MS = 5_000

function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || typeof (target as HTMLElement).tagName !== 'string') return false
  const el = target as HTMLElement
  const tag = el.tagName.toLowerCase()
  if (tag === 'textarea' || tag === 'input') return true
  if (el.isContentEditable) return true
  return false
}

export function WakeupHeaderBadge({ sessionId, onOpenPanel }: WakeupHeaderBadgeProps): ReactNode {
  const locale = useWakeupLocale()
  const snap = useSyncExternalStore(wakeupClientStore.subscribe, wakeupClientStore.getSnapshot)
  const [nowTick, setNowTick] = useState(() => wakeupClientStore.getServerNow())
  const lastTypingAtRef = useRef(0)
  const lastAutoSnoozeRef = useRef<Record<string, number>>({})

  useEffect(() => {
    ensureStyles()
  }, [])

  const active = snap.tasks.filter(
    (t) =>
      (!sessionId || t.sessionId === sessionId) &&
      (t.status === 'armed' || t.status === 'waking'),
  )

  const nextArmed = active
    .filter((t) => t.status === 'armed' && t.nextWakeAt !== null)
    .sort((a, b) => (a.nextWakeAt ?? 0) - (b.nextWakeAt ?? 0))[0]

  // Track active typing in composer/inputs to gently auto-defer imminent wakeups by 30s
  useEffect(() => {
    if (typeof document === 'undefined' || active.length === 0) return
    const onKeyDown = (ev: KeyboardEvent): void => {
      if (isEditableTarget(ev.target)) {
        lastTypingAtRef.current = Date.now()
      }
    }
    document.addEventListener('keydown', onKeyDown, true)
    return () => document.removeEventListener('keydown', onKeyDown, true)
  }, [active.length])

  useEffect(() => {
    if (!nextArmed || nextArmed.nextWakeAt === null) return
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return
      const serverNow = wakeupClientStore.getServerNow()
      setNowTick(serverNow)
      if (
        snap.settings.globalEnabled &&
        nextArmed &&
        nextArmed.nextWakeAt !== null
      ) {
        const remMs = nextArmed.nextWakeAt - serverNow
        const typingRecently = Date.now() - lastTypingAtRef.current <= TYPING_DEFER_WINDOW_MS
        const lastSnoozed = lastAutoSnoozeRef.current[nextArmed.id] ?? 0
        if (
          typingRecently &&
          remMs > 0 &&
          remMs <= TYPING_DEFER_THRESHOLD_MS &&
          Date.now() - lastSnoozed > 20_000
        ) {
          lastAutoSnoozeRef.current[nextArmed.id] = Date.now()
          void wakeupClientStore.snoozeTask(nextArmed.id, 30, '检测到正在输入，自动礼让延后')
        }
      }
    }, 1000)
    return () => clearInterval(timer)
  }, [nextArmed?.id, nextArmed?.nextWakeAt, snap.settings.globalEnabled])

  if (active.length === 0) return null

  const remainingMs = nextArmed && nextArmed.nextWakeAt !== null ? nextArmed.nextWakeAt - nowTick : null
  const isImminent =
    snap.settings.globalEnabled &&
    remainingMs !== null &&
    remainingMs > 0 &&
    remainingMs <= IMMINENT_WARN_MS

  const label = !snap.settings.globalEnabled
    ? pickText(locale, `守望已暂停 (${active.length})`, `Wakeup Paused (${active.length})`)
    : isImminent && remainingMs !== null
      ? pickText(locale, `${Math.ceil(remainingMs / 1000)}s 后唤醒 · 点此+10m`, `Waking in ${Math.ceil(remainingMs / 1000)}s · +10m`)
      : nextArmed && remainingMs !== null
        ? pickText(
            locale,
            `守望 ${formatCountdownMs(remainingMs)}${active.length > 1 ? ` (+${active.length - 1})` : ''}`,
            `Wake ${formatCountdownMs(remainingMs)}${active.length > 1 ? ` (+${active.length - 1})` : ''}`,
          )
        : pickText(locale, `已唤醒 (${active.length})`, `Waking (${active.length})`)

  const handleClick = (): void => {
    if (isImminent && nextArmed) {
      void wakeupClientStore.snoozeTask(nextArmed.id, 600, '顶栏 15s 预告点击延后')
      return
    }
    onOpenPanel?.()
  }

  return (
    <button
      type="button"
      className={`dw-header-badge ${isImminent ? 'dw-header-badge-soon' : ''}`}
      title={
        isImminent && nextArmed
          ? `「${nextArmed.title}」即将自动唤醒，点击立即延后 10 分钟`
          : nextArmed
            ? `下次唤醒：${nextArmed.title}（点击打开任务守望面板）`
            : '打开任务守望面板'
      }
      onClick={handleClick}
    >
      <WakeupIcon size={12} />
      <span>{label}</span>
    </button>
  )
}

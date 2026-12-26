/** Zero-config ntfy QR onboarding manager (local random high-entropy topic, instant scan-to-subscribe). */

import { randomBytes } from 'node:crypto'
import type { PairingSessionView, PushNotificationConfig } from '../shared/types.ts'

export interface PairingManagerDeps {
  readonly getPushConfig: () => PushNotificationConfig
  readonly savePushConfig: (patch: Partial<PushNotificationConfig>) => PushNotificationConfig
  readonly onSessionChanged?: (session: PairingSessionView | null) => void
  readonly log?: (level: 'info' | 'warn' | 'error', message: string) => void
}

export class QrPairingManager {
  private readonly deps: PairingManagerDeps
  private current: PairingSessionView | null = null

  constructor(deps: PairingManagerDeps) {
    this.deps = deps
  }

  getSession(): PairingSessionView | null {
    return this.current
  }

  cancel(emitUpdate = true): void {
    if (this.current) {
      this.current = null
      if (emitUpdate) this.deps.onSessionChanged?.(null)
    }
  }

  dispose(): void {
    this.current = null
  }

  /** Generate or reuse a high-entropy ntfy topic URL and immediately save it for instant QR subscription. */
  startNtfy(opts?: { readonly serverBase?: string; readonly regenerate?: boolean }): PairingSessionView {
    const existing = this.deps.getPushConfig()
    const base = (opts?.serverBase?.trim() || 'https://ntfy.sh').replace(/\/+$/, '')
    const savedNtfyUrl =
      existing.profiles?.ntfy?.webhookUrl?.trim() ||
      (existing.provider === 'ntfy' ? existing.webhookUrl.trim() : '')

    const topicUrl = !opts?.regenerate && savedNtfyUrl
      ? savedNtfyUrl
      : `${base}/dsh-wakeup-${randomBytes(8).toString('hex')}`

    const replyTopic = !opts?.regenerate && existing.ntfyReplyTopic?.trim()
      ? existing.ntfyReplyTopic.trim()
      : `dsh-wakeup-reply-${randomBytes(8).toString('hex')}`
    const replySecret = !opts?.regenerate && existing.ntfyReplySecret?.trim()
      ? existing.ntfyReplySecret.trim()
      : randomBytes(16).toString('hex')

    this.deps.savePushConfig({
      enabled: true,
      provider: 'ntfy',
      webhookUrl: topicUrl,
      secretOrToken: existing.profiles?.ntfy?.secretOrToken ?? (existing.provider === 'ntfy' ? existing.secretOrToken : ''),
      chatId: '',
      ntfyRemoteControl: existing.ntfyRemoteControl ?? true,
      ntfyReplyTopic: replyTopic,
      ntfyReplySecret: replySecret,
    })

    const session: PairingSessionView = {
      id: `pair_${randomBytes(6).toString('hex')}`,
      mode: 'ntfy',
      status: 'completed',
      qrText: topicUrl,
      displayUrl: topicUrl,
      expiresAt: Date.now() + 24 * 60 * 60 * 1000,
      message: '已自动生成专属加密频道并保存。用手机 ntfy App 扫一扫订阅（或浏览器打开链接），完成后点下方“发送测试通知”验证。',
      resultProvider: 'ntfy',
    }
    this.current = session
    this.deps.onSessionChanged?.(session)
    return session
  }
}

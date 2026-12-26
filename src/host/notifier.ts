/** Multi-channel off-screen push notifier: ntfy, WxPusher, Telegram, Feishu, DingTalk, WeCom, Bark, PushPlus, and custom Webhook. */

import { createHmac } from 'node:crypto'
import type { PushNotificationConfig, TaskOutcome, WakeupTask } from '../shared/types.ts'
import { buildNtfyActionsHeader } from './ntfy-remote.ts'

export type PushEventKind = 'completed' | 'needs_human' | 'tripped' | 'wakeup' | 'test'

export interface PushMessagePayload {
  readonly event: PushEventKind
  readonly title: string
  readonly body: string
  readonly taskId?: string
  readonly sessionId?: string
  readonly status?: string
  readonly outcome?: TaskOutcome
}

export interface PushSendResult {
  readonly ok: boolean
  readonly provider: string
  readonly status?: number
  readonly error?: string
}

type FetchLike = typeof fetch

const PUSH_TIMEOUT_MS = 10_000

function buildFeishuSign(secret: string, timestampSec: string): string {
  const stringToSign = `${timestampSec}\n${secret}`
  return createHmac('sha256', stringToSign).update('').digest('base64')
}

function buildDingtalkSignedUrl(baseUrl: string, secret: string, timestampMs: number): string {
  const stringToSign = `${timestampMs}\n${secret}`
  const sign = encodeURIComponent(createHmac('sha256', secret).update(stringToSign).digest('base64'))
  const sep = baseUrl.includes('?') ? '&' : '?'
  return `${baseUrl}${sep}timestamp=${timestampMs}&sign=${sign}`
}

export function shouldSendPush(config: PushNotificationConfig, event: PushEventKind): boolean {
  if (!config.enabled && event !== 'test') return false
  if (event === 'test') return true
  if (event === 'completed') return config.notifyOnCompleted
  if (event === 'needs_human') return config.notifyOnNeedsHuman
  if (event === 'tripped') return config.notifyOnTripped
  if (event === 'wakeup') return config.notifyOnWakeup
  return false
}

function encodeRfc2047Utf8(text: string): string {
  if (/^[\x20-\x7e]*$/.test(text)) return text
  return `=?UTF-8?B?${Buffer.from(text, 'utf8').toString('base64')}?=`
}

export function buildPushRequest(
  config: PushNotificationConfig,
  msg: PushMessagePayload,
  nowMs = Date.now(),
): { readonly url: string; readonly init: RequestInit } {
  const fullText = `${msg.title}\n${msg.body}`
  const headers: Record<string, string> = { 'content-type': 'application/json; charset=utf-8' }

  switch (config.provider) {
    case 'ntfy': {
      const raw = config.webhookUrl.trim()
      if (!raw) throw new Error('请先点击“生成扫码订阅二维码”或填写 ntfy 频道地址')
      const url = /^https?:\/\//i.test(raw)
        ? raw
        : raw.startsWith('ntfy://')
          ? raw.replace(/^ntfy:\/\//i, 'https://')
          : `https://ntfy.sh/${raw.replace(/^\/+/, '')}`
      const ntfyHeaders: Record<string, string> = {
        'content-type': 'text/plain; charset=utf-8',
        Title: encodeRfc2047Utf8(msg.title),
        Priority: msg.event === 'tripped' || msg.event === 'needs_human' ? '4' : '3',
        Tags: msg.event === 'tripped' ? 'rotating_light' : msg.event === 'needs_human' ? 'warning' : 'bell',
      }
      if (config.secretOrToken.trim()) {
        ntfyHeaders.Authorization = `Bearer ${config.secretOrToken.trim()}`
      }
      const actionsHeader = buildNtfyActionsHeader(config, msg)
      if (actionsHeader) {
        ntfyHeaders.Actions = actionsHeader
      }
      return { url, init: { method: 'POST', headers: ntfyHeaders, body: msg.body } }
    }

    case 'wxpusher': {
      if (!config.secretOrToken.trim()) throw new Error('请先配置 WxPusher appToken (AT_...)')
      const uids = config.chatId
        .split(/[\s,;]+/)
        .map((s) => s.trim())
        .filter(Boolean)
      if (uids.length === 0) throw new Error('请先用微信扫码绑定获取 UID（或手动填写 UID_...）')
      const url = config.webhookUrl.trim() || 'https://wxpusher.zjiecode.com/api/send/message'
      const body = {
        appToken: config.secretOrToken.trim(),
        summary: msg.title.slice(0, 96),
        content: fullText,
        contentType: 1,
        uids,
      }
      return { url, init: { method: 'POST', headers, body: JSON.stringify(body) } }
    }

    case 'feishu': {
      if (!config.webhookUrl) throw new Error('请先配置飞书机器人 Webhook URL')
      const body: Record<string, unknown> = {
        msg_type: 'text',
        content: { text: fullText },
      }
      if (config.secretOrToken) {
        const ts = String(Math.floor(nowMs / 1000))
        body.timestamp = ts
        body.sign = buildFeishuSign(config.secretOrToken, ts)
      }
      return { url: config.webhookUrl, init: { method: 'POST', headers, body: JSON.stringify(body) } }
    }

    case 'dingtalk': {
      if (!config.webhookUrl) throw new Error('请先配置钉钉机器人 Webhook URL')
      const url = config.secretOrToken
        ? buildDingtalkSignedUrl(config.webhookUrl, config.secretOrToken, nowMs)
        : config.webhookUrl
      const body = {
        msgtype: 'text',
        text: { content: fullText },
      }
      return { url, init: { method: 'POST', headers, body: JSON.stringify(body) } }
    }

    case 'wecom': {
      if (!config.webhookUrl) throw new Error('请先配置企业微信群机器人 Webhook URL')
      const body = {
        msgtype: 'markdown',
        markdown: { content: `**${msg.title}**\n${msg.body}` },
      }
      return { url: config.webhookUrl, init: { method: 'POST', headers, body: JSON.stringify(body) } }
    }

    case 'telegram': {
      if (!config.secretOrToken) throw new Error('请先配置 Telegram Bot Token')
      if (!config.chatId) throw new Error('请先配置 Telegram Chat ID')
      const apiBase = config.webhookUrl ? config.webhookUrl.replace(/\/$/, '') : 'https://api.telegram.org'
      const url = `${apiBase}/bot${config.secretOrToken}/sendMessage`
      const body = {
        chat_id: config.chatId,
        text: fullText,
      }
      return { url, init: { method: 'POST', headers, body: JSON.stringify(body) } }
    }

    case 'bark': {
      if (!config.webhookUrl) throw new Error('请先配置 Bark 推送 URL（如 https://api.day.app/<device_key>）')
      const body = {
        title: msg.title,
        body: msg.body,
        group: 'dsh-wakeup',
      }
      return { url: config.webhookUrl, init: { method: 'POST', headers, body: JSON.stringify(body) } }
    }

    case 'pushplus': {
      if (!config.secretOrToken) throw new Error('请先配置 PushPlus Token')
      const url = config.webhookUrl || 'https://www.pushplus.plus/send'
      const body = {
        token: config.secretOrToken,
        title: msg.title,
        content: msg.body,
        template: 'txt',
      }
      return { url, init: { method: 'POST', headers, body: JSON.stringify(body) } }
    }

    case 'webhook':
    default: {
      if (!config.webhookUrl) throw new Error('请先配置自定义 Webhook URL')
      if (config.secretOrToken) {
        headers.authorization = `Bearer ${config.secretOrToken}`
      }
      const body = {
        source: 'dsh-wakeup',
        event: msg.event,
        title: msg.title,
        body: msg.body,
        taskId: msg.taskId ?? null,
        sessionId: msg.sessionId ?? null,
        status: msg.status ?? null,
        outcome: msg.outcome ?? null,
        at: new Date(nowMs).toISOString(),
      }
      return { url: config.webhookUrl, init: { method: 'POST', headers, body: JSON.stringify(body) } }
    }
  }
}

export async function sendPushNotification(
  config: PushNotificationConfig,
  msg: PushMessagePayload,
  opts?: { readonly fetchImpl?: FetchLike; readonly nowMs?: number },
): Promise<PushSendResult> {
  if (!shouldSendPush(config, msg.event)) {
    return { ok: true, provider: config.provider }
  }
  const fetchFn = opts?.fetchImpl ?? fetch
  try {
    const { url, init } = buildPushRequest(config, msg, opts?.nowMs ?? Date.now())
    const parsed = new URL(url)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { ok: false, provider: config.provider, error: '推送地址必须使用 http 或 https 协议' }
    }
    const res = await fetchFn(parsed.toString(), {
      ...init,
      signal: AbortSignal.timeout(PUSH_TIMEOUT_MS),
    })
    if (!res.ok) {
      const snippet = (await res.text().catch(() => '')).slice(0, 240)
      return {
        ok: false,
        provider: config.provider,
        status: res.status,
        error: `HTTP ${res.status}${snippet ? `: ${snippet}` : ''}`,
      }
    }
    // Check JSON API-level error codes returned with HTTP 200 (WxPusher/Feishu/DingTalk/WeCom/PushPlus)
    const contentType = res.headers?.get?.('content-type') || ''
    if (contentType.includes('json')) {
      const json = (await res.json().catch(() => null)) as Record<string, unknown> | null
      if (json) {
        if (config.provider === 'wxpusher' && typeof json.code === 'number' && json.code !== 1000) {
          return { ok: false, provider: config.provider, status: res.status, error: String(json.msg || `code=${json.code}`) }
        }
        if (
          (config.provider === 'dingtalk' || config.provider === 'wecom') &&
          typeof json.errcode === 'number' &&
          json.errcode !== 0
        ) {
          return { ok: false, provider: config.provider, status: res.status, error: String(json.errmsg || `errcode=${json.errcode}`) }
        }
        if (config.provider === 'feishu' && typeof json.code === 'number' && json.code !== 0) {
          return { ok: false, provider: config.provider, status: res.status, error: String(json.msg || `code=${json.code}`) }
        }
        if (config.provider === 'pushplus' && typeof json.code === 'number' && json.code !== 200) {
          return { ok: false, provider: config.provider, status: res.status, error: String(json.msg || `code=${json.code}`) }
        }
      }
    }
    return { ok: true, provider: config.provider, status: res.status }
  } catch (err) {
    return {
      ok: false,
      provider: config.provider,
      error: err instanceof Error ? err.message : String(err),
    }
  }
}

export function buildTaskPushPayload(task: WakeupTask): PushMessagePayload {
  let event: PushEventKind = 'completed'
  let titlePrefix = '任务完成'
  if (task.status === 'tripped') {
    event = 'tripped'
    titlePrefix = '守望熔断告警'
  } else if (task.outcome === 'needs_human') {
    event = 'needs_human'
    titlePrefix = '需要人工确认'
  } else if (task.outcome === 'failed') {
    event = 'completed'
    titlePrefix = '任务失败'
  }

  const latestMetrics = task.metricsHistory.at(-1)?.values
  const lines = [
    `任务：${task.title} (${task.id})`,
    `状态：${task.status}${task.outcome ? ` / ${task.outcome}` : ''} | 已执行 ${task.wakeupCount}/${task.maxWakeups} 轮`,
    ...(task.outcomeSummary ? [`摘要：${task.outcomeSummary}`] : []),
    ...(latestMetrics ? [`最新数据：${JSON.stringify(latestMetrics)}`] : []),
  ]

  return {
    event,
    title: `[dsh-wakeup] ${titlePrefix}：${task.title}`,
    body: lines.join('\n'),
    taskId: task.id,
    sessionId: task.sessionId,
    status: task.status,
    outcome: task.outcome,
  }
}

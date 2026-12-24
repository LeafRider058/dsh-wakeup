/** Local loopback webhook handler allowing external training scripts to wake AI immediately. */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { HOOK_PATH, HOOK_PREFIX, type MetricValue } from '../shared/types.ts'
import { isLoopbackAddress, verifyWebhookToken } from './local-auth.ts'
import type { WakeupScheduler } from './scheduler.ts'
import type { WakeupStore } from './store.ts'

const MAX_WEBHOOK_BODY_BYTES = 32 * 1024

export function readRequestBody(req: IncomingMessage, maxBytes = MAX_WEBHOOK_BODY_BYTES): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    req.on('data', (chunk: Buffer) => {
      total += chunk.byteLength
      if (total > maxBytes) {
        reject(new Error('Request body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      resolve(Buffer.concat(chunks).toString('utf8'))
    })
    req.on('error', reject)
  })
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(JSON.stringify(payload))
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

export async function handleWebhookRequest(
  req: IncomingMessage,
  res: ServerResponse,
  deps: { readonly store: WakeupStore; readonly scheduler: WakeupScheduler },
): Promise<void> {
  if (req.method !== 'POST') {
    sendJson(res, 405, { ok: false, error: '仅支持 POST 请求' })
    return
  }

  if (!isLoopbackAddress(req.socket?.remoteAddress)) {
    sendJson(res, 403, { ok: false, error: 'Webhook 仅允许本机回环地址调用' })
    return
  }

  let parsedUrl: URL
  try {
    parsedUrl = new URL(req.url || '/', 'http://127.0.0.1')
  } catch {
    sendJson(res, 400, { ok: false, error: '无效的请求 URL' })
    return
  }

  const pathname = parsedUrl.pathname
  let taskId = ''
  if (pathname === HOOK_PATH) {
    taskId = parsedUrl.searchParams.get('taskId')?.trim() || parsedUrl.searchParams.get('id')?.trim() || ''
  } else if (pathname.startsWith(HOOK_PREFIX)) {
    taskId = decodeURIComponent(pathname.slice(HOOK_PREFIX.length)).split('/')[0]?.trim() || ''
  } else {
    sendJson(res, 404, { ok: false, error: '无效的 Webhook 路径' })
    return
  }

  if (!taskId) {
    sendJson(res, 400, { ok: false, error: '缺少 taskId' })
    return
  }

  const task = deps.store.getTask(taskId)
  if (!task) {
    sendJson(res, 404, { ok: false, error: `未找到任务: ${taskId}` })
    return
  }

  const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization : ''
  const bearerToken = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : ''
  const headerToken = typeof req.headers['x-wakeup-token'] === 'string' ? req.headers['x-wakeup-token'].trim() : ''
  const queryToken = parsedUrl.searchParams.get('token')?.trim() || ''
  const token = queryToken || headerToken || bearerToken

  if (!verifyWebhookToken(task.webhookToken, token)) {
    sendJson(res, 403, { ok: false, error: 'Webhook token 校验失败' })
    return
  }

  let rawBody = ''
  try {
    rawBody = await readRequestBody(req)
  } catch (err) {
    sendJson(res, 413, { ok: false, error: err instanceof Error ? err.message : String(err) })
    return
  }

  let parsedBody: Record<string, unknown> = {}
  const trimmed = rawBody.trim()
  if (trimmed) {
    try {
      const json = JSON.parse(trimmed)
      if (json && typeof json === 'object' && !Array.isArray(json)) {
        parsedBody = json as Record<string, unknown>
      } else {
        parsedBody = { detail: trimmed }
      }
    } catch {
      parsedBody = { detail: trimmed }
    }
  }

  const metrics = sanitizeMetrics(parsedBody.metrics)
  if (metrics) {
    try {
      deps.scheduler.updateTask(task.id, {
        metrics,
        metricsNote: typeof parsedBody.summary === 'string' ? parsedBody.summary : 'webhook 上报',
      })
    } catch {
      // task might already be waking; continue to trigger
    }
  }

  const summary =
    typeof parsedBody.summary === 'string' && parsedBody.summary.trim()
      ? parsedBody.summary.trim()
      : '外部脚本通过 Webhook 提前唤醒'
  const detail =
    typeof parsedBody.detail === 'string' && parsedBody.detail.trim() ? parsedBody.detail.trim() : undefined

  const fired = deps.scheduler.handleTriggerHit(task.id, {
    kind: 'webhook',
    summary,
    detail,
    matchedAt: Date.now(),
    payload: Object.keys(parsedBody).length > 0 ? parsedBody : undefined,
  })

  if (!fired) {
    const latest = deps.store.getTask(task.id)
    sendJson(res, 200, {
      ok: true,
      triggered: false,
      taskId: task.id,
      status: latest?.status ?? task.status,
      reason: '任务当前未处于 armed 状态或全局开关已关闭',
    })
    return
  }

  sendJson(res, 200, {
    ok: true,
    triggered: true,
    taskId: fired.id,
    status: fired.status,
  })
}

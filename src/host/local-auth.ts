/** Local loopback & origin access checks plus constant-time webhook token verification. */

import { timingSafeEqual } from 'node:crypto'
import type { IncomingMessage } from 'node:http'

export interface ConnectionTrustLike {
  isTrusted?(peer: unknown): boolean
}

export interface AccessCheckResult {
  readonly ok: boolean
  readonly status: number
  readonly reason: string
}

export function isLoopbackAddress(addr: string | undefined): boolean {
  if (!addr) return false
  const normalized = addr.trim().toLowerCase()
  return (
    normalized === '127.0.0.1' ||
    normalized === '::1' ||
    normalized === '::ffff:127.0.0.1' ||
    normalized === 'localhost'
  )
}

export function isAllowedOrigin(origin: string | undefined): boolean {
  if (!origin) return true
  const trimmed = origin.trim().toLowerCase()
  if (!trimmed || trimmed === 'null') return true
  if (trimmed.startsWith('dsh-app://')) return true
  try {
    const parsed = new URL(trimmed)
    const host = parsed.hostname.toLowerCase()
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]'
  } catch {
    return false
  }
}

export function checkRouteAccess(
  connection: ConnectionTrustLike | undefined,
  req: IncomingMessage,
  peer?: unknown,
): AccessCheckResult {
  if (connection && typeof connection.isTrusted === 'function') {
    try {
      if (connection.isTrusted(peer)) return { ok: true, status: 200, reason: 'trusted-peer' }
    } catch {
      // fall through to loopback check
    }
  }
  const remote = req.socket?.remoteAddress
  if (!isLoopbackAddress(remote)) {
    return { ok: false, status: 403, reason: '仅允许本机回环地址访问' }
  }
  const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined
  if (!isAllowedOrigin(origin)) {
    return { ok: false, status: 403, reason: `禁止的跨域来源: ${origin}` }
  }
  return { ok: true, status: 200, reason: 'loopback' }
}

export function verifyWebhookToken(expected: string, actual: string): boolean {
  if (!expected || !actual) return false
  const a = Buffer.from(expected, 'utf8')
  const b = Buffer.from(actual, 'utf8')
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

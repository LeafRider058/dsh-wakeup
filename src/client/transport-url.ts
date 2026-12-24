/** Resolve WebSocket & HTTP Host URLs for both DSH Web and DSH Desktop (dsh-app://app/). */

function readTransportBase(): string | undefined {
  const g = globalThis as { __DSH_TRANSPORT__?: { readonly streamBaseUrl?: string } }
  const val = g.__DSH_TRANSPORT__?.streamBaseUrl
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : undefined
}

function readPageBase(): string | undefined {
  if (typeof document !== 'undefined' && typeof document.baseURI === 'string' && document.baseURI.length > 0) {
    return document.baseURI
  }
  if (typeof window !== 'undefined' && typeof window.location?.href === 'string' && window.location.href.length > 0) {
    return window.location.href
  }
  return undefined
}

export function resolveWsUrl(path: string): string {
  const base = readTransportBase() ?? readPageBase() ?? 'http://127.0.0.1:3000/'
  const relative = path.replace(/^\/+/, '')
  const url = new URL(relative, base)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  return url.toString()
}

export function resolveHttpUrl(path: string): string {
  const base = readPageBase() ?? readTransportBase() ?? 'http://127.0.0.1:3000/'
  const relative = path.replace(/^\/+/, '')
  return new URL(relative, base).toString()
}

export function resolveLoopbackWebhookUrl(path: string): string {
  const base = readTransportBase() ?? readPageBase() ?? 'http://127.0.0.1:3000/'
  const relative = path.replace(/^\/+/, '')
  return new URL(relative, base).toString()
}

/** Scoped theme-adaptive styles for dsh-wakeup UI components. */

const STYLE_ID = 'dsh-wakeup-styles'
const THEME_ATTR = 'data-dw-theme'

const CSS_TEXT = `
.dw-root,
.dw-settings {
  color-scheme: var(--dw-color-scheme, dark light);
  color: var(--dsw-alias-label-primary, var(--dsh-text-primary, inherit));
}
.dw-root {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  font-size: 13px;
  background: var(--dsw-alias-bg-base, transparent);
}
.dw-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 10px 12px;
  border-bottom: 1px solid var(--dsw-alias-border-l2, var(--dsw-alias-border-l3, rgba(128, 128, 128, 0.22)));
}
.dw-toolbar-group {
  display: flex;
  align-items: center;
  gap: 6px;
}
.dw-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 9px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 500;
  border: 1px solid var(--dsw-alias-border-l3, rgba(128, 128, 128, 0.3));
  background: transparent;
  color: var(--dsw-alias-label-primary, inherit);
  cursor: pointer;
}
.dw-pill:hover {
  background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.14));
}
.dw-pill-active {
  border-color: var(--dsw-alias-state-business-primary, #3b82f6);
  color: var(--dsw-alias-state-business-primary, #3b82f6);
  background: rgba(59, 130, 246, 0.12);
}
.dw-pill-danger {
  border-color: rgba(239, 68, 68, 0.45);
  color: var(--dsw-alias-state-error-primary, #ef4444);
}
.dw-list {
  flex: 1;
  overflow-y: auto;
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.dw-empty {
  padding: 28px 16px;
  text-align: center;
  color: var(--dsw-alias-label-secondary, inherit);
  opacity: 0.78;
  line-height: 1.6;
}
.dw-card {
  border: 1px solid var(--dsw-alias-border-l2, var(--dsw-alias-border-l3, rgba(128, 128, 128, 0.24)));
  border-radius: 8px;
  padding: 10px 12px;
  background: var(--dsw-alias-bg-module-platform, var(--dsw-alias-bg-layer-1, rgba(128, 128, 128, 0.05)));
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.dw-card-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
}
.dw-card-title {
  font-weight: 600;
  font-size: 13px;
  line-height: 1.35;
  word-break: break-word;
}
.dw-badge {
  display: inline-flex;
  align-items: center;
  padding: 2px 7px;
  border-radius: 4px;
  font-size: 11px;
  font-weight: 600;
  white-space: nowrap;
}
.dw-status-armed { background: rgba(59, 130, 246, 0.16); color: #3b82f6; }
.dw-status-waking { background: rgba(245, 158, 11, 0.18); color: #d97706; }
.dw-status-waiting_group { background: rgba(139, 92, 246, 0.18); color: #8b5cf6; }
.dw-status-waiting_deps { background: rgba(6, 182, 212, 0.18); color: #06b6d4; }
.dw-status-paused { background: rgba(107, 114, 128, 0.2); color: #6b7280; }
.dw-status-completed { background: rgba(16, 185, 129, 0.16); color: #10b981; }
.dw-status-cancelled { background: rgba(107, 114, 128, 0.16); color: #6b7280; }
.dw-status-tripped, .dw-status-missed { background: rgba(239, 68, 68, 0.16); color: #ef4444; }
.dw-meta-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  color: var(--dsw-alias-label-secondary, inherit);
}
.dw-countdown {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-weight: 600;
  color: var(--dsw-alias-state-business-primary, #3b82f6);
}
.dw-triggers {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}
.dw-chip {
  font-size: 11px;
  padding: 1px 6px;
  border-radius: 4px;
  background: rgba(128, 128, 128, 0.14);
}
.dw-chip-warn {
  background: rgba(245, 158, 11, 0.18);
  color: #d97706;
}
.dw-chip-group {
  background: rgba(139, 92, 246, 0.16);
  color: #8b5cf6;
}
.dw-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.dw-btn {
  padding: 4px 8px;
  border-radius: 5px;
  border: 1px solid var(--dsw-alias-border-l3, rgba(128, 128, 128, 0.3));
  background: transparent;
  color: var(--dsw-alias-label-primary, inherit);
  font-size: 11px;
  cursor: pointer;
}
.dw-btn:hover {
  background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.14));
}
.dw-btn-primary {
  border-color: var(--dsw-alias-state-business-primary, #3b82f6);
  color: var(--dsw-alias-state-business-primary, #3b82f6);
}
.dw-details {
  margin-top: 4px;
  padding-top: 8px;
  border-top: 1px dashed var(--dsw-alias-border-l3, rgba(128, 128, 128, 0.25));
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: 12px;
}
.dw-section-label {
  font-weight: 600;
  font-size: 11px;
  color: var(--dsw-alias-label-secondary, inherit);
  text-transform: uppercase;
}
.dw-pre {
  margin: 0;
  padding: 6px 8px;
  border-radius: 5px;
  background: rgba(128, 128, 128, 0.1);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 11px;
  white-space: pre-wrap;
  word-break: break-all;
}
.dw-header-badge {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
  border: 1px solid rgba(59, 130, 246, 0.4);
  background: rgba(59, 130, 246, 0.12);
  color: var(--dsw-alias-state-business-primary, #3b82f6);
  cursor: pointer;
  white-space: nowrap;
}
.dw-header-badge:hover {
  background: rgba(59, 130, 246, 0.22);
}
.dw-header-badge-soon {
  border-color: rgba(245, 158, 11, 0.7);
  background: rgba(245, 158, 11, 0.18);
  color: #d97706;
}
.dw-header-badge-soon:hover {
  background: rgba(245, 158, 11, 0.28);
}
.dw-pill-awake {
  border-color: rgba(16, 185, 129, 0.45);
  color: #10b981;
  background: rgba(16, 185, 129, 0.1);
}
.dw-progress-wrap {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.dw-progress-meta {
  display: flex;
  justify-content: space-between;
  gap: 8px;
  font-size: 11px;
  color: var(--dsw-alias-label-secondary, inherit);
}
.dw-progress-track {
  width: 100%;
  height: 6px;
  border-radius: 999px;
  background: rgba(128, 128, 128, 0.2);
  overflow: hidden;
}
.dw-progress-fill {
  height: 100%;
  border-radius: 999px;
  background: var(--dsw-alias-state-business-primary, #3b82f6);
  transition: width 0.3s ease;
}
.dw-spark-grid {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.dw-spark-card {
  flex: 1 1 130px;
  min-width: 120px;
  padding: 5px 8px;
  border-radius: 6px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.2));
  background: rgba(128, 128, 128, 0.05);
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.dw-spark-head {
  display: flex;
  justify-content: space-between;
  align-items: baseline;
  gap: 6px;
  font-size: 11px;
}
.dw-spark-name {
  font-weight: 600;
  opacity: 0.85;
}
.dw-spark-val {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 11px;
}
.dw-spark-delta {
  color: var(--dsw-alias-label-secondary, inherit);
  opacity: 0.78;
}
.dw-spark-svg {
  width: 100%;
  height: 28px;
  display: block;
}
.dw-settings {
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding: 4px 0 16px;
  max-width: 680px;
}
.dw-setting-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 10px 12px;
  border: 1px solid var(--dsw-alias-border-l2, var(--dsw-alias-border-l3, rgba(128, 128, 128, 0.22)));
  border-radius: 8px;
  background: var(--dsw-alias-bg-module-platform, transparent);
}
.dw-setting-info {
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.dw-setting-title {
  font-weight: 600;
  font-size: 13px;
}
.dw-setting-desc {
  font-size: 12px;
  color: var(--dsw-alias-label-secondary, inherit);
  opacity: 0.82;
}
.dw-input,
.dw-select,
.dw-input-full,
.dw-textarea {
  color-scheme: var(--dw-color-scheme, dark light);
  border: 1px solid var(--dsw-alias-border-l3, rgba(128, 128, 128, 0.35));
  background-color: var(--dw-control-bg, var(--dsw-alias-bg-layer-1, var(--dsw-alias-bg-base, Canvas)));
  color: var(--dw-control-fg, var(--dsw-alias-label-primary, CanvasText));
  font-size: 12px;
  outline: none;
}
.dw-input:focus,
.dw-select:focus,
.dw-input-full:focus,
.dw-textarea:focus {
  border-color: var(--dsw-alias-state-business-primary, #3b82f6);
}
.dw-input::placeholder,
.dw-input-full::placeholder,
.dw-textarea::placeholder {
  color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary, #8b949e));
  opacity: 0.85;
}
.dw-input, .dw-select {
  padding: 5px 8px;
  border-radius: 6px;
  min-width: 96px;
}
.dw-select {
  cursor: pointer;
}
.dw-select option,
.dw-select optgroup {
  background-color: var(--dw-option-bg, var(--dsw-alias-bg-layer-1, var(--dsw-alias-bg-base, Canvas)));
  color: var(--dw-option-fg, var(--dsw-alias-label-primary, CanvasText));
}
.dw-creator {
  padding: 10px 12px;
  border-bottom: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.22));
  background: var(--dsw-alias-bg-module-platform, rgba(128, 128, 128, 0.06));
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.dw-template-bar {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}
.dw-form-grid {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.dw-form-row {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
}
.dw-input-full {
  width: 100%;
  box-sizing: border-box;
  padding: 5px 8px;
  border-radius: 6px;
}
.dw-textarea {
  width: 100%;
  box-sizing: border-box;
  padding: 5px 8px;
  border-radius: 6px;
  min-height: 48px;
  resize: vertical;
  font-family: inherit;
}
.dw-setting-card {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px;
  border: 1px solid var(--dsw-alias-border-l2, var(--dsw-alias-border-l3, rgba(128, 128, 128, 0.22)));
  border-radius: 8px;
  background: var(--dsw-alias-bg-module-platform, transparent);
}
.dw-checkbox-row {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  font-size: 12px;
}
.dw-checkbox-row label {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  cursor: pointer;
}
.dw-qr-panel {
  display: flex;
  flex-wrap: wrap;
  gap: 14px;
  align-items: flex-start;
  padding: 12px;
  border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l3, rgba(128, 128, 128, 0.3));
  background: var(--dsw-alias-bg-layer-1, rgba(128, 128, 128, 0.08));
}
.dw-qr-frame {
  flex-shrink: 0;
  border-radius: 8px;
  overflow: hidden;
  background: #ffffff;
  border: 1px solid rgba(128, 128, 128, 0.28);
  box-shadow: 0 2px 10px rgba(0, 0, 0, 0.16);
}
.dw-qr-error {
  padding: 10px;
  font-size: 12px;
  color: var(--dsw-alias-state-error-primary, #ef4444);
}
.dw-qr-info {
  flex: 1 1 220px;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.dw-qr-url {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 11px;
  padding: 5px 8px;
  border-radius: 5px;
  background: rgba(128, 128, 128, 0.12);
  word-break: break-all;
  user-select: all;
}
.dw-qr-status-waiting { background: rgba(59, 130, 246, 0.16); color: #3b82f6; }
.dw-qr-status-completed { background: rgba(16, 185, 129, 0.18); color: #10b981; }
.dw-qr-status-expired, .dw-qr-status-error { background: rgba(239, 68, 68, 0.16); color: #ef4444; }
.dw-qr-status-cancelled { background: rgba(107, 114, 128, 0.18); color: #6b7280; }
.dw-stats-bar {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  padding: 6px 12px;
  border-bottom: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.18));
  background: var(--dsw-alias-bg-module-platform, rgba(128, 128, 128, 0.04));
  font-size: 11px;
  color: var(--dsw-alias-label-secondary, inherit);
}
.dw-stat-item {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
.dw-stat-val {
  font-weight: 600;
  color: var(--dsw-alias-label-primary, inherit);
  font-variant-numeric: tabular-nums;
}
.dw-editor {
  margin-top: 4px;
  padding: 8px;
  border-radius: 6px;
  border: 1px solid var(--dsw-alias-border-l3, rgba(128, 128, 128, 0.28));
  background: var(--dsw-alias-bg-layer-1, rgba(128, 128, 128, 0.06));
  display: flex;
  flex-direction: column;
  gap: 6px;
}
`

let stylesInitialized = false
let themeObserverAttached = false
let themeSyncScheduled = false
let lastAppliedThemeKey = ''

function parseRgb(color: string): [number, number, number, number] | null {
  const m = color.trim().match(/^rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)(?:\s*[,/]\s*([\d.]+))?\s*\)$/i)
  if (!m) return null
  return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])]
}

function relativeLuminance(r: number, g: number, b: number): number {
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255
}

/** Resolve host theme surface/foreground colors into opaque CSS vars so native Windows Chromium <select> popups stay legible in both dark and light themes. */
function syncHostThemeTokens(): void {
  if (typeof document === 'undefined' || typeof window === 'undefined' || !document.body) return
  const root = document.documentElement
  const probe = document.createElement('div')
  probe.style.position = 'fixed'
  probe.style.pointerEvents = 'none'
  probe.style.opacity = '0'
  probe.style.backgroundColor = 'var(--dsw-alias-bg-layer-1, var(--dsw-alias-bg-base, transparent))'
  probe.style.color = 'var(--dsw-alias-label-primary, inherit)'
  document.body.appendChild(probe)

  let bgRgb: [number, number, number, number] | null = null
  let fgRgb: [number, number, number, number] | null = null
  try {
    const cs = window.getComputedStyle(probe)
    bgRgb = parseRgb(cs.backgroundColor)
    fgRgb = parseRgb(cs.color)
    if (!bgRgb || bgRgb[3] < 0.5) {
      const bodyBg = parseRgb(window.getComputedStyle(document.body).backgroundColor)
      if (bodyBg && bodyBg[3] >= 0.5) bgRgb = bodyBg
    }
    if (!bgRgb || bgRgb[3] < 0.5) {
      const htmlBg = parseRgb(window.getComputedStyle(root).backgroundColor)
      if (htmlBg && htmlBg[3] >= 0.5) bgRgb = htmlBg
    }
  } finally {
    probe.remove()
  }

  let isDark: boolean
  if (bgRgb && bgRgb[3] >= 0.5) {
    isDark = relativeLuminance(bgRgb[0], bgRgb[1], bgRgb[2]) < 0.5
  } else if (fgRgb && fgRgb[3] >= 0.5) {
    isDark = relativeLuminance(fgRgb[0], fgRgb[1], fgRgb[2]) > 0.5
  } else {
    isDark = Boolean(window.matchMedia?.('(prefers-color-scheme: dark)').matches)
  }

  const opaqueBg = bgRgb && bgRgb[3] >= 0.9
    ? `rgb(${Math.round(bgRgb[0])}, ${Math.round(bgRgb[1])}, ${Math.round(bgRgb[2])})`
    : (isDark ? '#1e222b' : '#ffffff')
  const opaqueFg = fgRgb && fgRgb[3] >= 0.85
    ? `rgb(${Math.round(fgRgb[0])}, ${Math.round(fgRgb[1])}, ${Math.round(fgRgb[2])})`
    : (isDark ? '#eef1f6' : '#18181b')

  const nextKey = `${isDark ? 'dark' : 'light'}|${opaqueBg}|${opaqueFg}`
  if (nextKey === lastAppliedThemeKey) return
  lastAppliedThemeKey = nextKey

  root.setAttribute(THEME_ATTR, isDark ? 'dark' : 'light')
  root.style.setProperty('--dw-color-scheme', isDark ? 'dark' : 'light')
  root.style.setProperty('--dw-control-bg', opaqueBg)
  root.style.setProperty('--dw-control-fg', opaqueFg)
  root.style.setProperty('--dw-option-bg', opaqueBg)
  root.style.setProperty('--dw-option-fg', opaqueFg)
}

function scheduleThemeSync(): void {
  if (themeSyncScheduled) return
  themeSyncScheduled = true
  const run = () => {
    themeSyncScheduled = false
    try {
      syncHostThemeTokens()
    } catch {
      // ignore transient DOM states
    }
  }
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(run)
  } else {
    setTimeout(run, 50)
  }
}

function attachThemeObserver(): void {
  if (themeObserverAttached || typeof document === 'undefined' || typeof MutationObserver === 'undefined') return
  themeObserverAttached = true
  const observer = new MutationObserver(scheduleThemeSync)
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['class', 'data-theme', 'data-color-scheme'],
  })
  if (document.body) {
    observer.observe(document.body, {
      attributes: true,
      attributeFilter: ['class', 'data-theme', 'data-color-scheme'],
    })
  }
  try {
    window.matchMedia?.('(prefers-color-scheme: dark)').addEventListener?.('change', scheduleThemeSync)
  } catch {
    // ignore
  }
}

export function ensureStyles(): void {
  if (stylesInitialized || typeof document === 'undefined') return
  stylesInitialized = true
  let el = document.getElementById(STYLE_ID) as HTMLStyleElement | null
  if (!el) {
    el = document.createElement('style')
    el.id = STYLE_ID
    document.head.appendChild(el)
  }
  if (el.textContent !== CSS_TEXT) {
    el.textContent = CSS_TEXT
  }
  try {
    syncHostThemeTokens()
    attachThemeObserver()
  } catch {
    // non-browser / test sandbox fallback
  }
}

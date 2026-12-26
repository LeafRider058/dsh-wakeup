/** Zero-token sentinel trigger engine: pid, log_pattern, file_watch, stall_detect, and command probes. */

import { exec } from 'node:child_process'
import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs'
import { createConnection } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { formatDurationSec } from '../shared/time.ts'
import type { TriggerEvidence, TriggerSpec, WakeupSettings, WakeupTask } from '../shared/types.ts'

/** Expand %ENV%, ${ENV}, $ENV, and leading ~ in trigger file paths / cwd. */
export function expandTriggerPath(rawPath: string): string {
  const trimmed = rawPath.trim()
  if (!trimmed) return trimmed
  let expanded = trimmed
    .replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (full, name: string) => {
      const val = process.env[name] ?? process.env[name.toUpperCase()]
      return val !== undefined ? val : full
    })
    .replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (full, name: string) => {
      const val = process.env[name]
      return val !== undefined ? val : full
    })
    .replace(/\$([A-Za-z_][A-Za-z0-9_]*)/g, (full, name: string) => {
      const val = process.env[name]
      return val !== undefined ? val : full
    })
  if (expanded === '~') {
    expanded = homedir()
  } else if (expanded.startsWith('~/') || expanded.startsWith('~\\')) {
    expanded = join(homedir(), expanded.slice(2))
  }
  return expanded
}

/** Extract a dot-separated field path (supports numeric array indices like "jobs.0.status") from parsed JSON. */
export function extractJsonPath(data: unknown, path: string): unknown {
  const parts = path
    .trim()
    .replace(/^\$\.?/, '')
    .split('.')
    .filter(Boolean)
  let current: unknown = data
  for (const part of parts) {
    if (current === null || current === undefined) return undefined
    if (Array.isArray(current)) {
      const idx = Number(part)
      if (!Number.isInteger(idx) || idx < 0 || idx >= current.length) return undefined
      current = current[idx]
    } else if (typeof current === 'object') {
      current = (current as Record<string, unknown>)[part]
    } else {
      return undefined
    }
  }
  return current
}

const MAX_LOG_CHUNK_BYTES = 256 * 1024
const MAX_COMMAND_OUTPUT_CHARS = 4000
const MAX_HTTP_BODY_CHARS = 4000

export interface TriggerEngineOptions {
  readonly getSettings: () => WakeupSettings
  readonly onTriggerHit: (taskId: string, evidence: TriggerEvidence) => void
  readonly now?: () => number
  readonly minPollMs?: number
  readonly log?: (level: 'info' | 'warn' | 'error', message: string) => void
}

interface ProbeHandle {
  readonly key: string
  readonly stop: () => void
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    // EPERM means process exists but we lack permission to signal it
    if (code === 'EPERM') return true
    return false
  }
}

function safeCompileRegex(pattern: string, flags?: string): RegExp | null {
  try {
    const cleanedFlags = (flags ?? '').replace(/[^gimsuvy]/g, '')
    return new RegExp(pattern, cleanedFlags)
  } catch {
    return null
  }
}

function readFileSlice(filePath: string, offset: number, length: number): string {
  if (length <= 0) return ''
  const fd = openSync(filePath, 'r')
  try {
    const buf = Buffer.allocUnsafe(length)
    const bytesRead = readSync(fd, buf, 0, length, offset)
    return buf.subarray(0, bytesRead).toString('utf8')
  } finally {
    closeSync(fd)
  }
}

function extractMatchingContext(text: string, regex: RegExp, contextLines: number): string | null {
  const lines = text.split(/\r?\n/)
  const ctx = Math.max(0, Math.min(20, Math.trunc(contextLines)))
  for (let i = 0; i < lines.length; i += 1) {
    regex.lastIndex = 0
    if (regex.test(lines[i])) {
      const start = Math.max(0, i - ctx)
      const end = Math.min(lines.length, i + ctx + 1)
      return lines.slice(start, end).join('\n').trim()
    }
  }
  return null
}

function runShellCommand(
  command: string,
  opts: { readonly cwd?: string; readonly timeoutMs: number },
): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string; readonly timedOut: boolean }> {
  return new Promise((resolve) => {
    const child = exec(
      command,
      {
        cwd: opts.cwd,
        timeout: opts.timeoutMs,
        maxBuffer: 1024 * 1024,
        windowsHide: true,
      },
      (err, stdout, stderr) => {
        const out = String(stdout ?? '').slice(-MAX_COMMAND_OUTPUT_CHARS)
        const errOut = String(stderr ?? '').slice(-MAX_COMMAND_OUTPUT_CHARS)
        if (!err) {
          resolve({ exitCode: 0, stdout: out, stderr: errOut, timedOut: false })
          return
        }
        const killed = Boolean((err as { killed?: boolean }).killed)
        const rawCode = (err as { code?: unknown }).code
        const exitCode = typeof rawCode === 'number' ? rawCode : 1
        resolve({ exitCode, stdout: out, stderr: errOut, timedOut: killed })
      },
    )
    child.on('error', () => {
      // handled in exec callback
    })
  })
}

export class TriggerEngine {
  private readonly getSettings: () => WakeupSettings
  private readonly onTriggerHit: (taskId: string, evidence: TriggerEvidence) => void
  private readonly now: () => number
  private readonly minPollMsOverride?: number
  private readonly log: (level: 'info' | 'warn' | 'error', message: string) => void

  private readonly activeByTask = new Map<string, ProbeHandle[]>()
  private readonly taskSignature = new Map<string, string>()
  private disposed = false

  constructor(options: TriggerEngineOptions) {
    this.getSettings = options.getSettings
    this.onTriggerHit = options.onTriggerHit
    this.now = options.now ?? (() => Date.now())
    this.minPollMsOverride = options.minPollMs
    this.log = options.log ?? (() => {})
  }

  /** Synchronize active sentinel probes with the current set of armed tasks. */
  syncArmedTasks(armedTasks: readonly WakeupTask[]): void {
    if (this.disposed) return
    const nextIds = new Set<string>()
    for (const task of armedTasks) {
      if (task.status !== 'armed' || task.triggers.length === 0) continue
      nextIds.add(task.id)
      const sig = JSON.stringify({
        triggers: task.triggers,
        lastScheduledAt: task.lastScheduledAt,
      })
      if (this.taskSignature.get(task.id) === sig) continue
      this.stopTaskProbes(task.id)
      this.startTaskProbes(task)
      this.taskSignature.set(task.id, sig)
    }

    for (const existingId of [...this.activeByTask.keys()]) {
      if (!nextIds.has(existingId)) {
        this.stopTaskProbes(existingId)
      }
    }
  }

  getActiveProbeCount(taskId?: string): number {
    if (taskId) return this.activeByTask.get(taskId)?.length ?? 0
    let total = 0
    for (const list of this.activeByTask.values()) total += list.length
    return total
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const taskId of [...this.activeByTask.keys()]) {
      this.stopTaskProbes(taskId)
    }
  }

  private stopTaskProbes(taskId: string): void {
    const handles = this.activeByTask.get(taskId)
    if (handles) {
      for (const h of handles) h.stop()
      this.activeByTask.delete(taskId)
    }
    this.taskSignature.delete(taskId)
  }

  private startTaskProbes(task: WakeupTask): void {
    const handles: ProbeHandle[] = []
    for (let i = 0; i < task.triggers.length; i += 1) {
      const spec = task.triggers[i]
      const triggerId = spec.id || `tr_${i + 1}`
      const handle = this.createProbe(task.id, triggerId, spec)
      if (handle) handles.push(handle)
    }
    if (handles.length > 0) {
      this.activeByTask.set(task.id, handles)
    }
  }

  private resolvePollMs(requestedSec: number | undefined, defaultSec: number, floorSec = 2): number {
    if (this.minPollMsOverride !== undefined) {
      const rawMs = typeof requestedSec === 'number' && requestedSec > 0 ? requestedSec * 1000 : this.minPollMsOverride
      return Math.max(this.minPollMsOverride, rawMs)
    }
    const sec = typeof requestedSec === 'number' && Number.isFinite(requestedSec) && requestedSec > 0 ? requestedSec : defaultSec
    return Math.max(floorSec, sec) * 1000
  }

  private emitOnce(taskId: string, evidence: TriggerEvidence): void {
    if (this.disposed) return
    // Immediately stop all probes for this task to prevent duplicate early wakes
    this.stopTaskProbes(taskId)
    this.onTriggerHit(taskId, evidence)
  }

  private createProbe(taskId: string, triggerId: string, spec: TriggerSpec): ProbeHandle | null {
    switch (spec.type) {
      case 'pid':
        return this.createPidProbe(taskId, triggerId, spec)
      case 'log_pattern':
        return this.createLogPatternProbe(taskId, triggerId, spec)
      case 'file_watch':
        return this.createFileWatchProbe(taskId, triggerId, spec)
      case 'stall_detect':
        return this.createStallProbe(taskId, triggerId, spec)
      case 'command':
        return this.createCommandProbe(taskId, triggerId, spec)
      case 'http_poll':
        return this.createHttpPollProbe(taskId, triggerId, spec)
      case 'port_watch':
        return this.createPortWatchProbe(taskId, triggerId, spec)
      default:
        return null
    }
  }

  private createPidProbe(
    taskId: string,
    triggerId: string,
    spec: Extract<TriggerSpec, { type: 'pid' }>,
  ): ProbeHandle {
    const pollMs = this.resolvePollMs(spec.pollIntervalSec, 5, 1)
    let stopped = false

    const tick = (): void => {
      if (stopped || this.disposed) return
      if (!isPidAlive(spec.pid)) {
        this.emitOnce(taskId, {
          kind: 'pid_exit',
          triggerId,
          summary: `监控进程 PID ${spec.pid} 已退出${spec.label ? ` (${spec.label})` : ''}`,
          detail: `检测到进程 PID=${spec.pid} 不再存活，已提前触发唤醒检查任务状态与退出日志。`,
          matchedAt: this.now(),
        })
      }
    }

    const timer = setInterval(tick, pollMs)
    if (typeof timer.unref === 'function') timer.unref()
    // Run an immediate check on next tick in case process already exited
    const initial = setTimeout(tick, Math.min(50, pollMs))
    if (typeof initial.unref === 'function') initial.unref()

    return {
      key: `${taskId}:${triggerId}`,
      stop: () => {
        stopped = true
        clearTimeout(initial)
        clearInterval(timer)
      },
    }
  }

  private createLogPatternProbe(
    taskId: string,
    triggerId: string,
    spec: Extract<TriggerSpec, { type: 'log_pattern' }>,
  ): ProbeHandle | null {
    const regex = safeCompileRegex(spec.pattern, spec.flags)
    if (!regex) {
      this.log('warn', `无效的日志探针正则 (${taskId}/${triggerId}): ${spec.pattern}`)
      return null
    }
    const targetPath = expandTriggerPath(spec.path)
    const pollMs = this.resolvePollMs(spec.pollIntervalSec, 5, 1)
    let stopped = false
    let offset = 0

    if (!spec.fromStart && existsSync(targetPath)) {
      try {
        offset = statSync(targetPath).size
      } catch {
        offset = 0
      }
    }

    const tick = (): void => {
      if (stopped || this.disposed) return
      try {
        if (!existsSync(targetPath)) return
        const st = statSync(targetPath)
        if (st.size < offset) {
          // Log file truncated or rotated
          offset = 0
        }
        if (st.size === offset) return
        const toRead = Math.min(st.size - offset, MAX_LOG_CHUNK_BYTES)
        const readStart = st.size - toRead
        const chunk = readFileSlice(targetPath, readStart, toRead)
        offset = st.size

        const snippet = extractMatchingContext(chunk, regex, spec.contextLines ?? 4)
        if (snippet !== null) {
          this.emitOnce(taskId, {
            kind: 'log_pattern',
            triggerId,
            summary: `日志 ${targetPath} 命中模式 /${spec.pattern}/${spec.flags ?? ''}${spec.label ? ` (${spec.label})` : ''}`,
            detail: snippet,
            matchedAt: this.now(),
          })
        }
      } catch {
        // File might be transiently unavailable while rotating; retry on next poll
      }
    }

    const timer = setInterval(tick, pollMs)
    if (typeof timer.unref === 'function') timer.unref()
    const initial = setTimeout(tick, Math.min(50, pollMs))
    if (typeof initial.unref === 'function') initial.unref()

    return {
      key: `${taskId}:${triggerId}`,
      stop: () => {
        stopped = true
        clearTimeout(initial)
        clearInterval(timer)
      },
    }
  }

  private createFileWatchProbe(
    taskId: string,
    triggerId: string,
    spec: Extract<TriggerSpec, { type: 'file_watch' }>,
  ): ProbeHandle {
    const targetPath = expandTriggerPath(spec.path)
    const pollMs = this.resolvePollMs(spec.pollIntervalSec, 5, 1)
    let stopped = false
    let baselineMtime = -1
    let baselineSize = -1
    let initiallyExisted = false

    if (existsSync(targetPath)) {
      try {
        const st = statSync(targetPath)
        initiallyExisted = true
        baselineMtime = st.mtimeMs
        baselineSize = st.size
      } catch {
        // ignore
      }
    }

    const tick = (): void => {
      if (stopped || this.disposed) return
      const exists = existsSync(targetPath)
      if (spec.condition === 'exists' && exists) {
        let detail = `路径 ${targetPath} 已存在`
        try {
          const st = statSync(targetPath)
          detail = `路径 ${targetPath} 已出现（大小 ${st.size} bytes，修改时间 ${new Date(st.mtimeMs).toISOString()}）`
        } catch {
          // ignore
        }
        this.emitOnce(taskId, {
          kind: 'file_watch',
          triggerId,
          summary: `文件已生成：${targetPath}${spec.label ? ` (${spec.label})` : ''}`,
          detail,
          matchedAt: this.now(),
        })
        return
      }

      if (spec.condition === 'removed' && !exists) {
        this.emitOnce(taskId, {
          kind: 'file_watch',
          triggerId,
          summary: `文件已移除：${targetPath}${spec.label ? ` (${spec.label})` : ''}`,
          detail: `监控目标 ${targetPath} 已不存在（初始状态：${initiallyExisted ? '存在' : '不存在'}）`,
          matchedAt: this.now(),
        })
        return
      }

      if (spec.condition === 'modified' && exists) {
        try {
          const st = statSync(targetPath)
          if (!initiallyExisted) {
            initiallyExisted = true
            baselineMtime = st.mtimeMs
            baselineSize = st.size
            this.emitOnce(taskId, {
              kind: 'file_watch',
              triggerId,
              summary: `文件已创建并更新：${targetPath}`,
              detail: `大小 ${st.size} bytes，修改时间 ${new Date(st.mtimeMs).toISOString()}`,
              matchedAt: this.now(),
            })
            return
          }
          if (st.mtimeMs !== baselineMtime || st.size !== baselineSize) {
            this.emitOnce(taskId, {
              kind: 'file_watch',
              triggerId,
              summary: `文件已更新：${targetPath}${spec.label ? ` (${spec.label})` : ''}`,
              detail: `大小 ${baselineSize} -> ${st.size} bytes，修改时间 ${new Date(st.mtimeMs).toISOString()}`,
              matchedAt: this.now(),
            })
          }
        } catch {
          // ignore transient stat error
        }
      }
    }

    const timer = setInterval(tick, pollMs)
    if (typeof timer.unref === 'function') timer.unref()
    const initial = setTimeout(tick, Math.min(50, pollMs))
    if (typeof initial.unref === 'function') initial.unref()

    return {
      key: `${taskId}:${triggerId}`,
      stop: () => {
        stopped = true
        clearTimeout(initial)
        clearInterval(timer)
      },
    }
  }

  private createStallProbe(
    taskId: string,
    triggerId: string,
    spec: Extract<TriggerSpec, { type: 'stall_detect' }>,
  ): ProbeHandle {
    const targetPath = expandTriggerPath(spec.path)
    const stallMs = Math.max(100, spec.stallForSec * 1000)
    const pollMs = this.resolvePollMs(spec.pollIntervalSec, Math.max(5, Math.floor(spec.stallForSec / 4)), 1)
    let stopped = false
    let lastProgressAt = this.now()
    let lastSize = -1
    let lastMtime = -1

    if (existsSync(targetPath)) {
      try {
        const st = statSync(targetPath)
        lastSize = st.size
        lastMtime = st.mtimeMs
      } catch {
        // ignore
      }
    }

    const tick = (): void => {
      if (stopped || this.disposed) return
      const nowMs = this.now()
      if (existsSync(targetPath)) {
        try {
          const st = statSync(targetPath)
          if (st.size !== lastSize || st.mtimeMs !== lastMtime) {
            lastSize = st.size
            lastMtime = st.mtimeMs
            lastProgressAt = nowMs
            return
          }
        } catch {
          // treat unreadable as no progress
        }
      }

      const idleMs = nowMs - lastProgressAt
      if (idleMs >= stallMs) {
        this.emitOnce(taskId, {
          kind: 'stall_detect',
          triggerId,
          summary: `疑似卡死/无输出：${targetPath} 已连续 ${formatDurationSec(idleMs / 1000)} 无更新`,
          detail: `阈值 ${formatDurationSec(spec.stallForSec)}，当前文件大小 ${lastSize >= 0 ? `${lastSize} bytes` : '文件尚未创建'}`,
          matchedAt: nowMs,
        })
      }
    }

    const timer = setInterval(tick, pollMs)
    if (typeof timer.unref === 'function') timer.unref()

    return {
      key: `${taskId}:${triggerId}`,
      stop: () => {
        stopped = true
        clearInterval(timer)
      },
    }
  }

  private createCommandProbe(
    taskId: string,
    triggerId: string,
    spec: Extract<TriggerSpec, { type: 'command' }>,
  ): ProbeHandle {
    const settings = this.getSettings()
    const pollMs = this.resolvePollMs(
      spec.pollIntervalSec,
      settings.commandTriggerMinPollSec,
      settings.commandTriggerMinPollSec,
    )
    const regex = spec.matchPattern ? safeCompileRegex(spec.matchPattern, spec.flags) : null
    let stopped = false
    let running = false

    const tick = async (): Promise<void> => {
      if (stopped || this.disposed || running) return
      const currentSettings = this.getSettings()
      if (!currentSettings.allowCommandTriggers) return

      running = true
      try {
        const timeoutSec = Math.min(
          60,
          Math.max(2, spec.timeoutSec ?? currentSettings.commandTriggerTimeoutSec),
        )
        const res = await runShellCommand(spec.command, {
          cwd: spec.cwd ? expandTriggerPath(spec.cwd) : undefined,
          timeoutMs: timeoutSec * 1000,
        })
        if (stopped || this.disposed) return

        const combined = [res.stdout.trim(), res.stderr.trim()].filter(Boolean).join('\n')
        const matchedNonZero = spec.triggerOnNonZero === true && res.exitCode !== 0
        const matchedZero = spec.triggerOnZero === true && res.exitCode === 0
        let matchedRegex = false
        if (regex) {
          regex.lastIndex = 0
          matchedRegex = regex.test(combined)
        }

        if (matchedNonZero || matchedZero || matchedRegex) {
          const reasons: string[] = []
          if (matchedNonZero) reasons.push(`退出码=${res.exitCode}`)
          if (matchedZero) reasons.push('退出码=0')
          if (matchedRegex) reasons.push(`输出命中 /${spec.matchPattern}/`)
          if (res.timedOut) reasons.push('命令执行超时')
          this.emitOnce(taskId, {
            kind: 'command',
            triggerId,
            summary: `命令探针命中（${reasons.join('，')}）${spec.label ? ` - ${spec.label}` : ''}`,
            detail: [`$ ${spec.command}`, `exitCode: ${res.exitCode}`, combined].filter(Boolean).join('\n'),
            matchedAt: this.now(),
          })
        }
      } finally {
        running = false
      }
    }

    const timer = setInterval(() => {
      void tick()
    }, pollMs)
    if (typeof timer.unref === 'function') timer.unref()

    return {
      key: `${taskId}:${triggerId}`,
      stop: () => {
        stopped = true
        clearInterval(timer)
      },
    }
  }

  private createHttpPollProbe(
    taskId: string,
    triggerId: string,
    spec: Extract<TriggerSpec, { type: 'http_poll' }>,
  ): ProbeHandle | null {
    let parsedUrl: URL
    try {
      parsedUrl = new URL(spec.url)
      if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
        this.log('warn', `http_poll 仅支持 http/https 协议 (${taskId}/${triggerId}): ${spec.url}`)
        return null
      }
    } catch {
      this.log('warn', `无效的 http_poll URL (${taskId}/${triggerId}): ${spec.url}`)
      return null
    }

    const pollMs = this.resolvePollMs(spec.pollIntervalSec, 30, 5)
    const timeoutMs = Math.min(30, Math.max(2, spec.timeoutSec ?? 10)) * 1000
    const regex = spec.matchPattern ? safeCompileRegex(spec.matchPattern, spec.flags) : null
    const method = spec.method ?? 'GET'
    let stopped = false
    let running = false
    let baselineObserved = false
    let lastFingerprint = ''

    const tick = async (): Promise<void> => {
      if (stopped || this.disposed || running) return
      running = true
      try {
        const res = await fetch(parsedUrl.toString(), {
          method,
          headers: spec.headers,
          ...(method !== 'GET' && method !== 'HEAD' && spec.body !== undefined ? { body: spec.body } : {}),
          signal: AbortSignal.timeout(timeoutMs),
        })
        if (stopped || this.disposed) return

        const rawText = method === 'HEAD' ? '' : (await res.text()).slice(0, 64 * 1024)
        let inspectedValue = rawText
        let extractedLabel = ''
        if (spec.jsonPath && rawText.trim()) {
          try {
            const json = JSON.parse(rawText) as unknown
            const val = extractJsonPath(json, spec.jsonPath)
            inspectedValue = val === undefined ? '' : typeof val === 'string' ? val : JSON.stringify(val)
            extractedLabel = `${spec.jsonPath}=${inspectedValue}`
          } catch {
            inspectedValue = ''
          }
        }

        const fingerprint = `${res.status}|${inspectedValue.slice(0, 1024)}`
        const reasons: string[] = []

        if (Array.isArray(spec.statusIn) && spec.statusIn.length > 0 && spec.statusIn.includes(res.status)) {
          reasons.push(`状态码命中 ${res.status}`)
        }
        if (Array.isArray(spec.statusNotIn) && spec.statusNotIn.length > 0 && !spec.statusNotIn.includes(res.status)) {
          reasons.push(`状态码异常 ${res.status} (期望 ${spec.statusNotIn.join('/')})`)
        }
        if (regex) {
          regex.lastIndex = 0
          if (regex.test(inspectedValue)) {
            reasons.push(`响应命中 /${spec.matchPattern}/`)
          }
        }
        if (spec.triggerOnChange === true) {
          if (!baselineObserved) {
            baselineObserved = true
            lastFingerprint = fingerprint
          } else if (fingerprint !== lastFingerprint) {
            const prev = lastFingerprint
            lastFingerprint = fingerprint
            reasons.push(`接口返回发生变化 (${prev.slice(0, 80)} -> ${fingerprint.slice(0, 80)})`)
          }
        }

        if (reasons.length > 0) {
          const detailLines = [
            `${method} ${parsedUrl.toString()} -> HTTP ${res.status}`,
            ...(extractedLabel ? [`提取字段：${extractedLabel}`] : []),
            ...(rawText ? [rawText.slice(0, MAX_HTTP_BODY_CHARS)] : []),
          ]
          this.emitOnce(taskId, {
            kind: 'http_poll',
            triggerId,
            summary: `HTTP 探针命中（${reasons.join('，')}）${spec.label ? ` - ${spec.label}` : ''}`,
            detail: detailLines.join('\n'),
            matchedAt: this.now(),
          })
        }
      } catch (err) {
        if (stopped || this.disposed) return
        if (Array.isArray(spec.statusNotIn) && spec.statusNotIn.length > 0) {
          const errMsg = err instanceof Error ? err.message : String(err)
          this.emitOnce(taskId, {
            kind: 'http_poll',
            triggerId,
            summary: `HTTP 探针请求异常${spec.label ? ` - ${spec.label}` : ''}`,
            detail: `${method} ${parsedUrl.toString()} 请求失败：${errMsg}`,
            matchedAt: this.now(),
          })
        }
      } finally {
        running = false
      }
    }

    const timer = setInterval(() => {
      void tick()
    }, pollMs)
    if (typeof timer.unref === 'function') timer.unref()
    // Run baseline/initial check promptly
    const initial = setTimeout(() => {
      void tick()
    }, Math.min(50, pollMs))
    if (typeof initial.unref === 'function') initial.unref()

    return {
      key: `${taskId}:${triggerId}`,
      stop: () => {
        stopped = true
        clearTimeout(initial)
        clearInterval(timer)
      },
    }
  }

  private createPortWatchProbe(
    taskId: string,
    triggerId: string,
    spec: Extract<TriggerSpec, { type: 'port_watch' }>,
  ): ProbeHandle {
    const host = (spec.host || '127.0.0.1').trim() || '127.0.0.1'
    const port = Math.trunc(spec.port)
    if (!Number.isFinite(port) || port < 1 || port > 65535) {
      this.log('warn', `port_watch 端口号无效 (${spec.port})，已跳过。`)
      return { key: `${taskId}:${triggerId}`, stop: () => {} }
    }
    const pollMs = this.resolvePollMs(spec.pollIntervalSec, 5, 1)
    const timeoutMs = Math.max(300, Math.min(15_000, Math.trunc((spec.timeoutSec ?? 2) * 1000)))
    let stopped = false
    let running = false

    const probeTcp = (): Promise<boolean> =>
      new Promise((resolve) => {
        let settled = false
        const finish = (open: boolean): void => {
          if (settled) return
          settled = true
          try {
            socket.destroy()
          } catch {
            // ignore
          }
          resolve(open)
        }
        const socket = createConnection({ host, port })
        socket.setTimeout(timeoutMs)
        socket.once('connect', () => finish(true))
        socket.once('timeout', () => finish(false))
        socket.once('error', () => finish(false))
      })

    const tick = async (): Promise<void> => {
      if (stopped || this.disposed || running) return
      running = true
      try {
        const isOpen = await probeTcp()
        if (stopped || this.disposed) return
        if ((spec.condition === 'open' && isOpen) || (spec.condition === 'closed' && !isOpen)) {
          this.emitOnce(taskId, {
            kind: 'port_watch',
            triggerId,
            summary: `TCP 端口 ${host}:${port} 已${isOpen ? '开放就绪' : '关闭断开'}${spec.label ? ` (${spec.label})` : ''}`,
            detail: `port_watch 检测到目标 ${host}:${port} 当前状态为 ${isOpen ? 'open' : 'closed'}，满足条件 condition=${spec.condition}。`,
            matchedAt: this.now(),
            payload: { host, port, open: isOpen, condition: spec.condition },
          })
        }
      } finally {
        running = false
      }
    }

    const timer = setInterval(() => {
      void tick()
    }, pollMs)
    if (typeof timer.unref === 'function') timer.unref()
    const initial = setTimeout(() => {
      void tick()
    }, Math.min(80, pollMs))
    if (typeof initial.unref === 'function') initial.unref()

    return {
      key: `${taskId}:${triggerId}`,
      stop: () => {
        stopped = true
        clearTimeout(initial)
        clearInterval(timer)
      },
    }
  }
}

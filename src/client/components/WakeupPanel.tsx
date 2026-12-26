/** Right-sidebar panel with live countdowns, manual task creator + templates, probes, and metrics history. */

import { useEffect, useState, useSyncExternalStore, type ReactNode } from 'react'
import { formatCountdownMs, formatDurationSec } from '../../shared/time.ts'
import {
  type AutonomyLevel,
  type DependencyPolicy,
  type GroupWaitFor,
  type ProgressTrackerSpec,
  type ScheduleMode,
  type TriggerSpec,
  type WakeupTask,
} from '../../shared/types.ts'
import { wakeupClientStore } from '../api-client.ts'
import { pickText, useWakeupLocale } from '../i18n.ts'
import { ensureStyles } from '../styles.ts'
import { MetricSparklines } from './Sparkline.tsx'

export interface WakeupPanelProps {
  readonly sessionId?: string
}

type CreatorTemplateId = 'reminder' | 'cron' | 'http' | 'github_ci' | 'port' | 'pid' | 'log'

const STATUS_LABELS_ZH: Record<WakeupTask['status'], string> = {
  armed: '守望中',
  waking: '已唤醒待决策',
  waiting_group: '待同组汇合',
  waiting_deps: '待前置依赖',
  paused: '已暂停',
  completed: '已完成',
  cancelled: '已取消',
  tripped: '已熔断',
  missed: '已逾期',
}

const STATUS_LABELS_EN: Record<WakeupTask['status'], string> = {
  armed: 'Armed',
  waking: 'Waking',
  waiting_group: 'Waiting Group',
  waiting_deps: 'Waiting Deps',
  paused: 'Paused',
  completed: 'Completed',
  cancelled: 'Cancelled',
  tripped: 'Tripped',
  missed: 'Missed',
}

const AUTONOMY_LABELS_ZH: Record<AutonomyLevel, string> = {
  observe_only: '只读观察',
  auto_recover: '受控自愈',
  full_auto: '全自主',
}

const AUTONOMY_LABELS_EN: Record<AutonomyLevel, string> = {
  observe_only: 'Observe Only',
  auto_recover: 'Auto Recover',
  full_auto: 'Full Auto',
}

const PROBE_TRIGGER_KINDS = new Set([
  'pid_exit',
  'log_pattern',
  'file_watch',
  'stall_detect',
  'command',
  'http_poll',
  'port_watch',
  'inbox_signal',
  'webhook',
])

function triggerChipText(spec: TriggerSpec): string {
  switch (spec.type) {
    case 'pid':
      return `PID ${spec.pid}`
    case 'log_pattern':
      return `Log /${spec.pattern.slice(0, 18)}/`
    case 'file_watch':
      return `File(${spec.condition})`
    case 'stall_detect':
      return `Stall ${spec.stallForSec}s`
    case 'command':
      return 'Command'
    case 'port_watch':
      return `TCP ${spec.host || '127.0.0.1'}:${spec.port} (${spec.condition})`
    case 'http_poll': {
      try {
        const u = new URL(spec.url)
        return `HTTP ${u.host}${u.pathname.slice(0, 14)}`
      } catch {
        return 'HTTP'
      }
    }
  }
}

function copyText(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    return navigator.clipboard
      .writeText(text)
      .then(() => true)
      .catch(() => false)
  }
  return Promise.resolve(false)
}

export function WakeupPanel({ sessionId }: WakeupPanelProps): ReactNode {
  const locale = useWakeupLocale()
  const STATUS_LABELS = locale === 'en' ? STATUS_LABELS_EN : STATUS_LABELS_ZH
  const AUTONOMY_LABELS = locale === 'en' ? AUTONOMY_LABELS_EN : AUTONOMY_LABELS_ZH
  const snap = useSyncExternalStore(wakeupClientStore.subscribe, wakeupClientStore.getSnapshot)
  const [nowTick, setNowTick] = useState(() => wakeupClientStore.getServerNow())
  const [scope, setScope] = useState<'session' | 'all'>(sessionId ? 'session' : 'all')
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const [notice, setNotice] = useState<string | null>(null)

  // Manual creator drawer state
  const [showCreator, setShowCreator] = useState(false)
  const [template, setTemplate] = useState<CreatorTemplateId>('reminder')
  const [title, setTitle] = useState('')
  const [checkPlan, setCheckPlan] = useState('')
  const [mode, setMode] = useState<ScheduleMode>('once')
  const [delay, setDelay] = useState('15m')
  const [cronExpr, setCronExpr] = useState('0 9 * * 1-5')
  const [httpUrl, setHttpUrl] = useState('')
  const [httpJsonPath, setHttpJsonPath] = useState('')
  const [httpPattern, setHttpPattern] = useState('')
  const [httpOnChange, setHttpOnChange] = useState(true)
  const [portHost, setPortHost] = useState('127.0.0.1')
  const [portNum, setPortNum] = useState('3000')
  const [portCond, setPortCond] = useState<'open' | 'closed'>('open')
  const [pidInput, setPidInput] = useState('')
  const [logPath, setLogPath] = useState('')
  const [logPattern, setLogPattern] = useState('ERROR|Exception|finished|completed')
  const [progressPattern, setProgressPattern] = useState('')
  const [adaptiveEta, setAdaptiveEta] = useState(false)
  const [autonomyLevel, setAutonomyLevel] = useState<AutonomyLevel>('auto_recover')
  const [groupId, setGroupId] = useState('')
  const [groupWaitFor, setGroupWaitFor] = useState<GroupWaitFor>('all')
  const [dependsOnInput, setDependsOnInput] = useState('')
  const [dependencyPolicy, setDependencyPolicy] = useState<DependencyPolicy>('all_succeeded')
  const [submitting, setSubmitting] = useState(false)
  const [reportPreview, setReportPreview] = useState<Record<string, string>>({})

  // Inline task editor state
  const [editingTaskId, setEditingTaskId] = useState<string | null>(null)
  const [editTitle, setEditTitle] = useState('')
  const [editCheckPlan, setEditCheckPlan] = useState('')
  const [editMode, setEditMode] = useState<ScheduleMode>('once')
  const [editDelay, setEditDelay] = useState('15m')
  const [editCronExpr, setEditCronExpr] = useState('')
  const [editAutonomy, setEditAutonomy] = useState<AutonomyLevel>('auto_recover')
  const [editMaxWakeups, setEditMaxWakeups] = useState('20')
  const [editSaving, setEditSaving] = useState(false)

  const hasCountdown = snap.tasks.some((t) => t.status === 'armed' && t.nextWakeAt !== null)

  useEffect(() => {
    ensureStyles()
  }, [])

  useEffect(() => {
    if (!hasCountdown) return
    setNowTick(wakeupClientStore.getServerNow())
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return
      setNowTick(wakeupClientStore.getServerNow())
    }, 1000)
    return () => clearInterval(timer)
  }, [hasCountdown])

  const applyTemplate = (id: CreatorTemplateId): void => {
    setTemplate(id)
    if (id === 'reminder') {
      setMode('once')
      setDelay('15m')
      if (!title) setTitle('定时提醒与跟进')
      if (!checkPlan) setCheckPlan('检查任务最新状态并向我汇报进展与下一步建议。')
    } else if (id === 'cron') {
      setMode('cron')
      setCronExpr('0 9 * * 1-5')
      setTitle('周期定时巡检')
      setCheckPlan('执行例行状态检查并汇总变化。')
    } else if (id === 'http') {
      setMode('once')
      setDelay('30m')
      setTitle(pickText(locale, 'HTTP 接口状态监控', 'HTTP Endpoint Watch'))
      setCheckPlan(pickText(locale, '查看接口返回变化并执行后续操作。', 'Inspect API response changes and take the next step.'))
    } else if (id === 'github_ci') {
      setMode('once')
      setDelay('20m')
      setTitle(pickText(locale, 'GitHub Actions CI 监控', 'GitHub Actions CI Watch'))
      setCheckPlan(
        pickText(
          locale,
          '检查最新 GitHub Actions workflow 运行结论，若失败则拉取失败日志分析原因。',
          'Check the latest GitHub Actions workflow conclusion and analyze failing job logs if needed.',
        ),
      )
      setHttpUrl('https://api.github.com/repos/<owner>/<repo>/actions/runs?per_page=1')
      setHttpJsonPath('workflow_runs.0.status')
      setHttpPattern('completed')
      setHttpOnChange(false)
    } else if (id === 'port') {
      setMode('once')
      setDelay('15m')
      setTitle(pickText(locale, 'TCP 端口就绪监控', 'TCP Port Readiness Watch'))
      setCheckPlan(
        pickText(
          locale,
          '确认目标服务端口状态后继续执行联调、测试或部署步骤。',
          'Verify target TCP service port state and proceed with tests or deployment.',
        ),
      )
    } else if (id === 'pid') {
      setMode('once')
      setDelay('30m')
      setTitle('后台进程退出监控')
      setCheckPlan('检查该后台进程的退出状态与输出日志，决定下一步。')
    } else if (id === 'log') {
      setMode('once')
      setDelay('30m')
      setTitle('日志关键字监控')
      setCheckPlan('读取日志文件末尾并分析命中的关键字上下文。')
    }
  }

  const handleCreate = async (): Promise<void> => {
    setNotice(null)
    if (!title.trim()) {
      setNotice('请填写任务标题')
      return
    }
    if (!checkPlan.trim()) {
      setNotice('请填写唤醒后要让 AI 执行的检查内容')
      return
    }

    const triggers: TriggerSpec[] = []
    if ((template === 'http' || template === 'github_ci') && httpUrl.trim()) {
      triggers.push({
        type: 'http_poll',
        url: httpUrl.trim(),
        ...(httpJsonPath.trim() ? { jsonPath: httpJsonPath.trim() } : {}),
        ...(httpPattern.trim() ? { matchPattern: httpPattern.trim() } : {}),
        triggerOnChange: httpOnChange,
        pollIntervalSec: 30,
      })
    } else if (template === 'port' && portNum.trim()) {
      const p = Number(portNum.trim())
      if (!Number.isInteger(p) || p < 1 || p > 65535) {
        setNotice(pickText(locale, '端口号必须在 1–65535 之间', 'Port must be between 1 and 65535'))
        return
      }
      triggers.push({
        type: 'port_watch',
        host: portHost.trim() || '127.0.0.1',
        port: p,
        condition: portCond,
        pollIntervalSec: 5,
      })
    } else if (template === 'pid' && pidInput.trim()) {
      const pidNum = Number(pidInput.trim())
      if (!Number.isInteger(pidNum) || pidNum <= 0) {
        setNotice('PID 必须是正整数')
        return
      }
      triggers.push({ type: 'pid', pid: pidNum })
    } else if (template === 'log' && logPath.trim() && logPattern.trim()) {
      triggers.push({ type: 'log_pattern', path: logPath.trim(), pattern: logPattern.trim() })
    }

    let progressTracker: ProgressTrackerSpec | undefined
    if (progressPattern.trim()) {
      if (template === 'log' && logPath.trim()) {
        progressTracker = {
          source: 'log_file',
          path: logPath.trim(),
          progressPattern: progressPattern.trim(),
          adaptiveEta,
        }
      } else if (template === 'http' && httpUrl.trim()) {
        progressTracker = {
          source: 'http_poll',
          url: httpUrl.trim(),
          progressPattern: progressPattern.trim(),
          adaptiveEta,
        }
      }
    }

    const dependsOn = dependsOnInput
      .split(/[\s,;]+/)
      .map((s) => s.trim())
      .filter(Boolean)

    setSubmitting(true)
    try {
      const res = await wakeupClientStore.sendTaskAction({
        action: 'create',
        sessionId: sessionId || 'default',
        title: title.trim(),
        goal: title.trim(),
        checkPlan: checkPlan.trim(),
        mode,
        autonomyLevel,
        ...(groupId.trim() ? { groupId: groupId.trim(), groupWaitFor } : {}),
        ...(dependsOn.length > 0 ? { dependsOn, dependencyPolicy } : {}),
        ...(mode === 'cron' ? { cronExpr: cronExpr.trim() } : { delay: delay.trim() }),
        ...(triggers.length > 0 ? { triggers } : {}),
        ...(progressTracker ? { progressTracker } : {}),
      })
      if (!res.ok) {
        setNotice(`创建失败：${res.error || '未知错误'}`)
        return
      }
      setNotice(pickText(locale, `已创建守望任务「${title.trim()}」`, `Created wakeup task "${title.trim()}"`))
      setTitle('')
      setCheckPlan('')
      setProgressPattern('')
      setDependsOnInput('')
      setShowCreator(false)
    } finally {
      setSubmitting(false)
    }
  }

  const openEditor = (task: WakeupTask): void => {
    setEditingTaskId(task.id)
    setEditTitle(task.title)
    setEditCheckPlan(task.checkPlan)
    setEditMode(task.mode)
    setEditDelay(formatDurationSec(task.delaySec))
    setEditCronExpr(task.cronExpr ?? '0 9 * * 1-5')
    setEditAutonomy(task.autonomyLevel)
    setEditMaxWakeups(String(task.maxWakeups))
  }

  const handleSaveEdit = async (taskId: string): Promise<void> => {
    setEditSaving(true)
    setNotice(null)
    try {
      const maxW = Number(editMaxWakeups)
      const res = await wakeupClientStore.sendTaskAction({
        action: 'update',
        taskId,
        title: editTitle.trim(),
        checkPlan: editCheckPlan.trim(),
        mode: editMode,
        ...(editMode === 'cron' ? { cronExpr: editCronExpr.trim() } : { delay: editDelay.trim() }),
        autonomyLevel: editAutonomy,
        ...(Number.isInteger(maxW) && maxW >= 1 ? { maxWakeups: maxW } : {}),
      })
      if (!res.ok) {
        setNotice(pickText(locale, `保存修改失败：${res.error || '未知错误'}`, `Update failed: ${res.error || 'unknown error'}`))
        return
      }
      setEditingTaskId(null)
      setNotice(pickText(locale, '任务配置已更新', 'Task updated'))
    } finally {
      setEditSaving(false)
    }
  }

  const handleExportReport = async (task: WakeupTask): Promise<void> => {
    setNotice(null)
    const res = await wakeupClientStore.exportTaskReport(task.id)
    if (!res.ok || !res.markdown) {
      setNotice(`导出失败：${res.error || '未知错误'}`)
      return
    }
    setReportPreview((prev) => ({ ...prev, [task.id]: res.markdown! }))
    setExpanded((prev) => ({ ...prev, [task.id]: true }))
    const copied = await copyText(res.markdown)
    setNotice(copied ? '已复制 Markdown 执行报告到剪贴板（并在详情区展示预览）' : '已生成 Markdown 执行报告，可在下方详情区复制')
  }

  const visibleTasks =
    scope === 'session' && sessionId
      ? snap.tasks.filter((t) => t.sessionId === sessionId)
      : snap.tasks

  const toggleGlobal = async (): Promise<void> => {
    const res = await wakeupClientStore.updateSettings({
      globalEnabled: !snap.settings.globalEnabled,
    })
    if (!res.ok) setNotice(`切换失败：${res.error || '未知错误'}`)
  }

  const runAction = async (body: Record<string, unknown>, okMsg?: string): Promise<void> => {
    setNotice(null)
    const res = await wakeupClientStore.sendTaskAction(body)
    if (!res.ok) {
      setNotice(`操作失败：${res.error || '未知错误'}`)
    } else if (okMsg) {
      setNotice(okMsg)
    }
  }

  const handleCopySignalCmd = async (task: WakeupTask): Promise<void> => {
    const dir = snap.inboxDir || '~/.dsh/dsh-wakeup/inbox'
    const sep = dir.includes('\\') ? '\\' : '/'
    const filePath = `${dir.replace(/[\\/]+$/, '')}${sep}${task.id}.${task.webhookToken}.json`
    const cmd = dir.includes('\\')
      ? `Set-Content -Path "${filePath}" -Value '{"summary":"任务已完成","metrics":{"status":"done"}}' -Encoding UTF8`
      : `printf '{"summary":"done","metrics":{"status":"done"}}' > "${filePath}"`
    const ok = await copyText(cmd)
    setNotice(
      ok
        ? pickText(locale, '已复制本地零端口信号触发命令到剪贴板', 'Copied local signal trigger command to clipboard')
        : `${pickText(locale, '信号文件：', 'Signal file: ')}${filePath}`,
    )
  }

  const activeCount = visibleTasks.filter((t) => t.status === 'armed' || t.status === 'waking' || t.status === 'waiting_group').length
  const waitingDepsCount = visibleTasks.filter((t) => t.status === 'waiting_deps').length
  const completedCount = visibleTasks.filter((t) => t.status === 'completed').length
  const probeInterceptCount = visibleTasks.reduce(
    (sum, t) => sum + t.history.filter((h) => h.kind === 'fired' && h.triggerKind && PROBE_TRIGGER_KINDS.has(h.triggerKind)).length,
    0,
  )

  return (
    <div className="dw-root">
      <div className="dw-toolbar">
        <div className="dw-toolbar-group">
          <button
            type="button"
            className={`dw-pill ${showCreator ? 'dw-pill-active' : ''}`}
            onClick={() => setShowCreator((v) => !v)}
          >
            {showCreator ? '收起新建' : '+ 新建守望'}
          </button>
          <button
            type="button"
            className={`dw-pill ${snap.settings.globalEnabled ? 'dw-pill-active' : 'dw-pill-danger'}`}
            onClick={() => void toggleGlobal()}
          >
            {snap.settings.globalEnabled ? '全局：开启' : '全局：已暂停'}
          </button>
          {snap.keepAwakeActive && (
            <span className="dw-pill dw-pill-awake" title="存在活跃守望任务，已自动防止系统休眠（允许息屏）">
              防休眠中
            </span>
          )}
          {snap.inQuietHours && (
            <span className="dw-pill" title="当前处于安静时段，通知已静音">
              安静时段
            </span>
          )}
          {sessionId && (
            <button
              type="button"
              className={`dw-pill ${scope === 'session' ? 'dw-pill-active' : ''}`}
              onClick={() => setScope(scope === 'session' ? 'all' : 'session')}
            >
              {scope === 'session' ? '当前会话' : '全部会话'}
            </button>
          )}
        </div>
        <div className="dw-toolbar-group">
          <button
            type="button"
            className="dw-pill"
            onClick={() => void wakeupClientStore.refresh()}
          >
            {pickText(locale, '刷新', 'Refresh')}
          </button>
          <button
            type="button"
            className="dw-pill"
            onClick={() =>
              void runAction(
                { action: 'clear_terminal', ...(scope === 'session' && sessionId ? { sessionId } : {}) },
                pickText(locale, '已清理历史记录', 'Cleared archived tasks'),
              )
            }
          >
            {pickText(locale, '清理历史', 'Clear')}
          </button>
        </div>
      </div>

      <div className="dw-stats-bar">
        <span className="dw-stat-item">
          {pickText(locale, '活跃', 'Active')} <span className="dw-stat-val">{activeCount}</span>
        </span>
        {waitingDepsCount > 0 && (
          <span className="dw-stat-item">
            {pickText(locale, '待依赖', 'Pending Deps')} <span className="dw-stat-val">{waitingDepsCount}</span>
          </span>
        )}
        <span className="dw-stat-item">
          {pickText(locale, '已完成', 'Completed')} <span className="dw-stat-val">{completedCount}</span>
        </span>
        <span className="dw-stat-item" title={pickText(locale, '由零 Token 探针或本地信号提前触发的唤醒次数', 'Early wakeups triggered by zero-token probes or local signals')}>
          {pickText(locale, '探针提前拦截', 'Probe Hits')} <span className="dw-stat-val">{probeInterceptCount}</span>
        </span>
      </div>

      {showCreator && (
        <div className="dw-creator">
          <div className="dw-template-bar">
            {(
              [
                ['reminder', pickText(locale, '定时提醒', 'Reminder')],
                ['cron', pickText(locale, 'Cron 巡检', 'Cron')],
                ['http', pickText(locale, 'HTTP 监控', 'HTTP')],
                ['github_ci', 'GitHub CI'],
                ['port', pickText(locale, 'TCP 端口', 'TCP Port')],
                ['pid', pickText(locale, '进程退出', 'PID Exit')],
                ['log', pickText(locale, '日志关键字', 'Log Pattern')],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                className={`dw-pill ${template === id ? 'dw-pill-active' : ''}`}
                onClick={() => applyTemplate(id)}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="dw-form-grid">
            <input
              type="text"
              className="dw-input-full"
              placeholder="任务标题（如：检查 CI 构建状态 / 每日进度巡检）"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
            />
            <textarea
              className="dw-textarea"
              placeholder="唤醒后让 AI 做什么（如：检查接口状态并决定是否重试或汇报）"
              value={checkPlan}
              onChange={(e) => setCheckPlan(e.target.value)}
            />

            <div className="dw-form-row">
              <select
                className="dw-select"
                value={mode}
                onChange={(e) => setMode(e.target.value as ScheduleMode)}
              >
                <option value="once">单次唤醒 (once)</option>
                <option value="cron">Cron 周期 (cron)</option>
                <option value="interval">固定间隔 (interval)</option>
                <option value="backoff">指数退避 (backoff)</option>
              </select>

              {mode === 'cron' ? (
                <input
                  type="text"
                  className="dw-input"
                  style={{ flex: 1 }}
                  placeholder="5 段 Cron，如 0 9 * * 1-5 或 @hourly"
                  value={cronExpr}
                  onChange={(e) => setCronExpr(e.target.value)}
                />
              ) : (
                <input
                  type="text"
                  className="dw-input"
                  style={{ flex: 1 }}
                  placeholder="等待时长，如 5m / 30m / 2h"
                  value={delay}
                  onChange={(e) => setDelay(e.target.value)}
                />
              )}
            </div>

            <div className="dw-form-row">
              {mode === 'cron' ? (
                <>
                  <button type="button" className="dw-btn" onClick={() => setCronExpr('*/30 * * * *')}>每 30 分钟</button>
                  <button type="button" className="dw-btn" onClick={() => setCronExpr('@hourly')}>每小时</button>
                  <button type="button" className="dw-btn" onClick={() => setCronExpr('0 9 * * *')}>每天 09:00</button>
                  <button type="button" className="dw-btn" onClick={() => setCronExpr('0 9 * * 1-5')}>工作日 09:00</button>
                </>
              ) : (
                <>
                  <button type="button" className="dw-btn" onClick={() => setDelay('5m')}>5m</button>
                  <button type="button" className="dw-btn" onClick={() => setDelay('15m')}>15m</button>
                  <button type="button" className="dw-btn" onClick={() => setDelay('30m')}>30m</button>
                  <button type="button" className="dw-btn" onClick={() => setDelay('1h')}>1h</button>
                </>
              )}
            </div>

            {(template === 'http' || template === 'github_ci') && (
              <>
                <input
                  type="text"
                  className="dw-input-full"
                  placeholder="监控 URL（如 https://api.example.com/status）"
                  value={httpUrl}
                  onChange={(e) => setHttpUrl(e.target.value)}
                />
                <div className="dw-form-row">
                  <input
                    type="text"
                    className="dw-input"
                    style={{ flex: 1 }}
                    placeholder="可选 jsonPath（如 data.status）"
                    value={httpJsonPath}
                    onChange={(e) => setHttpJsonPath(e.target.value)}
                  />
                  <input
                    type="text"
                    className="dw-input"
                    style={{ flex: 1 }}
                    placeholder="可选匹配正则（如 passed|done）"
                    value={httpPattern}
                    onChange={(e) => setHttpPattern(e.target.value)}
                  />
                </div>
                <label style={{ fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                  <input
                    type="checkbox"
                    checked={httpOnChange}
                    onChange={(e) => setHttpOnChange(e.target.checked)}
                  />
                  <span>响应内容或状态码发生变化时提前唤醒</span>
                </label>
              </>
            )}

            {template === 'port' && (
              <div className="dw-form-row">
                <input
                  type="text"
                  className="dw-input"
                  style={{ flex: 1 }}
                  placeholder="主机地址（默认 127.0.0.1）"
                  value={portHost}
                  onChange={(e) => setPortHost(e.target.value)}
                />
                <input
                  type="number"
                  className="dw-input"
                  style={{ width: 96 }}
                  placeholder="端口"
                  min={1}
                  max={65535}
                  value={portNum}
                  onChange={(e) => setPortNum(e.target.value)}
                />
                <select
                  className="dw-select"
                  value={portCond}
                  onChange={(e) => setPortCond(e.target.value as 'open' | 'closed')}
                >
                  <option value="open">端口开放就绪</option>
                  <option value="closed">端口关闭断开</option>
                </select>
              </div>
            )}

            {template === 'pid' && (
              <input
                type="number"
                className="dw-input-full"
                placeholder="目标进程 PID（进程退出瞬间提前唤醒）"
                value={pidInput}
                onChange={(e) => setPidInput(e.target.value)}
              />
            )}

            {template === 'log' && (
              <>
                <input
                  type="text"
                  className="dw-input-full"
                  placeholder="日志文件路径（支持 %TEMP% / ~ / 绝对路径）"
                  value={logPath}
                  onChange={(e) => setLogPath(e.target.value)}
                />
                <input
                  type="text"
                  className="dw-input-full"
                  placeholder="触发关键字正则"
                  value={logPattern}
                  onChange={(e) => setLogPattern(e.target.value)}
                />
              </>
            )}

            {(template === 'log' || template === 'http') && (
              <>
                <input
                  type="text"
                  className="dw-input-full"
                  placeholder="可选：进度提取正则（如 (\\d+)% 或 step (\\d+)/(\\d+)）"
                  value={progressPattern}
                  onChange={(e) => setProgressPattern(e.target.value)}
                />
                {progressPattern.trim() && (
                  <label style={{ fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                    <input
                      type="checkbox"
                      checked={adaptiveEta}
                      onChange={(e) => setAdaptiveEta(e.target.checked)}
                    />
                    <span>开启 ETA 动态纠偏（按实时速率自动前移/后移下次唤醒）</span>
                  </label>
                )}
              </>
            )}

            <div className="dw-form-row">
              <select
                className="dw-select"
                value={autonomyLevel}
                onChange={(e) => setAutonomyLevel(e.target.value as AutonomyLevel)}
                title="醒来行动权限档位"
              >
                <option value="observe_only">权限：只读观察</option>
                <option value="auto_recover">权限：受控自愈</option>
                <option value="full_auto">权限：全自主推进</option>
              </select>
              <input
                type="text"
                className="dw-input"
                style={{ flex: 1 }}
                placeholder="可选任务组 ID（多任务聚合汇合）"
                value={groupId}
                onChange={(e) => setGroupId(e.target.value)}
              />
              {groupId.trim() && (
                <select
                  className="dw-select"
                  value={groupWaitFor}
                  onChange={(e) => setGroupWaitFor(e.target.value as GroupWaitFor)}
                >
                  <option value="all">全员就绪合并唤醒</option>
                  <option value="any">各自独立唤醒</option>
                </select>
              )}
            </div>

            <div className="dw-form-row">
              <input
                type="text"
                className="dw-input"
                style={{ flex: 1 }}
                placeholder={pickText(locale, '可选前置依赖任务 ID（逗号分隔，DAG 链式编排）', 'Optional upstream task IDs (comma-separated DAG dependsOn)')}
                value={dependsOnInput}
                onChange={(e) => setDependsOnInput(e.target.value)}
              />
              {dependsOnInput.trim() && (
                <select
                  className="dw-select"
                  value={dependencyPolicy}
                  onChange={(e) => setDependencyPolicy(e.target.value as DependencyPolicy)}
                >
                  <option value="all_succeeded">前置全成功激活</option>
                  <option value="all_completed">前置全终态激活</option>
                  <option value="any_failed">任一失败时补救</option>
                </select>
              )}
            </div>

            <div className="dw-form-row" style={{ justifyContent: 'flex-end' }}>
              <button type="button" className="dw-btn" onClick={() => setShowCreator(false)}>
                取消
              </button>
              <button
                type="button"
                className="dw-btn dw-btn-primary"
                disabled={submitting}
                onClick={() => void handleCreate()}
              >
                {submitting ? '创建中...' : '立即创建守望'}
              </button>
            </div>
          </div>
        </div>
      )}

      {notice && (
        <div style={{ padding: '6px 12px', fontSize: 12, opacity: 0.85, borderBottom: '1px solid rgba(128,128,128,0.18)' }}>
          {notice}
        </div>
      )}
      {snap.error && (
        <div style={{ padding: '6px 12px', fontSize: 12, color: '#ef4444' }}>
          连接异常：{snap.error}
        </div>
      )}

      <div className="dw-list">
        {snap.loading && visibleTasks.length === 0 ? (
          <div className="dw-empty">正在加载任务守望状态...</div>
        ) : visibleTasks.length === 0 ? (
          <div className="dw-empty">
            <div>当前没有活跃的定时唤醒任务</div>
            <div style={{ marginTop: 6, fontSize: 12 }}>
              点击上方「+ 新建守望」手动创建定时/Cron/接口监控任务，或在对话中直接让 AI 帮你挂起异步守望。
            </div>
          </div>
        ) : (
          visibleTasks.map((task) => {
            const isOpen = Boolean(expanded[task.id])
            const isTerminal =
              task.status === 'completed' || task.status === 'cancelled' || task.status === 'tripped'
            const countdown =
              task.status === 'armed' && task.nextWakeAt !== null
                ? formatCountdownMs(task.nextWakeAt - nowTick)
                : null

            return (
              <div key={task.id} className="dw-card">
                <div className="dw-card-header">
                  <div className="dw-card-title">{task.title}</div>
                  <span className={`dw-badge dw-status-${task.status}`}>
                    {STATUS_LABELS[task.status] ?? task.status}
                  </span>
                </div>

                <div className="dw-meta-row">
                  {countdown && <span className="dw-countdown">倒计时 {countdown}</span>}
                  <span>{task.mode === 'cron' && task.cronExpr ? `cron ${task.cronExpr}` : `模式 ${task.mode}`}</span>
                  <span>
                    轮次 {task.wakeupCount}/{task.maxWakeups}
                  </span>
                  <span className="dw-chip">{AUTONOMY_LABELS[task.autonomyLevel] ?? task.autonomyLevel}</span>
                  {task.groupId && (
                    <span className="dw-chip dw-chip-group">
                      组:{task.groupId} ({task.groupWaitFor === 'all' ? '全员汇合' : '独立'})
                    </span>
                  )}
                  {task.dependsOn && task.dependsOn.length > 0 && (
                    <span className="dw-chip">
                      {pickText(locale, '依赖', 'Deps')}: {task.dependsOn.join(', ')} ({task.dependencyPolicy ?? 'all_succeeded'})
                    </span>
                  )}
                  {task.consecutiveNoProgress >= 2 && (
                    <span className="dw-chip dw-chip-warn">
                      连续 {task.consecutiveNoProgress} 轮无进展
                    </span>
                  )}
                  {task.humanIntervenedSinceSchedule && <span>期间有真人插话</span>}
                </div>

                {task.progress && (
                  <div className="dw-progress-wrap">
                    <div className="dw-progress-meta">
                      <span>
                        进度 {task.progress.percent.toFixed(1)}%
                        {task.progress.current !== undefined && task.progress.total !== undefined
                          ? ` (${task.progress.current}/${task.progress.total})`
                          : ''}
                      </span>
                      <span>
                        {typeof task.progress.etaMs === 'number' && task.progress.etaMs > 0
                          ? `预计剩余 ${formatDurationSec(task.progress.etaMs / 1000)}`
                          : task.progress.ratePerMin !== undefined
                            ? `${task.progress.ratePerMin}%/min`
                            : ''}
                      </span>
                    </div>
                    <div className="dw-progress-track">
                      <div
                        className="dw-progress-fill"
                        style={{ width: `${Math.max(0, Math.min(100, task.progress.percent))}%` }}
                      />
                    </div>
                  </div>
                )}

                <MetricSparklines series={task.metricSeries} />

                {task.triggers.length > 0 && (
                  <div className="dw-triggers">
                    {task.triggers.map((tr, idx) => (
                      <span key={tr.id || idx} className="dw-chip">
                        {triggerChipText(tr)}
                      </span>
                    ))}
                  </div>
                )}

                {task.outcomeSummary && (
                  <div style={{ fontSize: 12, opacity: 0.85 }}>{task.outcomeSummary}</div>
                )}

                <div className="dw-actions">
                  {!isTerminal && (
                    <button
                      type="button"
                      className="dw-btn dw-btn-primary"
                      onClick={() => void runAction({ action: 'now', taskId: task.id }, `已触发唤醒 ${task.title}`)}
                    >
                      立即唤醒
                    </button>
                  )}
                  {task.status === 'armed' && (
                    <button
                      type="button"
                      className="dw-btn"
                      onClick={() =>
                        void runAction({ action: 'delay', taskId: task.id, delaySec: 600 }, '已延后 10 分钟')
                      }
                    >
                      +10m
                    </button>
                  )}
                  {task.status === 'armed' && (
                    <button
                      type="button"
                      className="dw-btn"
                      onClick={() => void runAction({ action: 'pause', taskId: task.id })}
                    >
                      暂停
                    </button>
                  )}
                  {(task.status === 'paused' || task.status === 'missed' || task.status === 'tripped') && (
                    <button
                      type="button"
                      className="dw-btn dw-btn-primary"
                      onClick={() => void runAction({ action: 'resume', taskId: task.id })}
                    >
                      恢复
                    </button>
                  )}
                  {!isTerminal && (
                    <button
                      type="button"
                      className="dw-btn"
                      onClick={() => void runAction({ action: 'complete', taskId: task.id })}
                    >
                      标记完成
                    </button>
                  )}
                  {!isTerminal && (
                    <button
                      type="button"
                      className="dw-btn"
                      onClick={() => (editingTaskId === task.id ? setEditingTaskId(null) : openEditor(task))}
                    >
                      {editingTaskId === task.id ? pickText(locale, '取消编辑', 'Close Edit') : pickText(locale, '编辑', 'Edit')}
                    </button>
                  )}
                  {!isTerminal && (
                    <button
                      type="button"
                      className="dw-btn"
                      onClick={() => void runAction({ action: 'cancel', taskId: task.id })}
                    >
                      {pickText(locale, '取消', 'Cancel')}
                    </button>
                  )}
                  <button
                    type="button"
                    className="dw-btn"
                    onClick={() => void handleCopySignalCmd(task)}
                  >
                    {pickText(locale, '复制信号命令', 'Copy Signal Cmd')}
                  </button>
                  <button
                    type="button"
                    className="dw-btn"
                    onClick={() => void handleExportReport(task)}
                  >
                    导出报告
                  </button>
                  <button
                    type="button"
                    className="dw-btn"
                    onClick={() => setExpanded((prev) => ({ ...prev, [task.id]: !prev[task.id] }))}
                  >
                    {isOpen ? '收起详情' : '详情与记录'}
                  </button>
                </div>

                {editingTaskId === task.id && (
                  <div className="dw-editor">
                    <input
                      type="text"
                      className="dw-input-full"
                      value={editTitle}
                      onChange={(e) => setEditTitle(e.target.value)}
                      placeholder={pickText(locale, '任务标题', 'Task title')}
                    />
                    <textarea
                      className="dw-textarea"
                      value={editCheckPlan}
                      onChange={(e) => setEditCheckPlan(e.target.value)}
                      placeholder={pickText(locale, '醒来检查计划', 'Check plan')}
                    />
                    <div className="dw-form-row">
                      <select
                        className="dw-select"
                        value={editMode}
                        onChange={(e) => setEditMode(e.target.value as ScheduleMode)}
                      >
                        <option value="once">once</option>
                        <option value="cron">cron</option>
                        <option value="interval">interval</option>
                        <option value="backoff">backoff</option>
                      </select>
                      {editMode === 'cron' ? (
                        <input
                          type="text"
                          className="dw-input"
                          style={{ flex: 1 }}
                          value={editCronExpr}
                          onChange={(e) => setEditCronExpr(e.target.value)}
                          placeholder="0 9 * * 1-5"
                        />
                      ) : (
                        <input
                          type="text"
                          className="dw-input"
                          style={{ flex: 1 }}
                          value={editDelay}
                          onChange={(e) => setEditDelay(e.target.value)}
                          placeholder="15m"
                        />
                      )}
                    </div>
                    <div className="dw-form-row">
                      <select
                        className="dw-select"
                        value={editAutonomy}
                        onChange={(e) => setEditAutonomy(e.target.value as AutonomyLevel)}
                      >
                        <option value="observe_only">{AUTONOMY_LABELS.observe_only}</option>
                        <option value="auto_recover">{AUTONOMY_LABELS.auto_recover}</option>
                        <option value="full_auto">{AUTONOMY_LABELS.full_auto}</option>
                      </select>
                      <input
                        type="number"
                        className="dw-input"
                        style={{ width: 84 }}
                        min={1}
                        max={500}
                        value={editMaxWakeups}
                        onChange={(e) => setEditMaxWakeups(e.target.value)}
                        title={pickText(locale, '最大唤醒轮次', 'Max wakeups')}
                      />
                      <button
                        type="button"
                        className="dw-btn dw-btn-primary"
                        disabled={editSaving}
                        onClick={() => void handleSaveEdit(task.id)}
                      >
                        {editSaving ? pickText(locale, '保存中...', 'Saving...') : pickText(locale, '保存修改', 'Save')}
                      </button>
                    </div>
                  </div>
                )}

                {isOpen && (
                  <div className="dw-details">
                    <div>
                      <span className="dw-section-label">任务 ID</span>
                      <div>{task.id}</div>
                    </div>
                    <div>
                      <span className="dw-section-label">目标</span>
                      <div>{task.goal}</div>
                    </div>
                    <div>
                      <span className="dw-section-label">醒来检查计划</span>
                      <pre className="dw-pre">{task.checkPlan}</pre>
                    </div>
                    {task.nextActionRules && (
                      <div>
                        <span className="dw-section-label">下一步决策规则</span>
                        <pre className="dw-pre">{task.nextActionRules}</pre>
                      </div>
                    )}
                    {task.metricsHistory.length > 0 && (
                      <div>
                        <span className="dw-section-label">
                          历史状态与指标轨迹（最近 {task.metricsHistory.length} 条）
                        </span>
                        <pre className="dw-pre">
                          {task.metricsHistory
                            .slice(-8)
                            .map(
                              (m) =>
                                `#${m.wakeupIndex} ${new Date(m.at).toLocaleTimeString()} ${JSON.stringify(m.values)}${m.note ? ` (${m.note})` : ''}`,
                            )
                            .join('\n')}
                        </pre>
                      </div>
                    )}
                    {reportPreview[task.id] && (
                      <div>
                        <span className="dw-section-label">Markdown 执行报告预览</span>
                        <pre className="dw-pre">{reportPreview[task.id]}</pre>
                      </div>
                    )}
                    {task.history.length > 0 && (
                      <div>
                        <span className="dw-section-label">调度日志</span>
                        <pre className="dw-pre">
                          {task.history
                            .slice(-8)
                            .map((h) => `${new Date(h.at).toLocaleTimeString()} [${h.kind}] ${h.summary}`)
                            .join('\n')}
                        </pre>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )
          })
        )}
      </div>
    </div>
  )
}

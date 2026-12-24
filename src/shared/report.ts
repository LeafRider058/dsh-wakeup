/** Structured Markdown execution report generator for any wakeup task. */

import { formatDurationSec } from './time.ts'
import type { WakeupTask } from './types.ts'

function formatTime(ms: number): string {
  return new Date(ms).toLocaleString()
}

export function formatTaskReportMarkdown(task: WakeupTask, nowMs = Date.now()): string {
  const elapsedSec = Math.max(0, Math.round(((task.status === 'completed' || task.status === 'cancelled' ? task.updatedAt : nowMs) - task.createdAt) / 1000))
  const lines: string[] = [
    `# 任务守望执行报告：${task.title}`,
    '',
    '## 概览',
    `- **任务 ID**：\`${task.id}\``,
    `- **所属会话**：\`${task.sessionId}\``,
    `- **当前状态**：${task.status}${task.outcome ? ` (${task.outcome})` : ''}`,
    `- **调度模式**：${task.mode}${task.cronExpr ? ` (\`${task.cronExpr}\`)` : ''}`,
    `- **行动权限档位**：${task.autonomyLevel}`,
    ...(task.groupId ? [`- **所属任务组**：\`${task.groupId}\`（汇合模式：${task.groupWaitFor ?? 'any'}）`] : []),
    `- **执行轮次**：${task.wakeupCount} / ${task.maxWakeups}${task.consecutiveNoProgress > 0 ? `（连续零进展 ${task.consecutiveNoProgress} 次）` : ''}`,
    `- **创建时间**：${formatTime(task.createdAt)}`,
    `- **最近更新**：${formatTime(task.updatedAt)}（总跨度 ${formatDurationSec(elapsedSec)}）`,
  ]

  if (task.progress) {
    const p = task.progress
    const etaStr = typeof p.etaMs === 'number' && p.etaMs > 0 ? `，预计剩余 ${formatDurationSec(p.etaMs / 1000)}` : ''
    const stepStr = p.current !== undefined && p.total !== undefined ? ` (${p.current}/${p.total})` : ''
    lines.push(`- **最新进度**：${p.percent.toFixed(1)}%${stepStr}${etaStr}`)
  }

  if (task.outcomeSummary) {
    lines.push('', '## 最终结论', task.outcomeSummary)
  }

  lines.push('', '## 目标与检查计划', `- **目标**：${task.goal}`, `- **检查计划**：${task.checkPlan}`)
  if (task.nextActionRules) {
    lines.push(`- **决策规则**：${task.nextActionRules}`)
  }

  // Numeric trend summary from metricSeries
  const seriesEntries = Object.entries(task.metricSeries ?? {}).filter(([, pts]) => pts.length > 0)
  if (seriesEntries.length > 0) {
    lines.push('', '## 关键数值趋势汇总', '| 指标 | 起始值 | 最新值 | 变化量 | 最小值 | 最大值 | 采样点 |', '| :--- | ---: | ---: | ---: | ---: | ---: | ---: |')
    for (const [key, pts] of seriesEntries) {
      const first = pts[0].value
      const last = pts[pts.length - 1].value
      const delta = last - first
      const min = Math.min(...pts.map((p) => p.value))
      const max = Math.max(...pts.map((p) => p.value))
      const sign = delta > 0 ? '+' : ''
      const fmt = (n: number) => (Number.isInteger(n) ? String(n) : Number(n.toFixed(4)).toString())
      lines.push(`| ${key} | ${fmt(first)} | ${fmt(last)} | ${sign}${fmt(delta)} | ${fmt(min)} | ${fmt(max)} | ${pts.length} |`)
    }
  }

  if (task.metricsHistory.length > 0) {
    lines.push('', '## 历次检查快照')
    for (const snap of task.metricsHistory) {
      const kv = Object.entries(snap.values)
        .map(([k, v]) => `${k}=${String(v)}`)
        .join(', ')
      lines.push(`- 第 ${snap.wakeupIndex} 轮 (${formatTime(snap.at)}): ${kv}${snap.note ? ` — ${snap.note}` : ''}`)
    }
  }

  if (task.triggers.length > 0) {
    lines.push('', '## 挂载的哨兵探针')
    for (const tr of task.triggers) {
      lines.push(`- \`${tr.type}\`${tr.label ? ` (${tr.label})` : ''}: ${JSON.stringify(tr)}`)
    }
  }

  if (task.history.length > 0) {
    lines.push('', '## 调度与触发时间线')
    for (const entry of task.history) {
      lines.push(`- \`${formatTime(entry.at)}\` **[${entry.kind}]** ${entry.summary}`)
    }
  }

  return lines.join('\n')
}

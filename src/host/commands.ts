/** Slash command `/wakeup` registered on DSH ctx.commands. */

import { formatCountdownMs } from '../shared/time.ts'
import type { WakeupScheduler } from './scheduler.ts'
import type { WakeupStore } from './store.ts'

export interface CommandInvocationLike {
  readonly rawInput?: string
  readonly sessionId?: string
  readonly session?: { readonly id?: string; readonly header?: { readonly id?: string } }
  readonly agent?: { readonly id?: string; readonly session?: { readonly id?: string } }
}

export interface CommandRegistryLike {
  register(definition: {
    readonly name: string
    readonly description: string
    readonly input?: { readonly hint?: string }
    handler(invocation: CommandInvocationLike): Promise<{ readonly kind: 'success' | 'error'; readonly text: string }>
  }): () => void
}

function sessionIdOf(inv: CommandInvocationLike): string | undefined {
  return inv.sessionId || inv.session?.id || inv.session?.header?.id || inv.agent?.session?.id || inv.agent?.id
}

function helpText(): string {
  return [
    '用法：/wakeup <子命令> [参数]',
    '- /wakeup 或 /wakeup list [--all]    查看当前会话（或全局）守望任务',
    '- /wakeup now <taskId>              立刻触发一次唤醒',
    '- /wakeup pause [taskId|all]        暂停指定任务，或传 all 关闭全局守望开关',
    '- /wakeup resume [taskId|all]       恢复指定任务，或传 all 开启全局守望开关',
    '- /wakeup cancel <taskId>           取消指定守望任务',
    '- /wakeup clear                     清理已结束的历史任务',
  ].join('\n')
}

export function registerWakeupCommand(
  commands: CommandRegistryLike,
  deps: {
    readonly store: WakeupStore
    readonly scheduler: WakeupScheduler
    readonly now?: () => number
  },
): () => void {
  const now = deps.now ?? (() => Date.now())

  return commands.register({
    name: 'wakeup',
    description: '查看、立即唤醒、暂停、恢复或取消当前会话的长任务定时守望。',
    input: { hint: 'list [--all] | now <id> | pause [id|all] | resume [id|all] | cancel <id> | clear' },
    handler: async (invocation) => {
      const raw = (invocation.rawInput ?? '').trim()
      const parts = raw ? raw.split(/\s+/) : []
      const sub = (parts[0] || 'list').toLowerCase()
      const arg1 = parts[1]
      const currentSessionId = sessionIdOf(invocation)

      try {
        if (sub === 'help' || sub === '-h' || sub === '--help') {
          return { kind: 'success', text: helpText() }
        }

        if (sub === 'list' || sub === 'ls' || sub === 'status') {
          const all = parts.includes('--all') || parts.includes('-a')
          const tasks = deps.store.listTasks({
            sessionId: all ? undefined : currentSessionId,
            includeTerminal: parts.includes('--history'),
          })
          const enabled = deps.store.getSettings().globalEnabled
          if (tasks.length === 0) {
            return {
              kind: 'success',
              text: `${all ? '全局' : '当前会话'}暂无活跃守望任务（全局总开关：${enabled ? '开启' : '已暂停'}）。`,
            }
          }
          const lines = [`守望任务 (${tasks.length} 个，全局总开关：${enabled ? '开启' : '已暂停'}):`]
          for (const t of tasks) {
            const countdown = t.nextWakeAt !== null ? `剩余 ${formatCountdownMs(t.nextWakeAt - now())}` : t.status
            lines.push(
              `- ${t.id} | ${t.title} | ${t.status} | ${countdown} | 轮次 ${t.wakeupCount}/${t.maxWakeups} | 探针 ${t.triggers.length}`,
            )
          }
          return { kind: 'success', text: lines.join('\n') }
        }

        if (sub === 'now' || sub === 'fire') {
          const targetId =
            arg1 ||
            deps.store.listTasks({ sessionId: currentSessionId, includeTerminal: false }).find((t) => t.status === 'armed')?.id
          if (!targetId) return { kind: 'error', text: '请指定 taskId，或当前会话无等待中的守望任务。' }
          const task = deps.scheduler.triggerNow(targetId, '用户通过 /wakeup now 手动唤醒')
          return { kind: 'success', text: `已立即触发唤醒「${task.title}」(${task.id})。` }
        }

        if (sub === 'pause') {
          if (!arg1 || arg1 === 'all') {
            deps.store.updateSettings({ globalEnabled: false })
            return { kind: 'success', text: '已关闭全局守望总开关（所有定时唤醒与探针已暂停）。' }
          }
          const task = deps.scheduler.pauseTask(arg1, '用户通过 /wakeup pause 暂停')
          return { kind: 'success', text: `已暂停守望任务「${task.title}」(${task.id})。` }
        }

        if (sub === 'resume') {
          if (!arg1 || arg1 === 'all') {
            deps.store.updateSettings({ globalEnabled: true })
            return { kind: 'success', text: '已开启全局守望总开关。' }
          }
          const task = deps.scheduler.resumeTask(arg1)
          return { kind: 'success', text: `已恢复守望任务「${task.title}」(${task.id})。` }
        }

        if (sub === 'cancel' || sub === 'stop') {
          if (!arg1) return { kind: 'error', text: '用法：/wakeup cancel <taskId>' }
          const task = deps.scheduler.cancelTask(arg1, '用户通过 /wakeup cancel 取消')
          return { kind: 'success', text: `已取消守望任务「${task.title}」(${task.id})。` }
        }

        if (sub === 'clear') {
          const count = deps.store.clearTerminalTasks(parts.includes('--all') ? undefined : currentSessionId)
          return { kind: 'success', text: `已清理 ${count} 条已结束的守望记录。` }
        }

        return { kind: 'error', text: `未知子命令 "${sub}"。\n${helpText()}` }
      } catch (err) {
        return { kind: 'error', text: err instanceof Error ? err.message : String(err) }
      }
    },
  })
}

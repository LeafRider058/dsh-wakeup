/** Cross-platform zero-dependency OS Wake Lock (prevents system sleep while allowing display off). */

import { spawn, type ChildProcess } from 'node:child_process'

export interface KeepAwakeBackend {
  acquire(): void
  release(): void
}

export interface KeepAwakeOptions {
  readonly backend?: KeepAwakeBackend
  readonly log?: (level: 'info' | 'warn' | 'error', message: string) => void
}

function createNativeBackend(log: (level: 'info' | 'warn' | 'error', message: string) => void): KeepAwakeBackend {
  let child: ChildProcess | null = null

  const stopChild = (): void => {
    if (!child) return
    const proc = child
    child = null
    try {
      proc.stdin?.end()
    } catch {
      // ignore
    }
    try {
      proc.kill()
    } catch {
      // ignore
    }
  }

  return {
    acquire(): void {
      if (child) return
      try {
        if (process.platform === 'win32') {
          // Hold ES_CONTINUOUS (0x80000000) | ES_SYSTEM_REQUIRED (0x00000001) on a tiny idle PowerShell thread.
          // Display is still allowed to turn off to save power; OS sleep is prevented until stdin closes.
          const psScript = [
            '$sig = "[DllImport(\\"kernel32.dll\\")] public static extern uint SetThreadExecutionState(uint esFlags);"',
            '$t = Add-Type -MemberDefinition $sig -Name WinSleepLock -Namespace DshWakeup -PassThru',
            '[void]$t::SetThreadExecutionState([uint32]2147483649)',
            'try { while ($null -ne [Console]::In.ReadLine()) {} } finally { [void]$t::SetThreadExecutionState([uint32]2147483648) }',
          ].join('; ')
          child = spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', psScript], {
            stdio: ['pipe', 'ignore', 'ignore'],
            windowsHide: true,
          })
        } else if (process.platform === 'darwin') {
          // -i prevents idle system sleep while still allowing display sleep
          child = spawn('caffeinate', ['-i', '-w', String(process.pid)], {
            stdio: 'ignore',
          })
        } else if (process.platform === 'linux') {
          child = spawn(
            'systemd-inhibit',
            ['--what=idle:sleep', '--who=dsh-wakeup', '--why=Active dsh-wakeup tasks', 'sleep', 'infinity'],
            { stdio: 'ignore' },
          )
        } else {
          return
        }

        child.on('error', (err) => {
          log('warn', `防系统休眠锁启动失败（已降级忽略）：${err.message}`)
          child = null
        })
        child.on('exit', () => {
          child = null
        })
        if (typeof child.unref === 'function') {
          child.unref()
        }
      } catch (err) {
        log('warn', `防系统休眠锁不可用：${err instanceof Error ? err.message : String(err)}`)
        child = null
      }
    },
    release(): void {
      stopChild()
    },
  }
}

export class KeepAwakeManager {
  private readonly backend: KeepAwakeBackend
  private active = false
  private disposed = false

  constructor(options: KeepAwakeOptions = {}) {
    this.backend = options.backend ?? createNativeBackend(options.log ?? (() => {}))
  }

  isActive(): boolean {
    return this.active
  }

  /** Synchronize OS wake lock state with whether keep-awake should be held right now. */
  sync(shouldHold: boolean): boolean {
    if (this.disposed) return false
    if (shouldHold && !this.active) {
      this.backend.acquire()
      this.active = true
    } else if (!shouldHold && this.active) {
      this.backend.release()
      this.active = false
    }
    return this.active
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    if (this.active) {
      this.backend.release()
      this.active = false
    }
  }
}

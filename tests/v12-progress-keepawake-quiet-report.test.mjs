import assert from 'node:assert/strict'
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { isInQuietHours, normalizeHhMm } from '../src/shared/quiet-hours.ts'
import { formatTaskReportMarkdown } from '../src/shared/report.ts'
import { KeepAwakeManager } from '../src/host/keep-awake.ts'
import {
  ProgressTrackerEngine,
  computeRateAndEta,
  parseLatestMetrics,
  parseLatestProgress,
} from '../src/host/progress-tracker.ts'
import { WakeupScheduler } from '../src/host/scheduler.ts'
import { WakeupStore } from '../src/host/store.ts'

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), 'dsh-wakeup-v12-'))
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitFor(predicate, timeoutMs = 3000) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return true
    await sleep(25)
  }
  return false
}

test('quiet hours evaluates same-day and overnight windows accurately', () => {
  assert.equal(normalizeHhMm('8:05', '08:00'), '08:05')
  assert.equal(normalizeHhMm('bad', '23:00'), '23:00')

  const overnight = { enabled: true, start: '23:00', end: '08:00' }
  assert.equal(isInQuietHours(overnight, new Date(2026, 5, 15, 23, 30).getTime()), true)
  assert.equal(isInQuietHours(overnight, new Date(2026, 5, 16, 2, 15).getTime()), true)
  assert.equal(isInQuietHours(overnight, new Date(2026, 5, 16, 8, 0).getTime()), false)
  assert.equal(isInQuietHours(overnight, new Date(2026, 5, 16, 14, 0).getTime()), false)

  const daytime = { enabled: true, start: '12:00', end: '14:00' }
  assert.equal(isInQuietHours(daytime, new Date(2026, 5, 15, 12, 30).getTime()), true)
  assert.equal(isInQuietHours(daytime, new Date(2026, 5, 15, 14, 1).getTime()), false)

  assert.equal(isInQuietHours({ enabled: false, start: '00:00', end: '23:59' }), false)
})

test('KeepAwakeManager acquires once, releases cleanly, and releases on dispose', () => {
  let acquires = 0
  let releases = 0
  const mgr = new KeepAwakeManager({
    backend: {
      acquire() {
        acquires += 1
      },
      release() {
        releases += 1
      },
    },
  })

  assert.equal(mgr.isActive(), false)
  mgr.sync(true)
  mgr.sync(true)
  assert.equal(acquires, 1)
  assert.equal(mgr.isActive(), true)

  mgr.sync(false)
  assert.equal(releases, 1)
  assert.equal(mgr.isActive(), false)

  mgr.sync(true)
  assert.equal(acquires, 2)
  mgr.dispose()
  assert.equal(releases, 2)
  assert.equal(mgr.isActive(), false)
})

test('progress parser, metric series, adaptive ETA rescheduling, and Markdown report export', async () => {
  assert.equal(parseLatestProgress('progress: 42.5%\nprogress: 65%', 'progress:\\s*([\\d.]+)%', 1000)?.percent, 65)
  const stepParsed = parseLatestProgress('step 15/60', 'step\\s+(\\d+)\\s*/\\s*(\\d+)', 1000)
  assert.equal(stepParsed?.percent, 25)
  assert.equal(stepParsed?.current, 15)
  assert.equal(stepParsed?.total, 60)

  const metrics = parseLatestMetrics('loss=0.81 rps=120\nloss=0.42 rps=135', {
    loss: 'loss=([\\d.]+)',
    rps: 'rps=([\\d.]+)',
  })
  assert.equal(metrics.loss, 0.42)
  assert.equal(metrics.rps, 135)

  const rate = computeRateAndEta([
    { at: 0, percent: 20 },
    { at: 60_000, percent: 40 },
  ])
  assert.equal(rate.ratePerMin, 20)
  assert.equal(rate.etaMs, 180_000)

  // Live ProgressTrackerEngine + Adaptive ETA adjustment
  const dir = makeTempDir()
  try {
    const logFile = join(dir, 'job.log')
    writeFileSync(logFile, 'step 20/100 loss=0.90\n', 'utf8')

    let clock = 1_700_000_000_000
    const store = new WakeupStore(dir)
    store.updateSettings({ minIntervalSec: 30 })
    const scheduler = new WakeupScheduler(store, { now: () => clock, driftWatchdogMs: 0 })
    const tracker = new ProgressTrackerEngine({
      getSettings: () => store.getSettings(),
      getTask: (id) => store.getTask(id),
      onProgressSample: (id, p, m) => scheduler.recordProgressSample(id, p, m),
      onAdaptiveEtaAdjust: (id, wakeAt, reason) => scheduler.adjustWakeTimeFromEta(id, wakeAt, reason),
      now: () => clock,
      minPollMs: 40,
      minAdjustDeltaMs: 10_000,
    })
    scheduler.setHooks({
      onArmedTasksChanged: (armed) => tracker.syncArmedTasks(armed),
    })

    // Initially scheduled 2 hours from now
    const task = scheduler.scheduleTask({
      sessionId: 'sess-eta',
      title: 'Batch Render Job',
      checkPlan: 'Verify output video',
      delaySec: 7200,
      progressTracker: {
        source: 'log_file',
        path: logFile,
        progressPattern: 'step\\s+(\\d+)/(\\d+)',
        metricPatterns: { loss: 'loss=([\\d.]+)' },
        pollIntervalSec: 0.04,
        adaptiveEta: true,
      },
    })
    const initialWakeAt = task.nextWakeAt
    assert.ok(initialWakeAt)

    await waitFor(() => store.getTask(task.id)?.progress?.percent === 20, 2000)

    // Advance virtual clock by 60s and jump progress from 20% -> 60% (ETA ~ 60s, much sooner than 2h!)
    clock += 60_000
    appendFileSync(logFile, 'step 60/100 loss=0.45\n', 'utf8')

    const adjusted = await waitFor(() => {
      const latest = store.getTask(task.id)
      return latest?.progress?.percent === 60 && latest.nextWakeAt !== null && latest.nextWakeAt < initialWakeAt - 600_000
    }, 2500)
    assert.equal(adjusted, true)

    const latestTask = store.getTask(task.id)
    assert.ok(latestTask)
    assert.equal(latestTask.metricSeries?.loss?.length, 2)

    // Verify Markdown report output
    const report = formatTaskReportMarkdown(latestTask, clock)
    assert.match(report, /# 任务守望执行报告：Batch Render Job/)
    assert.match(report, /\| loss \| 0\.9 \| 0\.45 \| -0\.45 \|/)
    assert.match(report, /60\.0% \(60\/100\)/)
    assert.match(report, /动态 ETA 纠偏/)

    // Verify snoozeTask
    const beforeSnooze = latestTask.nextWakeAt
    const snoozed = scheduler.snoozeTask(task.id, 30, '用户输入中自动礼让')
    assert.equal(snoozed.nextWakeAt, beforeSnooze + 30_000)

    tracker.dispose()
    scheduler.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

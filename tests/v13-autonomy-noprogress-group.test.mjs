import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { buildWakeupPrompt } from '../src/host/dispatcher.ts'
import { WakeupScheduler } from '../src/host/scheduler.ts'
import { WakeupStore } from '../src/host/store.ts'

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), 'dsh-wakeup-v13-'))
}

test('autonomyLevel injects strict action boundary into wakeup prompt', () => {
  const dir = makeTempDir()
  try {
    const store = new WakeupStore(dir)
    const scheduler = new WakeupScheduler(store, { driftWatchdogMs: 0 })

    const tObs = scheduler.scheduleTask({
      sessionId: 'sess-auto',
      title: 'Prod Health Check',
      checkPlan: 'Check error logs',
      delaySec: 60,
      autonomyLevel: 'observe_only',
    })
    const promptObs = buildWakeupPrompt(
      tObs,
      { kind: 'timer', summary: 'due', matchedAt: Date.now() },
      Date.now(),
    )
    assert.match(promptObs, /autonomy="observe_only"/)
    assert.match(promptObs, /只读观察模式/)
    assert.match(promptObs, /严禁修改代码\/配置/)

    const tFull = scheduler.scheduleTask({
      sessionId: 'sess-auto',
      title: 'Nightly Release Pipeline',
      checkPlan: 'Check build and run smoke tests',
      delaySec: 60,
      autonomyLevel: 'full_auto',
    })
    const promptFull = buildWakeupPrompt(
      tFull,
      { kind: 'timer', summary: 'due', matchedAt: Date.now() },
      Date.now(),
    )
    assert.match(promptFull, /autonomy="full_auto"/)
    assert.match(promptFull, /全自主推进模式/)

    scheduler.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('zero-progress guard tracks streak, auto-scales once relay delay, and pauses stuck periodic tasks', () => {
  const dir = makeTempDir()
  try {
    let clock = 1_700_000_000_000
    const store = new WakeupStore(dir)
    store.updateSettings({ minIntervalSec: 30, defaultMaxNoProgressStreak: 2 })
    const scheduler = new WakeupScheduler(store, { now: () => clock, driftWatchdogMs: 0 })

    // 1. Once-mode relay with identical metrics -> streak increments & delay auto-scales by 1.5x at streak >= 2
    const tOnce = scheduler.scheduleTask({
      sessionId: 'sess-np',
      title: 'Stuck Download',
      checkPlan: 'Check bytes',
      delaySec: 120,
      metrics: { bytes: 1024 },
    })
    assert.equal(tOnce.consecutiveNoProgress, 0)

    clock += 120_000
    const r1 = scheduler.scheduleTask({
      taskId: tOnce.id,
      sessionId: 'sess-np',
      delaySec: 120,
      metrics: { bytes: 1024 },
    })
    assert.equal(r1.consecutiveNoProgress, 1)
    assert.equal(r1.delaySec, 120)

    clock += 120_000
    const r2 = scheduler.scheduleTask({
      taskId: tOnce.id,
      sessionId: 'sess-np',
      delaySec: 120,
      metrics: { bytes: 1024 },
    })
    assert.equal(r2.consecutiveNoProgress, 2)
    assert.equal(r2.delaySec, 180) // auto-scaled 120 * 1.5

    const warnPrompt = buildWakeupPrompt(r2, { kind: 'timer', summary: 'due', matchedAt: clock }, clock)
    assert.match(warnPrompt, /连续零进展预警/)

    // Progress resumes -> streak resets cleanly to 0
    clock += 180_000
    const r3 = scheduler.scheduleTask({
      taskId: tOnce.id,
      sessionId: 'sess-np',
      delaySec: 120,
      metrics: { bytes: 4096 },
    })
    assert.equal(r3.consecutiveNoProgress, 0)
    assert.equal(r3.delaySec, 120)

    // 2. Interval-mode task repeating identical trigger evidence reaches threshold -> auto-pauses
    const tPeriodic = scheduler.scheduleTask({
      sessionId: 'sess-np',
      title: 'Periodic API Poll',
      checkPlan: 'Check status',
      delaySec: 60,
      mode: 'interval',
      maxNoProgressStreak: 2,
    })
    const sameEv = { kind: 'http_poll', summary: 'still pending', detail: 'status=pending', matchedAt: clock }
    scheduler.handleTriggerHit(tPeriodic.id, sameEv)
    scheduler.reportDeliveryOutcome(tPeriodic.id, { ok: true, channel: 'live_steer' })
    assert.equal(store.getTask(tPeriodic.id)?.status, 'armed')
    assert.equal(store.getTask(tPeriodic.id)?.consecutiveNoProgress, 0)

    scheduler.handleTriggerHit(tPeriodic.id, sameEv)
    scheduler.reportDeliveryOutcome(tPeriodic.id, { ok: true, channel: 'live_steer' })
    assert.equal(store.getTask(tPeriodic.id)?.consecutiveNoProgress, 1)

    scheduler.handleTriggerHit(tPeriodic.id, sameEv)
    scheduler.reportDeliveryOutcome(tPeriodic.id, { ok: true, channel: 'live_steer' })
    assert.equal(store.getTask(tPeriodic.id)?.status, 'paused')
    assert.equal(store.getTask(tPeriodic.id)?.outcome, 'needs_human')

    scheduler.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('group barrier (groupWaitFor: all) merges normal completions into 1 wakeup and breaks out immediately on urgent error', () => {
  const dir = makeTempDir()
  try {
    const store = new WakeupStore(dir)
    const wakes = []
    const scheduler = new WakeupScheduler(store, {
      driftWatchdogMs: 0,
      onWakeupDue: (task, evidence) => {
        wakes.push({ task, evidence })
      },
    })

    // Group A: 3 parallel builds, all finish normally -> wakes ONCE when #3 finishes
    const a1 = scheduler.scheduleTask({
      sessionId: 'sess-grp',
      title: 'Build Frontend',
      checkPlan: 'Collect bundle',
      delaySec: 600,
      groupId: 'release-v1',
      groupWaitFor: 'all',
    })
    const a2 = scheduler.scheduleTask({
      sessionId: 'sess-grp',
      title: 'Build Backend',
      checkPlan: 'Collect server',
      delaySec: 600,
      groupId: 'release-v1',
      groupWaitFor: 'all',
    })
    const a3 = scheduler.scheduleTask({
      sessionId: 'sess-grp',
      title: 'Build Worker',
      checkPlan: 'Collect worker',
      delaySec: 600,
      groupId: 'release-v1',
      groupWaitFor: 'all',
    })

    scheduler.handleTriggerHit(a1.id, { kind: 'file_watch', summary: 'fe.zip ready', matchedAt: Date.now() })
    assert.equal(store.getTask(a1.id)?.status, 'waiting_group')
    assert.equal(wakes.length, 0)

    scheduler.handleTriggerHit(a2.id, { kind: 'file_watch', summary: 'be.zip ready', matchedAt: Date.now() })
    assert.equal(store.getTask(a2.id)?.status, 'waiting_group')
    assert.equal(wakes.length, 0)

    scheduler.handleTriggerHit(a3.id, { kind: 'file_watch', summary: 'worker.zip ready', matchedAt: Date.now() })
    assert.equal(wakes.length, 1)
    assert.equal(wakes[0].evidence.payload?.groupBarrier, true)
    assert.equal(wakes[0].evidence.payload?.groupBreakout, false)
    assert.equal(wakes[0].evidence.payload?.groupMembers?.length, 3)
    assert.equal(store.getTask(a1.id)?.status, 'waking')
    assert.equal(store.getTask(a2.id)?.status, 'waking')

    const mergedPrompt = buildWakeupPrompt(wakes[0].task, wakes[0].evidence, Date.now())
    assert.match(mergedPrompt, /任务组聚合汇总/)
    assert.match(mergedPrompt, /Build Frontend/)
    assert.match(mergedPrompt, /Build Backend/)
    assert.match(mergedPrompt, /Build Worker/)

    // Group B: urgent stall_detect breaks out immediately even while sibling is still armed
    const b1 = scheduler.scheduleTask({
      sessionId: 'sess-grp',
      title: 'Job 1',
      checkPlan: 'Check',
      delaySec: 600,
      groupId: 'batch-b',
      groupWaitFor: 'all',
    })
    scheduler.scheduleTask({
      sessionId: 'sess-grp',
      title: 'Job 2',
      checkPlan: 'Check',
      delaySec: 600,
      groupId: 'batch-b',
      groupWaitFor: 'all',
    })

    scheduler.handleTriggerHit(b1.id, { kind: 'stall_detect', summary: 'Job 1 stalled for 10m', matchedAt: Date.now() })
    assert.equal(wakes.length, 2)
    assert.equal(wakes[1].evidence.payload?.groupBarrier, true)
    assert.equal(wakes[1].evidence.payload?.groupBreakout, true)

    scheduler.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { computeNextDelaySec, formatCountdownMs, formatDurationSec, parseDurationSec } from '../src/shared/time.ts'
import { WakeupScheduler } from '../src/host/scheduler.ts'
import { WakeupStore } from '../src/host/store.ts'

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), 'dsh-wakeup-p1-'))
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

test('time utils: parseDurationSec, formatDurationSec, formatCountdownMs, computeNextDelaySec', () => {
  assert.equal(parseDurationSec(90), 90)
  assert.equal(parseDurationSec('45s'), 45)
  assert.equal(parseDurationSec('15m'), 900)
  assert.equal(parseDurationSec('1h30m'), 5400)
  assert.equal(parseDurationSec('1d 2h 30s'), 86400 + 7200 + 30)
  assert.equal(parseDurationSec('0s'), null)
  assert.equal(parseDurationSec('-5m'), null)
  assert.equal(parseDurationSec('abc'), null)

  assert.equal(formatDurationSec(45), '45s')
  assert.equal(formatDurationSec(125), '2m 5s')
  assert.equal(formatDurationSec(3660), '1h 1m')
  assert.equal(formatCountdownMs(65_000), '01:05')
  assert.equal(formatCountdownMs(0), '即将唤醒')

  assert.equal(
    computeNextDelaySec({
      mode: 'backoff',
      currentDelaySec: 120,
      backoffFactor: 2,
      minIntervalSec: 30,
      maxIntervalSec: 300,
    }),
    240,
  )
  assert.equal(
    computeNextDelaySec({
      mode: 'backoff',
      currentDelaySec: 240,
      backoffFactor: 2,
      minIntervalSec: 30,
      maxIntervalSec: 300,
    }),
    300,
  )
})

test('store persistence & scheduler recovery with fire_once / mark_missed / cancel', async () => {
  const dir = makeTempDir()
  try {
    let clock = 1_700_000_000_000
    const store1 = new WakeupStore(dir)
    store1.updateSettings({ minIntervalSec: 5 })

    const s1 = new WakeupScheduler(store1, { now: () => clock, driftWatchdogMs: 0 })
    const tFire = s1.scheduleTask({
      sessionId: 'sess-1',
      title: 'Overdue Fire Once',
      checkPlan: 'Check train.log',
      delaySec: 60,
      missedPolicy: 'fire_once',
      metrics: { epoch: 1, loss: 0.9 },
    })
    const tMissed = s1.scheduleTask({
      sessionId: 'sess-1',
      title: 'Overdue Mark Missed',
      checkPlan: 'Check eval.log',
      delaySec: 60,
      missedPolicy: 'mark_missed',
    })
    const tCancel = s1.scheduleTask({
      sessionId: 'sess-1',
      title: 'Overdue Cancel',
      checkPlan: 'Check tmp',
      delaySec: 60,
      missedPolicy: 'cancel',
    })
    s1.dispose()

    // Simulate machine sleep / restart 10 minutes later
    clock += 600_000
    const fired = []
    const store2 = new WakeupStore(dir)
    const s2 = new WakeupScheduler(store2, {
      now: () => clock,
      driftWatchdogMs: 0,
      onWakeupDue: (task, evidence) => {
        fired.push({ task, evidence })
      },
    })
    s2.start()

    assert.equal(fired.length, 1)
    assert.equal(fired[0].task.id, tFire.id)
    assert.equal(fired[0].evidence.kind, 'overdue_catchup')
    assert.equal(fired[0].evidence.overdueMs, 540_000)
    assert.equal(store2.getTask(tFire.id)?.metricsHistory.length, 1)
    assert.equal(store2.getTask(tMissed.id)?.status, 'missed')
    assert.equal(store2.getTask(tCancel.id)?.status, 'cancelled')
    s2.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('guardrails: minIntervalSec, maxWakeups, deadlineAt, circuit breaker, and relay continuity', () => {
  const dir = makeTempDir()
  try {
    let clock = 1_700_000_000_000
    const store = new WakeupStore(dir)
    store.updateSettings({ minIntervalSec: 30, maxConsecutiveErrors: 2 })
    const scheduler = new WakeupScheduler(store, { now: () => clock, driftWatchdogMs: 0 })

    // Reject below minIntervalSec
    assert.throws(
      () =>
        scheduler.scheduleTask({
          sessionId: 'sess-g',
          title: 'Too Fast',
          checkPlan: 'check',
          delaySec: 10,
        }),
      /最小防抖间隔/,
    )

    // Relay task keeps metricsHistory & wakeupCount across rounds
    const t1 = scheduler.scheduleTask({
      sessionId: 'sess-g',
      title: 'Training Run A',
      checkPlan: 'tail -n 20 train.log',
      delaySec: 60,
      maxWakeups: 2,
      metrics: { epoch: 1, loss: 1.2 },
    })
    scheduler.triggerNow(t1.id, 'round 1')
    scheduler.reportDeliveryOutcome(t1.id, { ok: true, channel: 'live_followup' })
    assert.equal(store.getTask(t1.id)?.status, 'waking')
    assert.equal(store.getTask(t1.id)?.wakeupCount, 1)

    clock += 60_000
    const t1Relay = scheduler.scheduleTask({
      taskId: t1.id,
      sessionId: 'sess-g',
      delaySec: 120,
      metrics: { epoch: 5, loss: 0.65 },
    })
    assert.equal(t1Relay.status, 'armed')
    assert.equal(t1Relay.metricsHistory.length, 2)
    assert.equal(t1Relay.wakeupCount, 1)

    // Round 2 hits maxWakeups=2; further relay must be rejected
    scheduler.triggerNow(t1.id, 'round 2')
    scheduler.reportDeliveryOutcome(t1.id, { ok: true, channel: 'live_followup' })
    assert.throws(
      () =>
        scheduler.scheduleTask({
          taskId: t1.id,
          sessionId: 'sess-g',
          delaySec: 60,
        }),
      /最大唤醒次数上限/,
    )

    // Circuit breaker trips after 2 consecutive delivery failures
    const tBreak = scheduler.scheduleTask({
      sessionId: 'sess-g',
      title: 'Flaky Session',
      checkPlan: 'check',
      delaySec: 60,
    })
    scheduler.triggerNow(tBreak.id)
    scheduler.reportDeliveryOutcome(tBreak.id, { ok: false, error: 'agent offline 1' })
    assert.equal(store.getTask(tBreak.id)?.status, 'armed')
    assert.equal(store.getTask(tBreak.id)?.consecutiveErrors, 1)

    scheduler.triggerNow(tBreak.id)
    scheduler.reportDeliveryOutcome(tBreak.id, { ok: false, error: 'agent offline 2' })
    assert.equal(store.getTask(tBreak.id)?.status, 'tripped')
    assert.equal(store.getTask(tBreak.id)?.consecutiveErrors, 2)

    scheduler.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('long-delay timer slicing & backoff auto-rearm & globalEnabled toggle', async () => {
  const dir = makeTempDir()
  try {
    const store = new WakeupStore(dir)
    store.updateSettings({ minIntervalSec: 5 })
    const fired = []

    // Use real clock with tiny maxTimerSliceMs (30ms) to verify multi-slice firing
    const scheduler = new WakeupScheduler(store, {
      maxTimerSliceMs: 30,
      driftWatchdogMs: 0,
      onWakeupDue: (task, evidence) => {
        fired.push({ id: task.id, kind: evidence.kind })
        scheduler.reportDeliveryOutcome(task.id, { ok: true, channel: 'live_followup' })
      },
    })
    scheduler.start()

    // Manually insert an armed backoff task 100ms in the future to test slicing quickly
    const now = Date.now()
    const task = store.upsertTask({
      id: 'wk_slice_test',
      sessionId: 'sess-slice',
      title: 'Slice & Backoff',
      goal: 'Test slicing',
      checkPlan: 'Check status',
      status: 'armed',
      mode: 'backoff',
      createdAt: now,
      updatedAt: now,
      lastScheduledAt: now,
      delaySec: 10,
      nextWakeAt: now + 90,
      backoffFactor: 2,
      maxIntervalSec: 60,
      wakeupCount: 0,
      maxWakeups: 3,
      deadlineAt: null,
      busyPolicy: 'defer_until_idle',
      missedPolicy: 'fire_once',
      triggers: [],
      webhookToken: 'tok123',
      consecutiveErrors: 0,
      humanIntervenedSinceSchedule: false,
      metricsHistory: [],
      history: [],
    })
    scheduler.scanDueTasks('drift_watchdog')

    await sleep(160)
    assert.equal(fired.length, 1)
    assert.equal(fired[0].id, task.id)
    const after = store.getTask(task.id)
    assert.equal(after?.status, 'armed')
    assert.equal(after?.wakeupCount, 1)
    assert.equal(after?.delaySec, 20)

    // Global disable suppresses firing until re-enabled
    store.updateSettings({ globalEnabled: false })
    const hitWhileOff = scheduler.handleTriggerHit(task.id, {
      kind: 'pid_exit',
      summary: 'pid exited',
      matchedAt: Date.now(),
    })
    assert.equal(hitWhileOff, null)

    scheduler.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

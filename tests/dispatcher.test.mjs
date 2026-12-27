import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { WakeupDispatcher, buildWakeupPrompt, isInboxBusy } from '../src/host/dispatcher.ts'
import { WakeupScheduler } from '../src/host/scheduler.ts'
import { WakeupStore } from '../src/host/store.ts'

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), 'dsh-wakeup-p2-'))
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

test('buildWakeupPrompt renders anti-compaction brief, metrics delta, evidence, and human intervention notice', () => {
  const dir = makeTempDir()
  try {
    let clock = 1_700_000_000_000
    const store = new WakeupStore(dir)
    store.updateSettings({ minIntervalSec: 10 })
    const scheduler = new WakeupScheduler(store, { now: () => clock, driftWatchdogMs: 0 })

    const t = scheduler.scheduleTask({
      sessionId: 'sess-prompt',
      title: 'ResNet-50 Training',
      goal: 'Train to val_acc >= 0.85',
      checkPlan: 'Read train.log tail and check GPU util',
      nextActionRules: 'If OOM reduce batch_size; if converged save checkpoint',
      delaySec: 600,
      metrics: { epoch: 10, val_loss: 0.9 },
      metricsNote: 'baseline',
    })
    clock += 600_000
    scheduler.updateTask(t.id, {
      metrics: { epoch: 20, val_loss: 0.45 },
      metricsNote: 'dropping nicely',
    })
    scheduler.markHumanIntervention('sess-prompt')

    const latest = store.getTask(t.id)
    assert.ok(latest)
    const prompt = buildWakeupPrompt(
      latest,
      {
        kind: 'log_pattern',
        summary: '日志命中关键字 CUDA out of memory',
        detail: 'RuntimeError: CUDA out of memory. Tried to allocate 2.00 GiB',
        matchedAt: clock,
      },
      clock,
    )

    assert.match(prompt, /<wakeup_event task_id="wk_/)
    assert.match(prompt, /ResNet-50 Training/)
    assert.match(prompt, /CUDA out of memory/)
    assert.match(prompt, /val_loss=0\.45 \(-0\.45\)/)
    assert.match(prompt, /真人插话提示/)
    assert.match(prompt, /If OOM reduce batch_size/)
    scheduler.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('dispatcher avoids composer followup queue: defers while busy (defer_until_idle & queue) and uses steer when idle', async () => {
  const dir = makeTempDir()
  try {
    const store = new WakeupStore(dir)
    store.updateSettings({ minIntervalSec: 10 })
    const scheduler = new WakeupScheduler(store, { driftWatchdogMs: 0 })

    const steers = []
    const followups = []
    const injects = []
    const liveAgent = {
      id: 'sess-live',
      status: 'running',
      inbox: { hasPending: () => false },
      session: { id: 'sess-live', header: { id: 'sess-live', origin: 'user' } },
      steer(msg) {
        steers.push(msg)
      },
      inject(msg) {
        injects.push(msg)
      },
      followup(msg) {
        followups.push(msg)
      },
    }

    const dispatcher = new WakeupDispatcher(scheduler, {
      getAgents: () => ({ get: (id) => (id === 'sess-live' ? liveAgent : undefined) }),
      turnEndSettleMs: 30,
      deferredRecheckMs: 0,
    })
    dispatcher.setTaskLookup((id) => store.getTask(id))

    const task = scheduler.scheduleTask({
      sessionId: 'sess-live',
      title: 'GPU Run',
      checkPlan: 'check nvidia-smi',
      delaySec: 60,
      busyPolicy: 'queue',
    })

    // Fire while agent is running -> must NOT touch agent.followup (which populates composer queue UI)
    const res1 = await dispatcher.dispatch(task, {
      kind: 'timer',
      summary: 'timer due',
      matchedAt: Date.now(),
    })
    assert.equal(res1.deferred, true)
    assert.equal(followups.length, 0)
    assert.equal(steers.length, 0)
    assert.equal(dispatcher.getDeferredCount('sess-live'), 1)

    // Agent finishes turn and becomes idle -> turn/end triggers direct steer wakeup (zero composer queue bar)
    liveAgent.status = 'idle'
    dispatcher.onSessionEvent(liveAgent.session, { type: 'turn/end', seq: 42 })
    await sleep(70)

    assert.equal(followups.length, 0)
    assert.equal(steers.length, 1)
    assert.equal(steers[0].source.kind, 'dsh-wakeup')
    assert.equal(dispatcher.getDeferredCount('sess-live'), 0)
    assert.equal(store.getTask(task.id)?.wakeupCount, 1)
    assert.equal(store.getTask(task.id)?.status, 'waking')

    // Urgent steer while running -> uses agent.inject directly, still never touches followup queue
    liveAgent.status = 'running'
    const urgentTask = scheduler.scheduleTask({
      sessionId: 'sess-live',
      title: 'Urgent OOM',
      checkPlan: 'check OOM',
      delaySec: 60,
      busyPolicy: 'steer',
    })
    const urgentRes = await dispatcher.dispatch(urgentTask, {
      kind: 'log_pattern',
      summary: 'OOM',
      matchedAt: Date.now(),
    })
    assert.equal(urgentRes.ok, true)
    assert.equal(urgentRes.channel, 'live_inject')
    assert.equal(injects.length, 1)
    assert.equal(followups.length, 0)

    dispatcher.dispose()
    scheduler.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('dispatcher falls back to cold-session typertGateway session/prompt and blocks subagents', async () => {
  const dir = makeTempDir()
  try {
    const store = new WakeupStore(dir)
    store.updateSettings({ minIntervalSec: 10 })
    const scheduler = new WakeupScheduler(store, { driftWatchdogMs: 0 })

    const gatewayCalls = []
    const subagent = {
      id: 'sess-sub',
      status: 'idle',
      session: { id: 'sess-sub', header: { id: 'sess-sub', origin: 'subagent' } },
      followup() {},
    }

    const dispatcher = new WakeupDispatcher(scheduler, {
      getAgents: () => ({ get: (id) => (id === 'sess-sub' ? subagent : undefined) }),
      getGateway: () => ({
        async invoke(ns, method, args) {
          gatewayCalls.push({ ns, method, args })
          return { ok: true }
        },
      }),
      deferredRecheckMs: 0,
    })
    dispatcher.setTaskLookup((id) => store.getTask(id))

    // 1. Cold session (no live agent) -> uses typertGateway session/prompt
    const coldTask = scheduler.scheduleTask({
      sessionId: 'sess-cold',
      title: 'Overnight Job',
      checkPlan: 'Check final metrics',
      delaySec: 60,
    })
    const coldRes = await dispatcher.dispatch(coldTask, {
      kind: 'overdue_catchup',
      summary: 'restart catch-up',
      matchedAt: Date.now(),
      overdueMs: 120_000,
    })
    assert.equal(coldRes.ok, true)
    assert.equal(coldRes.channel, 'gateway_prompt')
    assert.equal(gatewayCalls.length, 1)
    assert.equal(gatewayCalls[0].ns, 'session')
    assert.equal(gatewayCalls[0].method, 'prompt')
    assert.equal(gatewayCalls[0].args.request.sessionId, 'sess-cold')
    assert.equal(gatewayCalls[0].args.request.mode, 'queue')
    assert.match(gatewayCalls[0].args.request.requestId, /^dsh-wakeup:wk_/)

    // 2. Subagent session -> refused cleanly
    const subTask = scheduler.scheduleTask({
      sessionId: 'sess-sub',
      title: 'Subagent Task',
      checkPlan: 'check',
      delaySec: 60,
    })
    const subRes = await dispatcher.dispatch(subTask, {
      kind: 'timer',
      summary: 'timer',
      matchedAt: Date.now(),
    })
    assert.equal(subRes.ok, false)
    assert.match(subRes.error ?? '', /subagent/)

    dispatcher.dispose()
    scheduler.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('isInboxBusy detects DSH 0.4.x boolean hasPending getter and nextTurn/nextStep arrays', () => {
  assert.equal(isInboxBusy({ inbox: { hasPending: true } }), true)
  assert.equal(
    isInboxBusy({
      inbox: {
        get hasPending() {
          return true
        },
      },
    }),
    true,
  )
  assert.equal(isInboxBusy({ inbox: { hasPending: false, nextTurn: [{}], nextStep: [] } }), true)
  assert.equal(isInboxBusy({ inbox: { hasPending: false, nextTurn: [], nextStep: [{}] } }), true)
  assert.equal(isInboxBusy({ inbox: { hasPending: false, nextTurn: [], nextStep: [] } }), false)
  assert.equal(isInboxBusy({ inbox: { hasPending: () => true } }), true)
  assert.equal(isInboxBusy({ inbox: { hasPending: () => false } }), false)
})

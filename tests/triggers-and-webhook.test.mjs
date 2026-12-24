import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { WakeupScheduler } from '../src/host/scheduler.ts'
import { WakeupStore } from '../src/host/store.ts'
import { TriggerEngine, expandTriggerPath } from '../src/host/triggers.ts'
import { handleWebhookRequest } from '../src/host/webhook.ts'

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), 'dsh-wakeup-p3-'))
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

test('expandTriggerPath expands %ENV%, $ENV, and ~ paths', () => {
  process.env.DSH_WAKEUP_TEST_DIR = 'C:\\CustomTemp'
  try {
    assert.equal(expandTriggerPath('%DSH_WAKEUP_TEST_DIR%\\train.log'), 'C:\\CustomTemp\\train.log')
    assert.equal(expandTriggerPath('${DSH_WAKEUP_TEST_DIR}/train.log'), 'C:\\CustomTemp/train.log')
    assert.ok(!expandTriggerPath('~/exp.log').startsWith('~'))
  } finally {
    delete process.env.DSH_WAKEUP_TEST_DIR
  }
})

test('TriggerEngine: real child PID exit wakes task early', async () => {
  const dir = makeTempDir()
  try {
    const store = new WakeupStore(dir)
    store.updateSettings({ minIntervalSec: 10 })
    const hits = []

    const scheduler = new WakeupScheduler(store, {
      driftWatchdogMs: 0,
      onWakeupDue: (task, evidence) => {
        hits.push({ taskId: task.id, evidence })
      },
    })
    const triggers = new TriggerEngine({
      getSettings: () => store.getSettings(),
      onTriggerHit: (taskId, evidence) => scheduler.handleTriggerHit(taskId, evidence),
      minPollMs: 40,
    })
    scheduler.setHooks({
      onArmedTasksChanged: (armed) => triggers.syncArmedTasks(armed),
    })

    const child = spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(0), 120)'], {
      stdio: 'ignore',
    })
    assert.ok(child.pid)

    const task = scheduler.scheduleTask({
      sessionId: 'sess-pid',
      title: 'PID Watch',
      checkPlan: 'check exit code',
      delaySec: 3600,
      triggers: [{ type: 'pid', pid: child.pid, pollIntervalSec: 0.05, label: 'train.py' }],
    })

    const ok = await waitFor(() => hits.length > 0, 3000)
    assert.equal(ok, true)
    assert.equal(hits[0].taskId, task.id)
    assert.equal(hits[0].evidence.kind, 'pid_exit')
    assert.equal(triggers.getActiveProbeCount(task.id), 0)

    triggers.dispose()
    scheduler.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('TriggerEngine: log_pattern incremental match, file_watch exists, and stall_detect', async () => {
  const dir = makeTempDir()
  try {
    const logFile = join(dir, 'train.log')
    const ckptFile = join(dir, 'best.ckpt')
    const stallFile = join(dir, 'worker.log')
    writeFileSync(logFile, 'epoch 1 loss 1.2\n', 'utf8')
    writeFileSync(stallFile, 'step 1\n', 'utf8')

    const store = new WakeupStore(dir)
    store.updateSettings({ minIntervalSec: 10 })
    const hits = []

    const scheduler = new WakeupScheduler(store, {
      driftWatchdogMs: 0,
      onWakeupDue: (task, evidence) => hits.push({ taskId: task.id, evidence }),
    })
    const triggers = new TriggerEngine({
      getSettings: () => store.getSettings(),
      onTriggerHit: (taskId, evidence) => scheduler.handleTriggerHit(taskId, evidence),
      minPollMs: 30,
    })
    scheduler.setHooks({
      onArmedTasksChanged: (armed) => triggers.syncArmedTasks(armed),
    })

    const tLog = scheduler.scheduleTask({
      sessionId: 'sess-t',
      title: 'OOM Watch',
      checkPlan: 'inspect OOM',
      delaySec: 3600,
      triggers: [{ type: 'log_pattern', path: logFile, pattern: 'CUDA out of memory', pollIntervalSec: 0.03 }],
    })

    const tFile = scheduler.scheduleTask({
      sessionId: 'sess-t',
      title: 'Checkpoint Watch',
      checkPlan: 'run eval',
      delaySec: 3600,
      triggers: [{ type: 'file_watch', path: ckptFile, condition: 'exists', pollIntervalSec: 0.03 }],
    })

    const tStall = scheduler.scheduleTask({
      sessionId: 'sess-t',
      title: 'Stall Watch',
      checkPlan: 'restart deadlocked worker',
      delaySec: 3600,
      triggers: [{ type: 'stall_detect', path: stallFile, stallForSec: 0.12, pollIntervalSec: 0.03 }],
    })

    await sleep(60)
    appendFileSync(logFile, 'epoch 2 loss 0.9\nRuntimeError: CUDA out of memory\n', 'utf8')
    writeFileSync(ckptFile, 'weights', 'utf8')

    const allHit = await waitFor(() => hits.length >= 3, 3000)
    assert.equal(allHit, true)

    const logHit = hits.find((h) => h.taskId === tLog.id)
    const fileHit = hits.find((h) => h.taskId === tFile.id)
    const stallHit = hits.find((h) => h.taskId === tStall.id)

    assert.equal(logHit?.evidence.kind, 'log_pattern')
    assert.match(logHit?.evidence.detail ?? '', /CUDA out of memory/)
    assert.equal(fileHit?.evidence.kind, 'file_watch')
    assert.equal(stallHit?.evidence.kind, 'stall_detect')

    triggers.dispose()
    scheduler.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('TriggerEngine: command probe triggers on pattern and respects allowCommandTriggers setting', async () => {
  const dir = makeTempDir()
  try {
    const store = new WakeupStore(dir)
    store.updateSettings({ minIntervalSec: 10, allowCommandTriggers: true })
    const hits = []

    const scheduler = new WakeupScheduler(store, {
      driftWatchdogMs: 0,
      onWakeupDue: (task, evidence) => hits.push({ taskId: task.id, evidence }),
    })
    const triggers = new TriggerEngine({
      getSettings: () => store.getSettings(),
      onTriggerHit: (taskId, evidence) => scheduler.handleTriggerHit(taskId, evidence),
      minPollMs: 40,
    })
    scheduler.setHooks({
      onArmedTasksChanged: (armed) => triggers.syncArmedTasks(armed),
    })

    const task = scheduler.scheduleTask({
      sessionId: 'sess-cmd',
      title: 'Command Probe',
      checkPlan: 'verify remote output',
      delaySec: 3600,
      triggers: [
        {
          type: 'command',
          command: `"${process.execPath}" -e "console.log('JOB_DONE_OK')"`,
          matchPattern: 'JOB_DONE_OK',
          pollIntervalSec: 0.05,
        },
      ],
    })

    const hitOk = await waitFor(() => hits.length === 1, 3000)
    assert.equal(hitOk, true)
    assert.equal(hits[0].taskId, task.id)
    assert.equal(hits[0].evidence.kind, 'command')
    assert.match(hits[0].evidence.detail ?? '', /JOB_DONE_OK/)

    // Now disable command triggers -> should NOT fire
    store.updateSettings({ allowCommandTriggers: false })
    scheduler.scheduleTask({
      sessionId: 'sess-cmd',
      title: 'Blocked Command Probe',
      checkPlan: 'should not trigger',
      delaySec: 3600,
      triggers: [
        {
          type: 'command',
          command: `"${process.execPath}" -e "console.log('SHOULD_NOT_FIRE')"`,
          matchPattern: 'SHOULD_NOT_FIRE',
          pollIntervalSec: 0.04,
        },
      ],
    })
    await sleep(160)
    assert.equal(hits.length, 1)

    triggers.dispose()
    scheduler.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Webhook route: validates loopback + token and wakes armed task with metrics', async () => {
  const dir = makeTempDir()
  const store = new WakeupStore(dir)
  store.updateSettings({ minIntervalSec: 10 })
  const hits = []
  const scheduler = new WakeupScheduler(store, {
    driftWatchdogMs: 0,
    onWakeupDue: (task, evidence) => hits.push({ task, evidence }),
  })

  const task = scheduler.scheduleTask({
    sessionId: 'sess-hook',
    title: 'Training Webhook',
    checkPlan: 'summarize metrics',
    delaySec: 3600,
  })

  const server = createServer((req, res) => {
    void handleWebhookRequest(req, res, { store, scheduler })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const baseUrl = `http://127.0.0.1:${address.port}`

  try {
    // 1. Bad token -> 403
    const badRes = await fetch(`${baseUrl}/api/dsh-wakeup/hook/${task.id}?token=wrong`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ summary: 'nope' }),
    })
    assert.equal(badRes.status, 403)
    assert.equal(hits.length, 0)

    // 2. Valid token -> 200 + records metrics + fires immediately
    const okRes = await fetch(`${baseUrl}/api/dsh-wakeup/hook/${task.id}?token=${task.webhookToken}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        summary: 'Epoch 50 finished',
        detail: 'val_acc=0.912',
        metrics: { epoch: 50, val_acc: 0.912 },
      }),
    })
    assert.equal(okRes.status, 200)
    const body = await okRes.json()
    assert.equal(body.ok, true)
    assert.equal(body.triggered, true)
    assert.equal(hits.length, 1)
    assert.equal(hits[0].evidence.kind, 'webhook')
    assert.equal(store.getTask(task.id)?.metricsHistory.at(-1)?.values.val_acc, 0.912)
  } finally {
    await new Promise((resolve) => server.close(resolve))
    scheduler.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

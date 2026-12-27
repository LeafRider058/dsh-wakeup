import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import builtHost from '../lib/index.js'
import { SignalInboxWatcher } from '../src/host/inbox.ts'
import { buildPushRequest } from '../src/host/notifier.ts'
import { NtfyRemoteListener } from '../src/host/ntfy-remote.ts'
import { WakeupScheduler } from '../src/host/scheduler.ts'
import { WakeupStore } from '../src/host/store.ts'
import { TriggerEngine } from '../src/host/triggers.ts'
import { DEFAULT_PUSH_CONFIG } from '../src/shared/types.ts'

function makeTempDir(prefix = 'dsh-wakeup-v060-') {
  return mkdtempSync(join(tmpdir(), prefix))
}

test('SignalInboxWatcher consumes valid token signal, records metrics, triggers wakeup, and rejects bad tokens', () => {
  const dir = makeTempDir()
  const inboxDir = join(dir, 'inbox')
  mkdirSync(inboxDir, { recursive: true })

  const store = new WakeupStore(dir)
  const fired = []
  const scheduler = new WakeupScheduler(store)
  scheduler.setHooks({
    onWakeupDue: (task, evidence) => {
      fired.push({ task, evidence })
    },
  })
  const watcher = new SignalInboxWatcher({ inboxDir, store, scheduler })

  try {
    const task = scheduler.scheduleTask({
      sessionId: 'sess-inbox',
      title: 'Inbox Signal Test',
      checkPlan: 'Check job output',
      delaySec: 300,
    })

    // 1. Bad token must be ignored and deleted
    const badFile = join(inboxDir, `${task.id}.wrongtoken.json`)
    writeFileSync(badFile, JSON.stringify({ summary: 'spoof' }), 'utf8')
    assert.equal(watcher.scanNow(), 0)
    assert.equal(existsSync(badFile), false)
    assert.equal(fired.length, 0)
    assert.equal(store.getTask(task.id)?.status, 'armed')

    // 2. Valid token triggers wakeup immediately, merges metrics, and deletes consumed file
    const goodFile = join(inboxDir, `${task.id}.${task.webhookToken}.json`)
    writeFileSync(goodFile, JSON.stringify({ summary: 'done', metrics: { count: 42 } }), 'utf8')
    assert.equal(watcher.scanNow(), 1)
    assert.equal(existsSync(goodFile), false)
    assert.equal(fired.length, 1)
    assert.equal(fired[0].evidence.kind, 'inbox_signal')
    assert.equal(fired[0].evidence.summary, 'done')
    assert.equal(store.getTask(task.id)?.metricsHistory.at(-1)?.values?.count, 42)
  } finally {
    watcher.dispose()
    scheduler.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Host registers zero anonymous HTTP routes and supports action=update on /api/dsh-wakeup/tasks', async () => {
  const dir = makeTempDir()
  const routes = []
  const upgrades = []
  const cleanups = []

  const server = createHttpServer((req, res) => {
    const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname
    const matched = routes.find((r) => (r.kind === 'exact' ? r.path === pathname : pathname.startsWith(r.path)))
    if (!matched) {
      res.writeHead(404)
      res.end()
      return
    }
    void matched.handler(req, res, undefined)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port

  try {
    const ctx = {
      webServer: {
        origin: `http://127.0.0.1:${port}`,
        register(route) {
          routes.push(route)
          return () => {}
        },
        registerUpgrade(route) {
          upgrades.push(route)
          return () => {}
        },
      },
      inject(_services, cb) {
        cb(ctx)
        return () => {}
      },
      on() {
        return () => {}
      },
      effect(fn) {
        const d = fn()
        if (typeof d === 'function') cleanups.push(d)
        return () => {}
      },
    }

    builtHost.apply(ctx, { storageDir: dir })

    assert.ok(routes.length > 0)
    for (const r of routes) {
      assert.notEqual(r.auth, 'anonymous', `route ${r.path} must not use auth: 'anonymous'`)
      assert.equal(r.auth, 'required', `route ${r.path} should require host auth`)
    }
    for (const u of upgrades) {
      assert.notEqual(u.auth, 'anonymous', `upgrade ${u.path} must not use auth: 'anonymous'`)
      assert.equal(u.auth, 'required', `upgrade ${u.path} should require host auth`)
    }

    const createRes = await fetch(`http://127.0.0.1:${port}/api/dsh-wakeup/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        action: 'create',
        sessionId: 'sess-update',
        title: 'Original Title',
        checkPlan: 'Original plan',
        delaySec: 300,
      }),
    })
    assert.equal(createRes.status, 200)
    const created = await createRes.json()
    assert.equal(created.ok, true)

    const updateRes = await fetch(`http://127.0.0.1:${port}/api/dsh-wakeup/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        action: 'update',
        taskId: created.task.id,
        title: 'Updated Title',
        checkPlan: 'Updated plan',
        autonomyLevel: 'observe_only',
        maxWakeups: 5,
      }),
    })
    assert.equal(updateRes.status, 200)
    const updated = await updateRes.json()
    assert.equal(updated.ok, true)
    assert.equal(updated.task.title, 'Updated Title')
    assert.equal(updated.task.checkPlan, 'Updated plan')
    assert.equal(updated.task.autonomyLevel, 'observe_only')
    assert.equal(updated.task.maxWakeups, 5)
  } finally {
    for (const c of cleanups) await c()
    await new Promise((resolve) => server.close(resolve))
    rmSync(dir, { recursive: true, force: true })
  }
})

test('TriggerEngine port_watch detects TCP port open and closed transitions', async () => {
  const dir = makeTempDir()
  const store = new WakeupStore(dir)
  const hits = []
  const engine = new TriggerEngine({
    getSettings: () => store.getSettings(),
    minPollMsOverride: 50,
    onTriggerHit: (taskId, evidence) => {
      hits.push({ taskId, evidence })
    },
  })

  const tcp = createNetServer()
  await new Promise((resolve) => tcp.listen(0, '127.0.0.1', resolve))
  const port = tcp.address().port

  try {
    engine.syncArmedTasks([
      {
        id: 't-open',
        sessionId: 's1',
        title: 'Wait open',
        goal: 'Wait open',
        checkPlan: 'check',
        status: 'armed',
        mode: 'once',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        lastScheduledAt: Date.now(),
        delaySec: 60,
        nextWakeAt: Date.now() + 60_000,
        backoffFactor: 2,
        maxIntervalSec: 3600,
        wakeupCount: 0,
        maxWakeups: 10,
        deadlineAt: null,
        busyPolicy: 'defer_until_idle',
        missedPolicy: 'fire_once',
        autonomyLevel: 'auto_recover',
        consecutiveNoProgress: 0,
        maxNoProgressStreak: 3,
        triggers: [{ type: 'port_watch', host: '127.0.0.1', port, condition: 'open', pollIntervalSec: 1 }],
        webhookToken: 'tok1',
        consecutiveErrors: 0,
        humanIntervenedSinceSchedule: false,
        metricsHistory: [],
        history: [],
      },
    ])

    await new Promise((resolve) => setTimeout(resolve, 260))
    assert.ok(hits.some((h) => h.taskId === 't-open' && h.evidence.kind === 'port_watch'))

    await new Promise((resolve) => tcp.close(resolve))
    hits.length = 0

    engine.syncArmedTasks([
      {
        id: 't-closed',
        sessionId: 's1',
        title: 'Wait closed',
        goal: 'Wait closed',
        checkPlan: 'check',
        status: 'armed',
        mode: 'once',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        lastScheduledAt: Date.now(),
        delaySec: 60,
        nextWakeAt: Date.now() + 60_000,
        backoffFactor: 2,
        maxIntervalSec: 3600,
        wakeupCount: 0,
        maxWakeups: 10,
        deadlineAt: null,
        busyPolicy: 'defer_until_idle',
        missedPolicy: 'fire_once',
        autonomyLevel: 'auto_recover',
        consecutiveNoProgress: 0,
        maxNoProgressStreak: 3,
        triggers: [{ type: 'port_watch', host: '127.0.0.1', port, condition: 'closed', pollIntervalSec: 1 }],
        webhookToken: 'tok2',
        consecutiveErrors: 0,
        humanIntervenedSinceSchedule: false,
        metricsHistory: [],
        history: [],
      },
    ])

    await new Promise((resolve) => setTimeout(resolve, 300))
    assert.ok(hits.some((h) => h.taskId === 't-closed' && h.evidence.kind === 'port_watch'))
  } finally {
    engine.dispose()
    try {
      tcp.close()
    } catch {
      // already closed
    }
    rmSync(dir, { recursive: true, force: true })
  }
})

test('DAG dependsOn enforces cycle checks, activates downstream on all_succeeded/any_failed, and cancels unmet branches', () => {
  const dir = makeTempDir()
  const store = new WakeupStore(dir)
  const fired = []
  const scheduler = new WakeupScheduler(store)
  scheduler.setHooks({
    onWakeupDue: (task, evidence) => {
      fired.push({ task, evidence })
    },
  })

  try {
    // Cycle detection (self-dependency)
    assert.throws(
      () =>
        scheduler.scheduleTask({
          taskId: 'wk_self',
          sessionId: 's-dag',
          title: 'Self',
          checkPlan: 'check',
          delaySec: 60,
          dependsOn: ['wk_self'],
        }),
      /未找到|不能依赖自身/,
    )

    const taskA = scheduler.scheduleTask({
      sessionId: 's-dag',
      title: 'Build A',
      checkPlan: 'Check build A',
      delaySec: 120,
    })

    const taskB = scheduler.scheduleTask({
      sessionId: 's-dag',
      title: 'Deploy B',
      checkPlan: 'Deploy after A succeeds',
      delaySec: 120,
      dependsOn: [taskA.id],
      dependencyPolicy: 'all_succeeded',
    })

    const taskC = scheduler.scheduleTask({
      sessionId: 's-dag',
      title: 'Rollback C',
      checkPlan: 'Alert if A fails',
      delaySec: 120,
      dependsOn: [taskA.id],
      dependencyPolicy: 'any_failed',
    })

    assert.equal(taskB.status, 'waiting_deps')
    assert.equal(taskC.status, 'waiting_deps')

    // Self-dependency via existing taskId
    assert.throws(
      () =>
        scheduler.scheduleTask({
          taskId: taskA.id,
          sessionId: 's-dag',
          title: 'Build A',
          checkPlan: 'Check build A',
          delaySec: 120,
          dependsOn: [taskA.id],
        }),
      /不能依赖自身/,
    )

    // Bidirectional cycle detection (A depends on B while B depends on A)
    assert.throws(
      () =>
        scheduler.scheduleTask({
          taskId: taskA.id,
          sessionId: 's-dag',
          title: 'Build A',
          checkPlan: 'Check build A',
          delaySec: 120,
          dependsOn: [taskB.id],
        }),
      /循环依赖/,
    )

    scheduler.completeTask(taskA.id, 'succeeded', 'Build green')
    assert.equal(store.getTask(taskC.id)?.status, 'cancelled')
    const bHit = fired.find((f) => f.task.id === taskB.id)
    assert.ok(bHit, 'taskB should have fired when taskA succeeded')
    assert.equal(bHit.evidence.kind, 'dependency_ready')
    assert.match(bHit.evidence.detail || '', /Build green/)

    // any_failed path
    const taskD = scheduler.scheduleTask({
      sessionId: 's-dag',
      title: 'Train D',
      checkPlan: 'Check training D',
      delaySec: 120,
    })
    const taskE = scheduler.scheduleTask({
      sessionId: 's-dag',
      title: 'Recover E',
      checkPlan: 'Handle OOM',
      delaySec: 120,
      dependsOn: [taskD.id],
      dependencyPolicy: 'any_failed',
    })
    assert.equal(taskE.status, 'waiting_deps')

    scheduler.completeTask(taskD.id, 'failed', 'oom')
    const eHit = fired.find((f) => f.task.id === taskE.id)
    assert.ok(eHit, 'taskE should have fired when taskD failed')
    assert.equal(eHit.evidence.kind, 'dependency_ready')
    assert.match(eHit.evidence.detail || '', /oom/)
  } finally {
    scheduler.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('ntfy Actions header signs 3 remote buttons and NtfyRemoteListener verifies & deduplicates events', async () => {
  const pushCfg = {
    ...DEFAULT_PUSH_CONFIG,
    enabled: true,
    provider: 'ntfy',
    webhookUrl: 'https://ntfy.sh/dsh-wakeup-demo-topic',
    ntfyRemoteControl: true,
    ntfyReplyTopic: 'dsh-wakeup-reply-demo-topic',
    ntfyReplySecret: 'super-secret-signing-key',
  }

  const req = buildPushRequest(pushCfg, {
    event: 'needs_human',
    title: 'Need approval',
    body: 'Choose next step',
    taskId: 'wk_remote_1',
  })
  const actionsRaw = req.init.headers.Actions
  assert.ok(actionsRaw, 'Actions header should be present for needs_human')
  const buttons = JSON.parse(actionsRaw)
  assert.equal(buttons.length, 3)
  assert.deepEqual(
    buttons.map((b) => JSON.parse(b.body).action),
    ['wake_now', 'snooze', 'pause'],
  )

  const received = []
  const listener = new NtfyRemoteListener({
    getPushConfig: () => pushCfg,
    onRemoteCommand: async (cmd) => {
      received.push(cmd)
      return { ok: true, summary: `executed ${cmd.action}` }
    },
  })

  const validEvent = JSON.stringify({
    id: 'msg-1',
    event: 'message',
    message: buttons[0].body,
  })
  const res1 = await listener.handleNtfyEventLine(validEvent)
  assert.equal(res1.handled, true)
  assert.equal(received.length, 1)
  assert.equal(received[0].action, 'wake_now')

  // Duplicate event id is ignored
  const resDup = await listener.handleNtfyEventLine(validEvent)
  assert.equal(resDup.handled, false)
  assert.equal(received.length, 1)

  // Tampered signature is rejected
  const tamperedPayload = JSON.parse(buttons[1].body)
  tamperedPayload.sig = '000000000000000000000000'
  const resBad = await listener.handleNtfyEventLine(
    JSON.stringify({ id: 'msg-2', event: 'message', message: JSON.stringify(tamperedPayload) }),
  )
  assert.equal(resBad.handled, false)
  assert.equal(received.length, 1)
  listener.dispose()
})

test('marketplace assets exist and package.json metadata matches current release', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(pkg.version, '0.6.1')
  assert.equal(pkg.icon, 'assets/icon.png')
  assert.equal(existsSync(new URL('../assets/icon.png', import.meta.url)), true)

  const screenshots = JSON.parse(readFileSync(new URL('../screenshots.json', import.meta.url), 'utf8'))
  assert.equal(screenshots.length, 3)
  for (const rel of screenshots) {
    assert.equal(existsSync(new URL(`../${rel}`, import.meta.url)), true, `missing screenshot: ${rel}`)
  }
})

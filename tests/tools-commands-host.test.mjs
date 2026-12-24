import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { apply, buildActiveTasksSystemHint } from '../src/host/index.ts'
import { loadWakeupSkill } from '../src/host/skill-loader.ts'
import { WakeupStore } from '../src/host/store.ts'
import { WakeupScheduler } from '../src/host/scheduler.ts'
import { registerWakeupTools } from '../src/host/tools.ts'
import { registerWakeupCommand } from '../src/host/commands.ts'

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), 'dsh-wakeup-p4-'))
}

test('loadWakeupSkill parses bundled SKILL.md cleanly', () => {
  const skill = loadWakeupSkill()
  assert.equal(skill.name, 'dsh-wakeup')
  assert.equal(skill.source, 'custom')
  assert.ok(skill.description.length > 10)
  assert.match(skill.content, /wakeup_schedule/)
  assert.match(skill.content, /wakeup_complete/)
})

test('5 wakeup_* tools and /wakeup slash command full lifecycle', async () => {
  const dir = makeTempDir()
  try {
    const store = new WakeupStore(dir)
    store.updateSettings({ minIntervalSec: 10 })
    const fired = []
    const scheduler = new WakeupScheduler(store, {
      driftWatchdogMs: 0,
      onWakeupDue: (task, evidence) => {
        fired.push({ task, evidence })
        scheduler.reportDeliveryOutcome(task.id, { ok: true, channel: 'live_followup' })
      },
    })

    const tools = new Map()
    const disposeTools = registerWakeupTools(
      {
        register(def) {
          tools.set(def.name, def)
          return () => tools.delete(def.name)
        },
      },
      { store, scheduler, getWebhookBaseUrl: () => 'http://127.0.0.1:4321' },
    )

    let registeredCommand = null
    const disposeCmd = registerWakeupCommand(
      {
        register(def) {
          registeredCommand = def
          return () => {
            registeredCommand = null
          }
        },
      },
      { store, scheduler },
    )

    assert.equal(tools.size, 5)
    assert.ok(registeredCommand)

    // 1. Schedule task via wakeup_schedule
    const schedRes = await tools.get('wakeup_schedule').execute(
      {
        title: 'LLaMA LoRA Fine-tune',
        goal: 'Reach eval_loss < 0.30',
        checkPlan: 'tail -n 30 lora.log',
        delay: '15m',
        metrics: { step: 100, loss: 0.85 },
      },
      { sessionId: 'sess-alpha' },
    )
    assert.equal(schedRes.ok, true)
    const taskId = schedRes.task.id
    assert.match(schedRes.task.webhookUrl, /^http:\/\/127\.0\.0\.1:4321\/api\/dsh-wakeup\/hook\?taskId=wk_/)

    // 2. System prompt hint is non-empty for sess-alpha, empty for sess-other
    const hintAlpha = buildActiveTasksSystemHint(store, 'sess-alpha')
    const hintOther = buildActiveTasksSystemHint(store, 'sess-other')
    assert.match(hintAlpha, /LLaMA LoRA Fine-tune/)
    assert.equal(hintOther, '')

    // 3. List via wakeup_list
    const listRes = await tools.get('wakeup_list').execute({}, { sessionId: 'sess-alpha' })
    assert.equal(listRes.tasks.length, 1)

    // 4. Trigger manually via /wakeup now
    const nowOut = await registeredCommand.handler({ rawInput: `now ${taskId}`, sessionId: 'sess-alpha' })
    assert.equal(nowOut.kind, 'success')
    assert.equal(fired.length, 1)

    // 5. Update via wakeup_update (pause -> resume)
    const pauseRes = await tools.get('wakeup_update').execute({ taskId, action: 'pause', reason: 'GPU maintenance' }, {})
    assert.equal(pauseRes.ok, true)
    assert.equal(pauseRes.task.status, 'paused')

    const resumeRes = await tools.get('wakeup_update').execute({ taskId, action: 'resume', delaySec: 300 }, {})
    assert.equal(resumeRes.ok, true)
    assert.equal(resumeRes.task.status, 'armed')

    // 6. Complete via wakeup_complete
    const doneRes = await tools.get('wakeup_complete').execute(
      {
        taskId,
        outcome: 'succeeded',
        summary: 'Reached eval_loss 0.27',
        finalMetrics: { step: 1000, loss: 0.27 },
      },
      {},
    )
    assert.equal(doneRes.ok, true)
    assert.equal(doneRes.task.status, 'completed')
    assert.equal(buildActiveTasksSystemHint(store, 'sess-alpha'), '')

    // 7. Slash command pause all / resume all
    const pAll = await registeredCommand.handler({ rawInput: 'pause all', sessionId: 'sess-alpha' })
    assert.equal(pAll.kind, 'success')
    assert.equal(store.getSettings().globalEnabled, false)
    const rAll = await registeredCommand.handler({ rawInput: 'resume all', sessionId: 'sess-alpha' })
    assert.equal(rAll.kind, 'success')
    assert.equal(store.getSettings().globalEnabled, true)

    disposeCmd()
    disposeTools()
    scheduler.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Host apply() wires REST routes, tools, skills, commands, and systemPrompt end-to-end', async () => {
  const dir = makeTempDir()
  const routes = []
  const cleanups = []
  const registeredTools = new Map()
  const registeredSkills = []
  const registeredCommands = []
  const registeredPrompts = []

  const server = createServer((req, res) => {
    const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname
    const matched = routes.find((r) => (r.kind === 'exact' ? r.path === pathname : pathname.startsWith(r.path)))
    if (!matched) {
      res.writeHead(404)
      res.end('not found')
      return
    }
    void matched.handler(req, res, undefined)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const baseUrl = `http://127.0.0.1:${address.port}`

  try {
    const fakeCtx = {
      webServer: {
        origin: baseUrl,
        register(route) {
          routes.push(route)
          return () => {
            const idx = routes.indexOf(route)
            if (idx >= 0) routes.splice(idx, 1)
          }
        },
        registerUpgrade() {
          return () => {}
        },
      },
      tools: {
        register(def) {
          registeredTools.set(def.name, def)
          return () => registeredTools.delete(def.name)
        },
      },
      skills: {
        register(skill) {
          registeredSkills.push(skill)
          return () => {}
        },
      },
      commands: {
        register(cmd) {
          registeredCommands.push(cmd)
          return () => {}
        },
      },
      systemPrompt: {
        getSectionOrder: () => 500,
        section(def) {
          registeredPrompts.push(def)
          return () => {}
        },
      },
      inject(services, cb) {
        cb(fakeCtx)
        return () => {}
      },
      on() {
        return () => {}
      },
      effect(fn) {
        const dispose = fn()
        if (typeof dispose === 'function') cleanups.push(dispose)
        return () => {}
      },
    }

    apply(fakeCtx, { storageDir: dir })

    assert.equal(registeredTools.size, 5)
    assert.equal(registeredSkills.length, 1)
    assert.equal(registeredCommands.length, 1)
    assert.equal(registeredPrompts.length, 1)

    // Schedule via tool then inspect via HTTP API
    const sched = await registeredTools.get('wakeup_schedule').execute(
      {
        title: 'API Integration Run',
        checkPlan: 'Check metrics',
        delaySec: 120,
      },
      { sessionId: 'sess-http' },
    )
    assert.equal(sched.ok, true)

    const statusRes = await fetch(`${baseUrl}/api/dsh-wakeup/status`)
    assert.equal(statusRes.status, 200)
    const statusJson = await statusRes.json()
    assert.equal(statusJson.stats.armed, 1)

    const tasksRes = await fetch(`${baseUrl}/api/dsh-wakeup/tasks?sessionId=sess-http`)
    const tasksJson = await tasksRes.json()
    assert.equal(tasksJson.tasks.length, 1)
    assert.equal(tasksJson.tasks[0].id, sched.task.id)

    // Update settings via PUT
    const putRes = await fetch(`${baseUrl}/api/dsh-wakeup/settings`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ defaultMaxWakeups: 35, allowCommandTriggers: true }),
    })
    const putJson = await putRes.json()
    assert.equal(putJson.settings.defaultMaxWakeups, 35)

    // Cancel via POST /tasks
    const cancelRes = await fetch(`${baseUrl}/api/dsh-wakeup/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'cancel', taskId: sched.task.id }),
    })
    const cancelJson = await cancelRes.json()
    assert.equal(cancelJson.task.status, 'cancelled')
  } finally {
    for (const c of cleanups) await c()
    await new Promise((resolve) => server.close(resolve))
    rmSync(dir, { recursive: true, force: true })
  }
})

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { nextCronRunMs, parseCron, validateCron } from '../src/shared/cron.ts'
import { buildPushRequest, sendPushNotification } from '../src/host/notifier.ts'
import { WakeupScheduler } from '../src/host/scheduler.ts'
import { WakeupStore } from '../src/host/store.ts'
import { TriggerEngine, extractJsonPath } from '../src/host/triggers.ts'

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), 'dsh-wakeup-v11-'))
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

test('cron parser & scheduler cron mode auto-advances to next cron slot', () => {
  assert.equal(validateCron('*/15 * * * *').ok, true)
  assert.equal(validateCron('@weekdays').ok, true)
  assert.equal(validateCron('99 * * * *').ok, false)
  assert.equal(validateCron('* * *').ok, false)

  const parsed = parseCron('30 9 * * 1-5')
  assert.equal(parsed.minutes.has(30), true)
  assert.equal(parsed.hours.has(9), true)
  assert.equal(parsed.daysOfWeek.has(0), false)
  assert.equal(parsed.daysOfWeek.has(1), true)

  // Local time 2026-06-15 09:10:00 (Monday) -> next 09:30:00 same day
  const base = new Date(2026, 5, 15, 9, 10, 0, 0).getTime()
  const next = nextCronRunMs('30 9 * * 1-5', base)
  const d = new Date(next)
  assert.equal(d.getFullYear(), 2026)
  assert.equal(d.getMonth(), 5)
  assert.equal(d.getDate(), 15)
  assert.equal(d.getHours(), 9)
  assert.equal(d.getMinutes(), 30)

  // Scheduler cron mode re-arms cleanly after delivery
  const dir = makeTempDir()
  try {
    let clock = base
    const store = new WakeupStore(dir)
    const scheduler = new WakeupScheduler(store, { now: () => clock, driftWatchdogMs: 0 })
    const task = scheduler.scheduleTask({
      sessionId: 'sess-cron',
      title: 'Daily Standup Check',
      checkPlan: 'Check open PRs and CI status',
      cronExpr: '*/30 * * * *',
      maxWakeups: 5,
    })
    assert.equal(task.mode, 'cron')
    assert.equal(task.cronExpr, '*/30 * * * *')
    assert.equal(new Date(task.nextWakeAt).getMinutes(), 30)

    clock = task.nextWakeAt
    scheduler.triggerNow(task.id)
    scheduler.reportDeliveryOutcome(task.id, { ok: true, channel: 'live_steer' })
    const after = store.getTask(task.id)
    assert.equal(after?.status, 'armed')
    assert.equal(after?.wakeupCount, 1)
    assert.equal(new Date(after.nextWakeAt).getHours(), 10)
    assert.equal(new Date(after.nextWakeAt).getMinutes(), 0)
    scheduler.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('TriggerEngine: http_poll supports jsonPath + matchPattern and triggerOnChange', async () => {
  assert.equal(extractJsonPath({ data: { jobs: [{ status: 'success' }] } }, 'data.jobs.0.status'), 'success')

  let phase = 'running'
  let version = 'v1'
  const server = createServer((req, res) => {
    if (req.url === '/ci') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ build: { status: phase } }))
      return
    }
    if (req.url === '/feed') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ version }))
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const baseUrl = `http://127.0.0.1:${address.port}`

  const dir = makeTempDir()
  try {
    const store = new WakeupStore(dir)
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
    scheduler.setHooks({ onArmedTasksChanged: (armed) => triggers.syncArmedTasks(armed) })

    const tCi = scheduler.scheduleTask({
      sessionId: 'sess-http',
      title: 'Wait CI Build',
      checkPlan: 'Deploy artifact',
      delaySec: 3600,
      triggers: [
        {
          type: 'http_poll',
          url: `${baseUrl}/ci`,
          jsonPath: 'build.status',
          matchPattern: '^passed$',
          pollIntervalSec: 0.05,
        },
      ],
    })

    const tFeed = scheduler.scheduleTask({
      sessionId: 'sess-http',
      title: 'Watch API Change',
      checkPlan: 'Summarize diff',
      delaySec: 3600,
      triggers: [
        {
          type: 'http_poll',
          url: `${baseUrl}/feed`,
          jsonPath: 'version',
          triggerOnChange: true,
          pollIntervalSec: 0.05,
        },
      ],
    })

    // Wait for baseline polling before flipping values
    await sleep(110)
    assert.equal(hits.length, 0)

    phase = 'passed'
    version = 'v2'

    const bothHit = await waitFor(() => hits.length >= 2, 3000)
    assert.equal(bothHit, true)
    assert.equal(hits.find((h) => h.taskId === tCi.id)?.evidence.kind, 'http_poll')
    assert.equal(hits.find((h) => h.taskId === tFeed.id)?.evidence.kind, 'http_poll')
    assert.match(hits.find((h) => h.taskId === tFeed.id)?.evidence.summary ?? '', /发生变化/)

    triggers.dispose()
    scheduler.dispose()
  } finally {
    await new Promise((resolve) => server.close(resolve))
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Push notifier builds valid payloads for all 7 providers and dispatches via fetch', async () => {
  const msg = { event: 'test', title: 'Test Title', body: 'Test Body', taskId: 'wk_1' }
  const providers = [
    { provider: 'feishu', webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/x', secretOrToken: 'sec1', chatId: '' },
    { provider: 'dingtalk', webhookUrl: 'https://oapi.dingtalk.com/robot/send?access_token=abc', secretOrToken: 'SEC123', chatId: '' },
    { provider: 'wecom', webhookUrl: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=k', secretOrToken: '', chatId: '' },
    { provider: 'telegram', webhookUrl: '', secretOrToken: '12345:TOKEN', chatId: '-1001' },
    { provider: 'bark', webhookUrl: 'https://api.day.app/mykey', secretOrToken: '', chatId: '' },
    { provider: 'pushplus', webhookUrl: '', secretOrToken: 'pptoken', chatId: '' },
    { provider: 'webhook', webhookUrl: 'https://example.com/hook', secretOrToken: 'bearer1', chatId: '' },
  ]

  for (const p of providers) {
    const cfg = {
      enabled: true,
      notifyOnCompleted: true,
      notifyOnNeedsHuman: true,
      notifyOnTripped: true,
      notifyOnWakeup: false,
      ...p,
    }
    const req = buildPushRequest(cfg, msg, 1_700_000_000_000)
    assert.ok(req.url.startsWith('https://'))
    const parsedBody = JSON.parse(String(req.init.body))
    assert.ok(parsedBody && typeof parsedBody === 'object')
  }

  // Test sendPushNotification with mock fetch
  const sent = []
  const res = await sendPushNotification(
    {
      enabled: true,
      provider: 'feishu',
      webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/test',
      secretOrToken: 'my-secret',
      chatId: '',
      notifyOnCompleted: true,
      notifyOnNeedsHuman: true,
      notifyOnTripped: true,
      notifyOnWakeup: false,
    },
    msg,
    {
      fetchImpl: async (url, init) => {
        sent.push({ url, body: JSON.parse(String(init?.body)) })
        return new Response(JSON.stringify({ code: 0 }), { status: 200 })
      },
    },
  )
  assert.equal(res.ok, true)
  assert.equal(sent.length, 1)
  assert.equal(sent[0].body.msg_type, 'text')
  assert.ok(typeof sent[0].body.sign === 'string' && sent[0].body.sign.length > 10)
})

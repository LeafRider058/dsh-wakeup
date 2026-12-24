import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import { WebSocket } from 'ws'

import builtHost from '../lib/index.js'

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), 'dsh-wakeup-p6-'))
}

test('built lib/client.js loads cleanly via DSH __ModuleLoader__ and mounts all UI slots', () => {
  const code = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  let loadedModule = null
  const subscribeRefs = []
  const snapshotRefs = []

  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(spec) {
          assert.equal(spec.id, 'dsh-wakeup')
          const fakeRequire = (id) => {
            if (id === 'react') {
              return {
                useEffect: () => {},
                useRef: (v) => ({ current: v }),
                useState: (v) => [typeof v === 'function' ? v() : v, () => {}],
                useSyncExternalStore: (sub, getSnap) => {
                  subscribeRefs.push(sub)
                  snapshotRefs.push(getSnap)
                  return getSnap()
                },
              }
            }
            if (id === 'react/jsx-runtime') {
              return { jsx: () => null, jsxs: () => null, Fragment: Symbol('Fragment') }
            }
            throw new Error(`unexpected require: ${id}`)
          }
          loadedModule = spec.factory(fakeRequire)
        },
      },
    },
    globalThis: {},
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  }
  sandbox.globalThis = sandbox

  vm.runInNewContext(code, sandbox)
  assert.ok(loadedModule)
  assert.equal(loadedModule.name, 'dsh-wakeup')
  assert.deepEqual(Array.from(loadedModule.inject), ['slots', 'sidebarRight', 'sidebarRightTabs'])
  assert.equal(typeof loadedModule.apply, 'function')

  const registeredSlots = []
  const registeredComponents = new Map()
  const registeredTabIds = new Set()
  let cleanupFn = null
  const clientCtx = {
    sidebarRightTabs: {
      register(def) {
        if (registeredTabIds.has(def.id)) {
          throw new Error(`sidebarRight: tab type id "${def.id}" is already registered`)
        }
        registeredTabIds.add(def.id)
        return () => {
          registeredTabIds.delete(def.id)
        }
      },
    },
    slots: {
      inject(name, factory) {
        return factory()
      },
      register(opts, component) {
        registeredSlots.push(opts)
        registeredComponents.set(opts.name, component)
        return () => {}
      },
    },
    sidebarRight: {
      openTab() {},
    },
    effect(fn) {
      cleanupFn = fn()
      return () => {}
    },
  }

  loadedModule.apply(clientCtx)

  // Render panel and settings twice to verify useSyncExternalStore receives referentially stable subscribe/getSnapshot
  const PanelComp = registeredComponents.get('sidebar.right.pane.tab')
  const SettingsComp = registeredComponents.get('settings.section')
  assert.equal(typeof PanelComp, 'function')
  assert.equal(typeof SettingsComp, 'function')
  PanelComp({ sessionId: 'sess-1' })
  PanelComp({ sessionId: 'sess-1' })
  SettingsComp({})
  SettingsComp({})
  assert.equal(subscribeRefs.length, 4)
  assert.equal(subscribeRefs[0], subscribeRefs[1])
  assert.equal(subscribeRefs[1], subscribeRefs[2])
  assert.equal(subscribeRefs[2], subscribeRefs[3])
  assert.equal(snapshotRefs[0], snapshotRefs[1])
  assert.equal(snapshotRefs[1], snapshotRefs[2])

  assert.equal(registeredTabIds.has('dsh-wakeup'), true)
  assert.deepEqual(
    registeredSlots.map((s) => s.name).sort(),
    [
      'conversation.session.header.utilities',
      'settings.section',
      'settings.section.icon',
      'sidebar.right.pane.tab',
      'sidebar.right.pane.tab.title',
    ],
  )
  const headerSlot = registeredSlots.find((s) => s.name === 'conversation.session.header.utilities')
  assert.equal(headerSlot?.id, 'dsh-wakeup-header-badge')
  assert.equal(typeof cleanupFn, 'function')

  // Simulate hot-sync re-entry without prior cleanup: must cleanly dispose old registration and NOT throw
  loadedModule.apply(clientCtx)
  assert.equal(registeredTabIds.has('dsh-wakeup'), true)

  // Simulate stale pre-existing tab registration from an older bundle: must not crash sync
  cleanupFn()
  registeredTabIds.add('dsh-wakeup')
  loadedModule.apply(clientCtx)
  assert.equal(registeredTabIds.has('dsh-wakeup'), true)
  cleanupFn()
})

test('built lib/index.js serves live WebSocket snapshot, task updates, and completion notification', async () => {
  const dir = makeTempDir()
  const routes = []
  const upgrades = []
  const cleanups = []
  const tools = new Map()

  const server = createServer((req, res) => {
    const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname
    const matched = routes.find((r) => (r.kind === 'exact' ? r.path === pathname : pathname.startsWith(r.path)))
    if (!matched) {
      res.writeHead(404)
      res.end()
      return
    }
    void matched.handler(req, res, undefined)
  })
  server.on('upgrade', (req, socket, head) => {
    const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname
    const matched = upgrades.find((u) => u.path === pathname)
    if (!matched) {
      socket.destroy()
      return
    }
    void matched.handler(req, socket, head, undefined)
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const port = address.port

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
      tools: {
        register(def) {
          tools.set(def.name, def)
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

    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/dsh-wakeup/ws`)
    const received = []
    ws.on('message', (data) => {
      received.push(JSON.parse(data.toString('utf8')))
    })
    await new Promise((resolve, reject) => {
      ws.once('open', resolve)
      ws.once('error', reject)
    })

    // Wait for initial snapshot
    await new Promise((resolve) => setTimeout(resolve, 60))
    assert.equal(received[0]?.type, 'snapshot')

    // Schedule & complete a task and verify WS broadcasts task_updated + notification
    const created = await tools.get('wakeup_schedule').execute(
      {
        title: 'WS Broadcast Test',
        checkPlan: 'Check result',
        delaySec: 120,
      },
      { sessionId: 'sess-ws' },
    )
    assert.equal(created.ok, true)

    await tools.get('wakeup_complete').execute(
      {
        taskId: created.task.id,
        outcome: 'succeeded',
        summary: 'All epochs converged',
      },
      { sessionId: 'sess-ws' },
    )

    await new Promise((resolve) => setTimeout(resolve, 80))
    assert.ok(received.some((m) => m.type === 'task_updated' && m.task.id === created.task.id))
    assert.ok(received.some((m) => m.type === 'notification' && m.taskId === created.task.id && m.outcome === 'succeeded'))

    ws.close()
  } finally {
    for (const c of cleanups) await c()
    await new Promise((resolve) => server.close(resolve))
    rmSync(dir, { recursive: true, force: true })
  }
})

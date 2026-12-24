import assert from 'node:assert/strict'
import test from 'node:test'

import { encodeQrMatrix, qrMatrixToSvgPath } from '../src/shared/qrcode.ts'
import { DEFAULT_PUSH_CONFIG, DEFAULT_SETTINGS } from '../src/shared/types.ts'
import { buildPushRequest, sendPushNotification } from '../src/host/notifier.ts'
import { QrPairingManager } from '../src/host/qr-pairing.ts'
import { normalizeSettings } from '../src/host/store.ts'

function verifyFinderAt(modules, r0, c0) {
  for (let dr = 0; dr < 7; dr += 1) {
    for (let dc = 0; dc < 7; dc += 1) {
      const expected =
        dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4)
      assert.equal(modules[r0 + dr][c0 + dc], expected, `finder mismatch at (${r0 + dr},${c0 + dc})`)
    }
  }
}

test('local QR encoder produces valid ISO 18004 matrices across short, medium, and long URLs', () => {
  const samples = [
    'HELLO',
    'https://ntfy.sh/dsh-wakeup-0123456789abcdef',
    'https://ntfy.example.com/dsh-wakeup-very-long-random-topic-identifier-0123456789abcdef',
  ]
  for (const text of samples) {
    const m = encodeQrMatrix(text)
    assert.equal(m.size, m.version * 4 + 17)
    assert.equal(m.modules.length, m.size)
    verifyFinderAt(m.modules, 0, 0)
    verifyFinderAt(m.modules, 0, m.size - 7)
    verifyFinderAt(m.modules, m.size - 7, 0)
    assert.equal(m.modules[m.size - 8][8], true)
    for (let i = 8; i < m.size - 8; i += 1) {
      assert.equal(m.modules[6][i], i % 2 === 0)
      assert.equal(m.modules[i][6], i % 2 === 0)
    }
    const svg = qrMatrixToSvgPath(m, 4)
    assert.equal(svg.viewBoxSize, m.size + 8)
    assert.ok(svg.path.startsWith('M') && svg.path.includes('h') && svg.path.includes('z'))
  }
})

test('ntfy and WxPusher push requests encode headers/payloads and detect HTTP 200 API errors', async () => {
  const ntfyReq = buildPushRequest(
    { ...DEFAULT_PUSH_CONFIG, enabled: true, provider: 'ntfy', webhookUrl: 'https://ntfy.sh/dsh-test-topic', secretOrToken: 'tk_abc' },
    { event: 'tripped', title: '[dsh-wakeup] 熔断告警', body: '任务已触发熔断' },
  )
  assert.equal(ntfyReq.url, 'https://ntfy.sh/dsh-test-topic')
  assert.equal(ntfyReq.init.headers.Priority, '4')
  assert.equal(ntfyReq.init.headers.Authorization, 'Bearer tk_abc')
  assert.ok(ntfyReq.init.headers.Title.startsWith('=?UTF-8?B?'))

  const wxReq = buildPushRequest(
    { ...DEFAULT_PUSH_CONFIG, enabled: true, provider: 'wxpusher', secretOrToken: 'AT_test123', chatId: 'UID_aaa, UID_bbb' },
    { event: 'completed', title: '训练完成', body: '精度 95%' },
  )
  assert.equal(wxReq.url, 'https://wxpusher.zjiecode.com/api/send/message')
  const wxBody = JSON.parse(String(wxReq.init.body))
  assert.equal(wxBody.appToken, 'AT_test123')
  assert.deepEqual(wxBody.uids, ['UID_aaa', 'UID_bbb'])

  const apiErr = await sendPushNotification(
    { ...DEFAULT_PUSH_CONFIG, enabled: true, provider: 'wxpusher', secretOrToken: 'AT_bad', chatId: 'UID_aaa' },
    { event: 'test', title: 'Test', body: 'Hello' },
    {
      fetchImpl: async () =>
        new Response(JSON.stringify({ code: 1001, msg: 'appToken无效' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    },
  )
  assert.equal(apiErr.ok, false)
  assert.match(apiErr.error || '', /appToken无效/)
})

test('QrPairingManager generates/reuses ntfy QR and isolates credentials per provider on switch', () => {
  let settings = normalizeSettings(DEFAULT_SETTINGS)

  const mgr = new QrPairingManager({
    getPushConfig: () => settings.push,
    savePushConfig: (patch) => {
      settings = normalizeSettings({ push: { ...settings.push, ...patch } }, settings)
      return settings.push
    },
  })

  // Generate ntfy QR
  const ntfy1 = mgr.startNtfy()
  assert.equal(ntfy1.mode, 'ntfy')
  assert.equal(ntfy1.status, 'completed')
  assert.match(ntfy1.qrText, /^https:\/\/ntfy\.sh\/dsh-wakeup-[0-9a-f]{16}$/)
  assert.equal(settings.push.provider, 'ntfy')
  assert.equal(settings.push.webhookUrl, ntfy1.qrText)

  // Switch provider to feishu without explicit URL -> must clear ntfy URL, NOT leak it!
  settings = normalizeSettings({ push: { ...settings.push, provider: 'feishu', webhookUrl: undefined } }, settings)
  assert.equal(settings.push.provider, 'feishu')
  assert.equal(settings.push.webhookUrl, '')
  assert.equal(settings.push.profiles?.ntfy?.webhookUrl, ntfy1.qrText)

  // Configure feishu URL, then switch back to ntfy -> restores ntfy URL while preserving feishu profile
  settings = normalizeSettings(
    { push: { ...settings.push, provider: 'feishu', webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/abc' } },
    settings,
  )
  settings = normalizeSettings({ push: { ...settings.push, provider: 'ntfy', webhookUrl: undefined } }, settings)
  assert.equal(settings.push.provider, 'ntfy')
  assert.equal(settings.push.webhookUrl, ntfy1.qrText)
  assert.equal(settings.push.profiles?.feishu?.webhookUrl, 'https://open.feishu.cn/open-apis/bot/v2/hook/abc')

  // Regenerate gives a fresh topic
  const ntfy2 = mgr.startNtfy({ regenerate: true })
  assert.notEqual(ntfy2.qrText, ntfy1.qrText)
  assert.equal(settings.push.webhookUrl, ntfy2.qrText)
  mgr.dispose()
})

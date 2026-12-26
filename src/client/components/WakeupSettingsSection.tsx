/** Dedicated DSH Settings section for dsh-wakeup guardrails, probes, and multi-channel push notifications. */

import { useEffect, useState, useSyncExternalStore, type ReactNode } from 'react'
import {
  DEFAULT_PUSH_CONFIG,
  DEFAULT_QUIET_HOURS,
  type AutonomyLevel,
  type BusyPolicy,
  type MissedPolicy,
  type PushNotificationConfig,
  type PushProvider,
  type WakeupSettings,
} from '../../shared/types.ts'
import { wakeupClientStore } from '../api-client.ts'
import { pickText, useWakeupLocale } from '../i18n.ts'
import { ensureStyles } from '../styles.ts'
import { QrCodeSvg } from './QrCodeSvg.tsx'

const PROVIDER_META: Record<
  PushProvider,
  {
    readonly label: string
    readonly urlPlaceholder?: string
    readonly secretPlaceholder?: string
    readonly chatIdPlaceholder?: string
    readonly hint?: string
  }
> = {
  ntfy: {
    label: 'ntfy (扫码即连 · 零配置推荐)',
    urlPlaceholder: 'https://ntfy.sh/<随机频道>（点上方扫码按钮自动生成）',
    secretPlaceholder: '可选：自建 ntfy 服务器 Access Token',
    hint: '无需注册账号。点击“生成扫码订阅码”，用手机 ntfy App 扫一扫即可完成绑定。',
  },
  wxpusher: {
    label: '微信 WxPusher',
    urlPlaceholder: '可选，留空默认 https://wxpusher.zjiecode.com/api/send/message',
    secretPlaceholder: '必填：WxPusher appToken (AT_...)',
    chatIdPlaceholder: '必填：微信 UID (UID_...，多个用逗号分隔)',
  },
  telegram: {
    label: 'Telegram Bot',
    urlPlaceholder: '可选自定义反代，留空默认 https://api.telegram.org',
    secretPlaceholder: '必填：Bot Token (如 123456:ABC...)',
    chatIdPlaceholder: '必填：Telegram Chat ID（如 123456789 或 -100...）',
  },
  feishu: {
    label: '飞书自定义机器人',
    urlPlaceholder: 'https://open.feishu.cn/open-apis/bot/v2/hook/...',
    secretPlaceholder: '可选：签名校验密钥 (Secret)',
  },
  dingtalk: {
    label: '钉钉自定义机器人',
    urlPlaceholder: 'https://oapi.dingtalk.com/robot/send?access_token=...',
    secretPlaceholder: '可选：加签密钥 (SEC...)',
  },
  wecom: {
    label: '企业微信群机器人',
    urlPlaceholder: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=...',
  },
  bark: {
    label: 'Bark (iOS 推送)',
    urlPlaceholder: 'https://api.day.app/<device_key>',
  },
  pushplus: {
    label: 'PushPlus (微信推送)',
    urlPlaceholder: '可选，留空默认 https://www.pushplus.plus/send',
    secretPlaceholder: '必填：PushPlus Token',
  },
  webhook: {
    label: '自定义 JSON Webhook',
    urlPlaceholder: 'https://your-server.example.com/webhook',
    secretPlaceholder: '可选：Bearer Token',
  },
}

const PAIRING_MODE_TITLES: Record<string, string> = {
  ntfy: 'ntfy 零配置扫码订阅',
}

export function WakeupSettingsSection(): ReactNode {
  const locale = useWakeupLocale()
  const snap = useSyncExternalStore(wakeupClientStore.subscribe, wakeupClientStore.getSnapshot)
  const [notice, setNotice] = useState<string | null>(null)
  const [pushNotice, setPushNotice] = useState<string | null>(null)
  const [testingPush, setTestingPush] = useState(false)
  const [pairingBusy, setPairingBusy] = useState(false)
  const settings = snap.settings
  const pairing = snap.pairing
  const serverPush = settings.push ?? DEFAULT_PUSH_CONFIG
  const [pushDraft, setPushDraft] = useState<PushNotificationConfig>(serverPush)

  useEffect(() => {
    ensureStyles()
  }, [])

  useEffect(() => {
    setPushDraft(serverPush)
  }, [
    serverPush.enabled,
    serverPush.provider,
    serverPush.webhookUrl,
    serverPush.secretOrToken,
    serverPush.chatId,
    serverPush.notifyOnCompleted,
    serverPush.notifyOnNeedsHuman,
    serverPush.notifyOnTripped,
    serverPush.notifyOnWakeup,
  ])

  const save = async (patch: Partial<WakeupSettings>, msg = '配置已保存并立即生效'): Promise<boolean> => {
    setNotice(null)
    const res = await wakeupClientStore.updateSettings(patch)
    if (!res.ok) {
      setNotice(`保存失败：${res.error || '未知错误'}`)
      return false
    }
    setNotice(msg)
    return true
  }

  const handleProviderChange = (nextProvider: PushProvider): void => {
    const prevProvider = pushDraft.provider
    if (nextProvider === prevProvider) return
    const nextProfiles = {
      ...(pushDraft.profiles ?? {}),
      [prevProvider]: {
        webhookUrl: pushDraft.webhookUrl,
        secretOrToken: pushDraft.secretOrToken,
        chatId: pushDraft.chatId,
      },
    }
    const target = nextProfiles[nextProvider]
    setPushDraft({
      ...pushDraft,
      provider: nextProvider,
      webhookUrl: target?.webhookUrl ?? '',
      secretOrToken: target?.secretOrToken ?? '',
      chatId: target?.chatId ?? '',
      profiles: nextProfiles,
    })
    setPushNotice(null)
  }

  const handleSavePush = async (): Promise<void> => {
    setPushNotice(null)
    const ok = await save({ push: pushDraft }, '离屏推送配置已保存')
    setPushNotice(ok ? '离屏推送配置已保存' : '保存失败，请检查配置')
  }

  const handleTestPush = async (): Promise<void> => {
    setTestingPush(true)
    setNotice(null)
    setPushNotice(null)
    try {
      await wakeupClientStore.updateSettings({ push: pushDraft })
      const res = await wakeupClientStore.testPushNotification(pushDraft)
      if (!res.ok) {
        const errText = `测试推送失败：${res.error || '未知错误'}`
        setNotice(errText)
        setPushNotice(errText)
      } else {
        const okText = `测试推送已成功发送 (${PROVIDER_META[pushDraft.provider].label})`
        setNotice(okText)
        setPushNotice(okText)
      }
    } finally {
      setTestingPush(false)
    }
  }

  const runPairAction = async (body: Record<string, unknown>, okMsg?: string): Promise<void> => {
    setPairingBusy(true)
    setNotice(null)
    setPushNotice(null)
    try {
      const res = await wakeupClientStore.sendPairAction(body)
      if (!res.ok) {
        const errText = `生成二维码失败：${res.error || '未知错误'}`
        setNotice(errText)
        setPushNotice(errText)
      } else if (okMsg) {
        setNotice(okMsg)
        setPushNotice(okMsg)
      }
    } finally {
      setPairingBusy(false)
    }
  }

  const copyPairUrl = async (url: string): Promise<void> => {
    try {
      await navigator.clipboard?.writeText(url)
      setPushNotice('链接已复制到剪贴板')
    } catch {
      setPushNotice('复制失败，请手动选中链接复制')
    }
  }

  const requestNotificationPermission = async (): Promise<void> => {
    if (typeof Notification === 'undefined') {
      setNotice('当前环境不支持浏览器桌面通知')
      return
    }
    try {
      const perm = await Notification.requestPermission()
      setNotice(`通知权限状态：${perm}`)
    } catch (err) {
      setNotice(`申请通知权限失败：${err instanceof Error ? err.message : String(err)}`)
    }
  }

  const meta = PROVIDER_META[pushDraft.provider]

  return (
    <div className="dw-settings">
      <div>
        <h3 style={{ margin: '0 0 4px', fontSize: 16 }}>异步定时唤醒与事件守望 (dsh-wakeup)</h3>
        <div style={{ fontSize: 12, opacity: 0.74 }}>
          控制 AI 自主唤醒的预算上限、零 Token 哨兵探针权限、忙态礼让、重启恢复策略与多通道离屏手机推送。
        </div>
      </div>

      {notice && <div style={{ fontSize: 12, color: 'var(--accent-color, #3b82f6)' }}>{notice}</div>}

      <div className="dw-setting-row">
        <div className="dw-setting-info">
          <div className="dw-setting-title">全局守望总开关</div>
          <div className="dw-setting-desc">关闭后立即挂起全部定时器与哨兵探针，重新开启后按任务策略恢复。</div>
        </div>
        <input
          type="checkbox"
          checked={settings.globalEnabled}
          onChange={(e) => void save({ globalEnabled: e.target.checked })}
        />
      </div>

      <div className="dw-setting-row">
        <div className="dw-setting-info">
          <div className="dw-setting-title">默认最大唤醒轮次</div>
          <div className="dw-setting-desc">防止无人值守死循环持续消耗 API 额度（范围 1–500，默认 20）。</div>
        </div>
        <input
          type="number"
          className="dw-input"
          min={1}
          max={500}
          value={settings.defaultMaxWakeups}
          onChange={(e) => void save({ defaultMaxWakeups: Number(e.target.value) })}
        />
      </div>

      <div className="dw-setting-row">
        <div className="dw-setting-info">
          <div className="dw-setting-title">最短唤醒防抖间隔（秒）</div>
          <div className="dw-setting-desc">阻止设定过短高频唤醒间隔（默认 30 秒）。</div>
        </div>
        <input
          type="number"
          className="dw-input"
          min={5}
          max={3600}
          value={settings.minIntervalSec}
          onChange={(e) => void save({ minIntervalSec: Number(e.target.value) })}
        />
      </div>

      <div className="dw-setting-row">
        <div className="dw-setting-info">
          <div className="dw-setting-title">连续失败自动熔断阈值</div>
          <div className="dw-setting-desc">连续唤醒投递失败达到该次数后自动停机并告警（默认 3 次）。</div>
        </div>
        <input
          type="number"
          className="dw-input"
          min={1}
          max={20}
          value={settings.maxConsecutiveErrors}
          onChange={(e) => void save({ maxConsecutiveErrors: Number(e.target.value) })}
        />
      </div>

      <div className="dw-setting-row">
        <div className="dw-setting-info">
          <div className="dw-setting-title">允许轻量命令探针 (command)</div>
          <div className="dw-setting-desc">允许挂载低频检查命令实现零 Token 提前唤醒（含超时与最小轮询间隔限制）。</div>
        </div>
        <input
          type="checkbox"
          checked={settings.allowCommandTriggers}
          onChange={(e) => void save({ allowCommandTriggers: e.target.checked })}
        />
      </div>

      <div className="dw-setting-row">
        <div className="dw-setting-info">
          <div className="dw-setting-title">命令探针单次超时（秒）与最小轮询间隔（秒）</div>
          <div className="dw-setting-desc">限制后台探针命令执行时长与频率，防止僵尸进程与资源争抢。</div>
        </div>
        <div style={{ display: 'flex', gap: 6 }}>
          <input
            type="number"
            className="dw-input"
            min={2}
            max={60}
            value={settings.commandTriggerTimeoutSec}
            onChange={(e) => void save({ commandTriggerTimeoutSec: Number(e.target.value) })}
            title="超时秒数"
          />
          <input
            type="number"
            className="dw-input"
            min={5}
            max={3600}
            value={settings.commandTriggerMinPollSec}
            onChange={(e) => void save({ commandTriggerMinPollSec: Number(e.target.value) })}
            title="最小轮询间隔秒数"
          />
        </div>
      </div>

      <div className="dw-setting-row">
        <div className="dw-setting-info">
          <div className="dw-setting-title">默认会话忙态礼让策略</div>
          <div className="dw-setting-desc">到期时若会话正在对话运行中，决定如何安全投递唤醒。</div>
        </div>
        <select
          className="dw-select"
          value={settings.defaultBusyPolicy}
          onChange={(e) => void save({ defaultBusyPolicy: e.target.value as BusyPolicy })}
        >
          <option value="defer_until_idle">等本轮空闲后投递（推荐）</option>
          <option value="queue">后台排队待空闲投递</option>
          <option value="steer">立即注入下一步 (inject/steer)</option>
          <option value="skip">忙碌时跳过本轮</option>
        </select>
      </div>

      <div className="dw-setting-row">
        <div className="dw-setting-info">
          <div className="dw-setting-title">默认醒来行动权限档位</div>
          <div className="dw-setting-desc">约束 AI 被唤醒后的默认操作边界（每个任务可单独覆盖）。</div>
        </div>
        <select
          className="dw-select"
          value={settings.defaultAutonomyLevel ?? 'auto_recover'}
          onChange={(e) => void save({ defaultAutonomyLevel: e.target.value as AutonomyLevel })}
        >
          <option value="observe_only">只读观察（仅检查与汇报）</option>
          <option value="auto_recover">受控自愈（按预设规则重试/修复）</option>
          <option value="full_auto">全自主推进（完成后自动继续下一步）</option>
        </select>
      </div>

      <div className="dw-setting-row">
        <div className="dw-setting-info">
          <div className="dw-setting-title">连续零进展防空转阈值</div>
          <div className="dw-setting-desc">连续 N 轮状态/指标无变化时自动降频或暂停周期任务（0 表示关闭，默认 3）。</div>
        </div>
        <input
          type="number"
          className="dw-input"
          min={0}
          max={20}
          value={settings.defaultMaxNoProgressStreak ?? 3}
          onChange={(e) => void save({ defaultMaxNoProgressStreak: Number(e.target.value) })}
        />
      </div>

      <div className="dw-setting-row">
        <div className="dw-setting-info">
          <div className="dw-setting-title">默认离线/休眠逾期恢复策略</div>
          <div className="dw-setting-desc">主机休眠或 DSH 重启后发现任务已过期时的自愈行为。</div>
        </div>
        <select
          className="dw-select"
          value={settings.defaultMissedPolicy}
          onChange={(e) => void save({ defaultMissedPolicy: e.target.value as MissedPolicy })}
        >
          <option value="fire_once">合并补发一次（推荐）</option>
          <option value="mark_missed">标记逾期等待人工确认</option>
          <option value="cancel">自动取消过期任务</option>
        </select>
      </div>

      <div className="dw-setting-row">
        <div className="dw-setting-info">
          <div className="dw-setting-title">守望期间防止系统休眠（OS Keep-Awake）</div>
          <div className="dw-setting-desc">存在活跃守望任务时自动阻止系统休眠，仍允许息屏省电；全部任务结束后自动释放。</div>
        </div>
        <input
          type="checkbox"
          checked={settings.keepAwakeWhileArmed}
          onChange={(e) => void save({ keepAwakeWhileArmed: e.target.checked })}
        />
      </div>

      <div className="dw-setting-card">
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
          <div className="dw-setting-info">
            <div className="dw-setting-title">安静时段（Quiet Hours）</div>
            <div className="dw-setting-desc">在设定的本地时间段内静默桌面弹窗与常规手机推送（后台照常守望并记录日志）。</div>
          </div>
          <input
            type="checkbox"
            checked={(settings.quietHours ?? DEFAULT_QUIET_HOURS).enabled}
            onChange={(e) =>
              void save({
                quietHours: { ...(settings.quietHours ?? DEFAULT_QUIET_HOURS), enabled: e.target.checked },
              })
            }
          />
        </div>
        <div className="dw-form-row">
          <span style={{ fontSize: 12, opacity: 0.78 }}>开始时间：</span>
          <input
            type="time"
            className="dw-input"
            value={(settings.quietHours ?? DEFAULT_QUIET_HOURS).start}
            onChange={(e) =>
              void save({
                quietHours: { ...(settings.quietHours ?? DEFAULT_QUIET_HOURS), start: e.target.value },
              })
            }
          />
          <span style={{ fontSize: 12, opacity: 0.78 }}>结束时间：</span>
          <input
            type="time"
            className="dw-input"
            value={(settings.quietHours ?? DEFAULT_QUIET_HOURS).end}
            onChange={(e) =>
              void save({
                quietHours: { ...(settings.quietHours ?? DEFAULT_QUIET_HOURS), end: e.target.value },
              })
            }
          />
        </div>
      </div>

      <div className="dw-setting-row">
        <div className="dw-setting-info">
          <div className="dw-setting-title">本机桌面通知</div>
          <div className="dw-setting-desc">任务结束或触发熔断时发送系统桌面提醒。</div>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <button type="button" className="dw-btn" onClick={() => void requestNotificationPermission()}>
            检查权限
          </button>
          <input
            type="checkbox"
            checked={settings.desktopNotifications}
            onChange={(e) => void save({ desktopNotifications: e.target.checked })}
          />
        </div>
      </div>

      <div className="dw-setting-card">
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
          <div className="dw-setting-info">
            <div className="dw-setting-title">多通道离屏手机推送</div>
            <div className="dw-setting-desc">人离开电脑时，任务完成、异常熔断或需人工拍板自动推送到手机。</div>
          </div>
          <input
            type="checkbox"
            checked={pushDraft.enabled}
            onChange={(e) => {
              const next = { ...pushDraft, enabled: e.target.checked }
              setPushDraft(next)
              void save({ push: next }, next.enabled ? '已开启离屏推送' : '已关闭离屏推送')
            }}
          />
        </div>

        <div className="dw-form-row">
          <span style={{ fontSize: 12, opacity: 0.78 }}>推送渠道：</span>
          <select
            className="dw-select"
            style={{ flex: 1 }}
            value={pushDraft.provider}
            onChange={(e) => handleProviderChange(e.target.value as PushProvider)}
          >
            {(Object.keys(PROVIDER_META) as PushProvider[]).map((key) => (
              <option key={key} value={key}>
                {PROVIDER_META[key].label}
              </option>
            ))}
          </select>
        </div>

        {meta.hint && <div className="dw-setting-desc">{meta.hint}</div>}

        {pushDraft.provider === 'ntfy' && (
          <>
            <div className="dw-form-row">
              <button
                type="button"
                className="dw-btn dw-btn-primary"
                disabled={pairingBusy}
                onClick={() =>
                  void runPairAction(
                    { action: 'start_ntfy' },
                    pickText(locale, '已生成 ntfy 扫码订阅二维码', 'Generated ntfy QR code'),
                  )
                }
              >
                {pairingBusy
                  ? pickText(locale, '生成中...', 'Generating...')
                  : pickText(locale, '生成扫码订阅二维码', 'Generate Scan-to-Subscribe QR')}
              </button>
              <button
                type="button"
                className="dw-btn"
                disabled={pairingBusy}
                onClick={() =>
                  void runPairAction(
                    { action: 'start_ntfy', regenerate: true },
                    pickText(locale, '已重新生成随机加密 ntfy 频道', 'Generated fresh encrypted ntfy topic'),
                  )
                }
              >
                {pickText(locale, '换一个随机频道', 'Rotate Topic')}
              </button>
            </div>
            <div className="dw-checkbox-row">
              <label>
                <input
                  type="checkbox"
                  checked={pushDraft.ntfyRemoteControl ?? true}
                  onChange={(e) => {
                    const next = { ...pushDraft, ntfyRemoteControl: e.target.checked }
                    setPushDraft(next)
                    void save(
                      { push: next },
                      e.target.checked
                        ? pickText(locale, '已开启手机锁屏双向远程控制按钮', 'Enabled lockscreen remote action buttons')
                        : pickText(locale, '已关闭手机锁屏远程控制按钮', 'Disabled lockscreen remote action buttons'),
                    )
                  }}
                />
                <span>
                  {pickText(
                    locale,
                    `手机锁屏双向远程按钮（点击通知按钮即可批准继续/延后/暂停${snap.remoteControlConnected ? ' · 回执通道已连接' : ''}）`,
                    `Lockscreen remote action buttons (Continue / Snooze / Pause via signed reply channel${snap.remoteControlConnected ? ' · Connected' : ''})`,
                  )}
                </span>
              </label>
            </div>
          </>
        )}

        {pushDraft.provider === 'ntfy' && pairing && pairing.mode === 'ntfy' && (
          <div className="dw-qr-panel">
            <QrCodeSvg value={pairing.qrText} size={156} label={PAIRING_MODE_TITLES[pairing.mode] || '扫码绑定'} />
            <div className="dw-qr-info">
              <div className="dw-form-row" style={{ justifyContent: 'space-between' }}>
                <strong style={{ fontSize: 13 }}>{PAIRING_MODE_TITLES[pairing.mode] || '扫码绑定'}</strong>
                <span className={`dw-badge dw-qr-status-${pairing.status}`}>已就绪</span>
              </div>
              <div className="dw-setting-desc">{pairing.message}</div>
              <div className="dw-qr-url" title={pairing.displayUrl}>
                {pairing.displayUrl}
              </div>
              <div className="dw-form-row">
                <button type="button" className="dw-btn" onClick={() => void copyPairUrl(pairing.displayUrl)}>
                  复制链接
                </button>
                <button
                  type="button"
                  className="dw-btn"
                  onClick={() => void runPairAction({ action: 'cancel' })}
                >
                  收起二维码
                </button>
              </div>
            </div>
          </div>
        )}

        {meta.urlPlaceholder && (
          <input
            type="text"
            className="dw-input-full"
            placeholder={meta.urlPlaceholder}
            value={pushDraft.webhookUrl}
            onChange={(e) => setPushDraft({ ...pushDraft, webhookUrl: e.target.value })}
          />
        )}

        {meta.secretPlaceholder && (
          <input
            type="password"
            className="dw-input-full"
            placeholder={meta.secretPlaceholder}
            value={pushDraft.secretOrToken}
            onChange={(e) => setPushDraft({ ...pushDraft, secretOrToken: e.target.value })}
          />
        )}

        {meta.chatIdPlaceholder && (
          <input
            type="text"
            className="dw-input-full"
            placeholder={meta.chatIdPlaceholder}
            value={pushDraft.chatId}
            onChange={(e) => setPushDraft({ ...pushDraft, chatId: e.target.value })}
          />
        )}

        <div className="dw-checkbox-row">
          <label>
            <input
              type="checkbox"
              checked={pushDraft.notifyOnCompleted}
              onChange={(e) => setPushDraft({ ...pushDraft, notifyOnCompleted: e.target.checked })}
            />
            <span>任务完成/失败</span>
          </label>
          <label>
            <input
              type="checkbox"
              checked={pushDraft.notifyOnNeedsHuman}
              onChange={(e) => setPushDraft({ ...pushDraft, notifyOnNeedsHuman: e.target.checked })}
            />
            <span>需要人工决策</span>
          </label>
          <label>
            <input
              type="checkbox"
              checked={pushDraft.notifyOnTripped}
              onChange={(e) => setPushDraft({ ...pushDraft, notifyOnTripped: e.target.checked })}
            />
            <span>异常熔断告警</span>
          </label>
          <label>
            <input
              type="checkbox"
              checked={pushDraft.notifyOnWakeup}
              onChange={(e) => setPushDraft({ ...pushDraft, notifyOnWakeup: e.target.checked })}
            />
            <span>每次唤醒都推送</span>
          </label>
        </div>

        {pushNotice && (
          <div style={{ fontSize: 12, color: 'var(--dsw-alias-state-business-primary, #3b82f6)' }}>
            {pushNotice}
          </div>
        )}

        <div className="dw-form-row" style={{ justifyContent: 'flex-end' }}>
          <button type="button" className="dw-btn" onClick={() => void handleSavePush()}>
            保存推送配置
          </button>
          <button
            type="button"
            className="dw-btn dw-btn-primary"
            disabled={testingPush}
            onClick={() => void handleTestPush()}
          >
            {testingPush ? '发送中...' : '发送测试通知'}
          </button>
        </div>
      </div>
    </div>
  )
}

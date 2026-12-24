# dsh-wakeup

面向 **DeepSeek Harness (`@deepseek-ai/dsh` >= 0.3.0-rc.1，已实测对齐 `0.3.0-rc.5`)** 的异步定时唤醒、Cron 周期巡检与零 Token 事件守望插件（Cordis Host + Client 双半身架构）。

让 AI 在启动长任务或需要周期跟进的事项后，**自主安排下一次唤醒时间、在等待期间零 Token 后台守望，并在任务完成、状态变化或异常发生时自动醒来检查并推进下一步**。

适用于任意异步等待与周期自动化场景：CI/CD 与大型构建监控、HTTP/API 接口状态与数据变更轮询、大文件下载/转码/批处理、定时日程提醒与自动跟进、后台训练或仿真作业等。

---

## 主要亮点

### 1. 全场景异步调度与自适应接力
- **单次自适应接力（`once`）**：AI 每次醒来根据最新进度自主决定下一次等待时长，等待期间不消耗任何模型 Token。
- **标准 Cron 周期调度（`cron`）**：支持标准 5 段表达式与 `@hourly` / `@daily` / `@weekly` / `@weekdays` 快捷别名，按本机时区精准触发。
- **固定间隔与指数退避（`interval` / `backoff`）**：适合轮询检查与故障渐进重试。
- **系统休眠漂移自愈**：内置定时器切片与休眠漂移监测，电脑合盖休眠或重启后按策略自动合并补发或标记逾期。

### 2. 6 类零 Token 哨兵探针 + 本机 Webhook 毫秒级唤醒
在定时到期前，后台零 Token 监听外部事件，命中即刻提前唤醒 AI 并附带现场证据片段：
- **`http_poll`**：定时轮询 HTTP/HTTPS 接口，支持状态码命中/异常、响应正则匹配、`jsonPath` 字段提取与变更触发（`triggerOnChange`）。
- **`pid`**：监控本机进程存活状态，进程退出秒级提前唤醒。
- **`log_pattern`**：增量追踪日志文件尾部正则命中（支持 `%TEMP%`、`$VAR`、`~/` 路径展开），自动附带上下文片段。
- **`file_watch`**：监控产物文件出现、修改或移除。
- **`stall_detect`**：目标日志长时间无新内容写入时自动触发卡死检测。
- **`command`**：低频轻量命令探针（内置超时与最小轮询间隔保护）。
- **本机回环 Webhook**：`POST /api/dsh-wakeup/hook?taskId=<id>&token=<token>`，任意外部脚本结束时一条 `curl` 即可立即唤醒对应会话。

### 3. 9 通道离屏手机推送（含 `ntfy` 零配置扫码即连）
人离开电脑时，任务完成、需要人工拍板或触发异常熔断自动推送到手机：
- **`ntfy` 零配置扫码即连**：纯本地生成高熵随机加密频道与 ISO/IEC 18004 SVG 二维码（不经任何第三方制码服务），手机装免费开源的 ntfy App 扫一下即可完成订阅，无需注册账号与手填 Token，外网 4G/5G 秒达。
- **多平台完整覆盖**：同时支持微信 WxPusher、Telegram Bot、飞书自定义机器人（含加签）、钉钉自定义机器人（含加签）、企业微信群机器人、Bark (iOS)、PushPlus、自定义 JSON Webhook。
- **渠道配置隔离**：各推送渠道独立保存各自的链接与密钥，切换渠道时自动清空或恢复对应渠道配置，互不串扰；支持一键发送测试通知。

### 4. 可视化守望台与无打扰交互体验
- **右侧栏「任务守望」面板**：实时倒计时、进度条与滑动窗口 ETA 预估、纯 SVG 数值趋势迷你折线图、执行历史明细、一键导出 Markdown 复盘报告，以及带 5 个通用模板的手动「+ 新建守望」抽屉。
- **顶栏紧凑倒计时胶囊**：临近唤醒最后 15 秒自动高亮提示（点击一键顺延 `+10m`）；检测到用户正在输入框打字时自动礼让延后 30 秒，绝不抢麦打断输入。
- **不污染聊天排队栏**：热会话直走 `agent.steer` / `agent.inject`，会话运行中在插件内存自动礼让至 `turn/end + 300ms` 后投递，不会在输入框上方堆叠排队消息；冷会话自动通过 `typertGateway` 拉起。

### 5. 企业级护栏、防休眠与多任务汇合
- **醒来行动权限档位**：支持 `observe_only`（只读观察）、`auto_recover`（受控自愈）、`full_auto`（全自主推进），硬注入唤醒指令边界。
- **防空转与预算熔断**：内置连续零进展指纹去重与自动降频/暂停、最大唤醒轮次上限、最短防抖间隔、连续失败自动熔断。
- **多任务组屏障汇合（`groupId` + `groupWaitFor: "all"`）**：并行子任务全部就绪后合并唤醒一次做横向汇总；任一子任务遇到错误/卡死立即打破屏障优先止损。
- **OS 防休眠与安静时段**：存在活跃守望时自动阻止系统休眠（仍允许息屏省电），全部结束后自动释放；支持跨午夜安静时段（Quiet Hours）静默桌面与手机提醒。

---

## 环境要求

- DeepSeek Harness (`@deepseek-ai/dsh`) `>= 0.3.0-rc.1`（已实测 `0.3.0-rc.5`）
- Node.js `>= 22`

---

## 安装方式

### 方式一：从 GitHub Releases 一键安装（推荐）

前往本仓库 [Releases](https://github.com/LeafRider058/dsh-wakeup/releases) 页面下载最新版本的 `dsh-wakeup-<version>.tgz`，执行：

```bash
# 安装到桌面端 Profile
dsh plugin --profile desktop add /path/to/dsh-wakeup-0.5.0.tgz

# 如使用 Web Profile
dsh plugin --profile web add /path/to/dsh-wakeup-0.5.0.tgz
```

### 方式二：从源码构建并本地链接

```bash
git clone https://github.com/LeafRider058/dsh-wakeup.git
cd dsh-wakeup
npm install
npm run build

# 软链到 DSH 桌面端 Profile
dsh plugin --profile desktop add "link:$(pwd)"
```

安装或链接完成后，**重启 DeepSeek Harness** 即可生效。

---

## 使用说明

### 1. 直接用自然语言让 AI 自行安排守望
插件内置了 5 个 AI 工具与使用规范（`SKILL.md`），你在对话中直接交代目标即可，例如：
- “帮我跑完这个构建脚本，每 10 分钟检查一次日志，如果报错或进程退出了提前醒来分析并告诉我。”
- “每隔 30 分钟轮询一次 `https://api.example.com/job/123` 的 `status` 字段，一旦变成 `done` 就拉取结果做汇总。”
- “每天工作日早上 9 点自动巡检一次接口健康状态并输出日报。”

### 2. 在右侧栏面板手动管理
点击右侧栏 **「任务守望」** 标签页：
- 点击 **「+ 新建守望」**，可直接选用 5 个快捷模板（定时提醒、Cron 周期巡检、HTTP 状态监控、后台进程退出监控、日志关键字监控）。
- 对已有任务可执行 **立即唤醒 / 顺延 / 暂停 / 恢复 / 取消 / 导出 Markdown 报告**。

### 3. 配置手机离屏推送（推荐 `ntfy` 零配置扫码）
打开 DeepSeek Harness **「设置 -> 长任务守望 -> 多通道离屏手机推送」**：
1. 勾选开启离屏推送，渠道保持默认的 **`ntfy (扫码即连 · 零配置推荐)`**；
2. 点击 **「生成扫码订阅二维码」**，屏幕会纯本地生成专属加密频道二维码；
3. 手机安装开源免费的 **ntfy** App（iOS App Store / Android 均可获取，无需注册登录），扫码订阅该频道；
4. 点击 **「发送测试通知」**，手机锁屏秒收即配置完成。

如需使用飞书、钉钉、企业微信、微信 WxPusher、Telegram、Bark、PushPlus 或自定义 Webhook，直接在下拉框切换渠道并填入对应地址/密钥即可（各渠道独立保存，切换不会互相覆盖）。

### 4. 斜杠命令
在聊天输入框中可随时使用 `/wakeup` 管理任务：

```text
/wakeup list [--all]       查看当前会话（或全部）守望任务
/wakeup now <taskId>       立即触发指定任务唤醒
/wakeup pause [id|all]     暂停指定或全部任务
/wakeup resume [id|all]    恢复指定或全部任务
/wakeup cancel <taskId>    取消指定任务
/wakeup clear              清理已结束的历史归档任务
```

### 5. 外部脚本 Webhook 毫秒级提前唤醒
创建任务后，可在面板详情中查看该任务专属的回调地址与一次性 Token，在外部脚本结束时直接回调：

```bash
curl -X POST "http://127.0.0.1:<dsh_port>/api/dsh-wakeup/hook?taskId=<taskId>&token=<webhookToken>" \
  -H "Content-Type: application/json" \
  -d '{"summary":"批处理作业已全部完成","metrics":{"processed":10000}}'
```

---

## 内置 AI 工具一览

| 工具名 | 作用 |
| :--- | :--- |
| `wakeup_schedule` | 创建定时 / Cron 唤醒任务，可挂载哨兵探针、进度追踪器、权限档位与任务组 |
| `wakeup_list` | 查询当前会话或全局的活跃/历史守望任务 |
| `wakeup_update` | 调整下次唤醒时间、周期、检查计划、探针、权限档位或记录最新指标快照 |
| `wakeup_complete` | 标记任务完成/失败/需人工决策并触发总结与离屏推送 |
| `wakeup_cancel` | 取消不再需要的守望任务 |

---

## 隐私与安全

- **数据全本地存储**：任务状态、指标历史与配置均原子落盘在本机 `~/.dsh/dsh-wakeup/` 目录。
- **二维码 100% 本地生成**：内置 ISO/IEC 18004 SVG 编码器，绝不向任何第三方在线制码接口发送敏感 URL 或 Token。
- **回环鉴权保护**：本机 Webhook 路由采用常时间比对令牌鉴权，管理接口仅允许受信任本机连接访问。

---

## 本地开发与测试

```bash
npm install
npm run typecheck
npm run build
npm test
```

## License

[MIT](./LICENSE)

# dsh-wakeup

[English](README.md) | 中文

面向 **DeepSeek Harness (`@deepseek-ai/dsh`)** 的异步定时唤醒、Cron 周期巡检、零 Token 事件守望、DAG 链式编排与手机锁屏双向遥控插件（Cordis Host + Client 双半身架构）。

让 AI 在启动任意长任务或周期事项后，**自主安排下次唤醒时间、等待期间零 Token 后台守望，并在探针命中或本地信号到达时立即醒来推进下一步**，人在外面还能直接从手机锁屏通知按钮批准继续或暂停。

适用于任意异步等待与周期自动化场景：CI/CD 与构建监控、HTTP/API 状态与数据变更巡检、TCP 服务端口就绪监控、大文件下载/转码/批处理、定时日程提醒、后台训练或仿真作业等。

---

## 主要亮点

### 1. 全场景调度与 DAG 链式依赖编排
- **单次自适应接力（`once`）**：AI 每次醒来根据实况动态决定下次等待时长，等待期间零 Token 消耗。
- **标准 Cron 周期调度（`cron`）**：支持标准 5 段表达式与 `@hourly` / `@daily` / `@weekly` / `@weekdays`，按本机时区精准触发。
- **固定间隔与指数退避（`interval` / `backoff`）**：适合定期巡检与渐进重试。
- **DAG 链式依赖（`dependsOn` / `dependencyPolicy`）**：支持 `all_succeeded`（前置全成功自动启动下游）、`all_completed`（全终态激活）和 `any_failed`（失败/熔断时自动启动补救任务），内置循环依赖检测与上游结果自动汇总注入。
- **多任务组屏障汇合（`groupId` + `groupWaitFor: "all"`）**：并行子任务全员就绪后合并唤醒一次横向汇总，遇到异常或卡死仍立即打破屏障止损。

### 2. 7 类零 Token 哨兵探针 + 零端口本地信号收件箱
后台零 Token 监听外部事件，条件命中立即提前唤醒 AI 并附带现场证据：
- **`http_poll`**：轮询 HTTP/HTTPS 接口，支持状态码规则、正则匹配、`jsonPath` 提取与变更触发（`triggerOnChange`）。
- **`port_watch`**：监控本地或远程 TCP 端口变为开放就绪（`open`）或关闭断开（`closed`）。
- **`pid`**：监控本机进程存活状态，进程退出秒级提前唤醒。
- **`log_pattern`**：增量追踪日志文件尾部正则命中（支持 `%TEMP%`、`$VAR`、`~/` 路径展开）。
- **`file_watch`**：监控目标文件产物出现、修改或移除。
- **`stall_detect`**：目标日志长时间无字节增长时自动触发卡死检测。
- **`command`**：低频轻量命令探针（内置超时与最小轮询间隔保护）。
- **零端口本地信号收件箱（Local Signal Inbox）**：外部脚本只需向 `~/.dsh/dsh-wakeup/inbox/<taskId>.<token>.json` 写入一行 JSON 即可毫秒级唤醒对应会话；**所有 HTTP 路由均采用宿主鉴权（`auth: 'required'`），零匿名端口暴露**。

### 3. `ntfy` 手机锁屏双向远程审批与 9 通道离屏推送
- **手机锁屏双向遥控（零服务器）**：`ntfy` 纯本地生成随机加密频道与 ISO/IEC 18004 SVG 二维码，手机扫一下零配置即连；当任务需要人工确认（`needs_human`）或触发熔断时，通知自带 HMAC-SHA256 签名的 **Continue Now / Snooze 30m / Pause** 原生锁屏按钮，手机点一下即可经由加密回执频道直接遥控电脑端 DSH。
- **9 大渠道按源独立存储**：同时支持微信 WxPusher、Telegram Bot、飞书（含加签）、钉钉（含加签）、企业微信、Bark (iOS)、PushPlus 与自定义 JSON Webhook；切换渠道自动清空或恢复对应渠道独立配置，互不串扰。

### 4. 可视化守望台、内联编辑与双语自适应
- **右侧栏「任务守望」面板**：顶部极简统计栏（活跃 / 待依赖 / 已完成 / 探针提前拦截次数）、7 个快捷模板（含 GitHub Actions CI 与 TCP 端口模板）、任务卡片内联「编辑」抽屉、进度条与动态 ETA、纯 SVG 指标趋势迷你折线图及一键导出 Markdown 复盘报告。
- **中英双语自适应（i18n）**：自动跟随 DeepSeek Harness 界面语言切换中英文。
- **顶栏紧凑倒计时胶囊**：最后 15 秒自动高亮（点击顺延 `+10m`），检测到正在输入框打字时自动礼让延后 30 秒。
- **无打扰投递**：热会话直走 `agent.steer` / `agent.inject`，会话忙态自动内存礼让至 `turn/end + 300ms`，不占用输入框上方排队消息栏；冷会话自动回落 `typertGateway`。

### 5. 企业级护栏与无人值守可靠性
- 醒来行动权限档位（`observe_only` / `auto_recover` / `full_auto`）、连续零进展防空转保护、最大轮次预算与连续失败熔断、休眠漂移自愈、OS 防系统休眠锁（允许息屏省电）与跨午夜安静时段。

---

## 环境要求

- DeepSeek Harness (`@deepseek-ai/dsh`) `>= 0.2.1-rc.1`（已实测对齐 `0.3.0-rc.5`）
- Node.js `>= 22`

---

## 安装方式

### 方式一：通过 dshmarket 或 npm 安装（推荐）

```bash
dsh plugin --profile desktop add dsh-wakeup
# Web Profile:
dsh plugin --profile web add dsh-wakeup
```

### 方式二：通过 GitHub Releases 压缩包安装

前往 [Releases](https://github.com/LeafRider058/dsh-wakeup/releases) 下载 `dsh-wakeup-0.6.0.tgz`：

```bash
dsh plugin --profile desktop add /path/to/dsh-wakeup-0.6.0.tgz
```

### 方式三：从源码构建并本地链接

```bash
git clone https://github.com/LeafRider058/dsh-wakeup.git
cd dsh-wakeup
npm install
npm run build
dsh plugin --profile desktop add "link:$(pwd)"
```

安装完成后重启 DeepSeek Harness 即可生效。

---

## 使用说明

### 1. 直接让 AI 自主编排与守望
插件内置 5 个 AI 工具（`wakeup_schedule`、`wakeup_list`、`wakeup_update`、`wakeup_complete`、`wakeup_cancel`）与 `SKILL.md`：
- “帮我盯一下本地 8080 端口启动就绪后立刻跑集成测试。”
- “监控 GitHub Actions 最新一次运行直到 `completed`，完成后把结果发我手机。”
- “建一个部署任务依赖当前构建任务成功后自动启动，再建一个失败告警任务在构建失败时触发。”

### 2. 斜杠命令

```text
/wakeup list [--all]       查看当前会话（或全部）守望任务
/wakeup now <taskId>       立即触发指定任务唤醒
/wakeup pause [id|all]     暂停指定或全部任务
/wakeup resume [id|all]    恢复暂停/逾期/熔断任务
/wakeup cancel <taskId>    取消指定任务
/wakeup clear              清理已结束的历史归档任务
```

### 3. 外部脚本零端口本地信号触发
在右侧栏任务卡片点击 **「复制信号命令」** 即可一键获取触发命令，或直接向本地信号目录写入 JSON：

```bash
printf '{"summary":"批处理作业已全部完成","metrics":{"processed":10000}}' \
  > "$HOME/.dsh/dsh-wakeup/inbox/<taskId>.<token>.json"
```

### 4. 配置 `ntfy` 零配置扫码推送与锁屏遥控
1. 打开 **设置 -> 长任务守望 -> 多通道离屏手机推送**；
2. 开启总开关，选择 **`ntfy (扫码即连 · 零配置推荐)`**，点击 **「生成扫码订阅二维码」**；
3. 手机装开源免费的 **ntfy** App（免注册登录）扫一扫即可完成绑定；
4. 勾选 **「手机锁屏双向远程按钮」** 后，收到需要人工确认或熔断告警的通知时可直接点通知按钮远程控制电脑端任务。

---

## 隐私与安全

- **数据全本地存储**：状态、指标历史与配置原子落盘在本机 `~/.dsh/dsh-wakeup/`。
- **全宿主鉴权路由**：全部 HTTP 接口使用 `auth: 'required'`，无任何匿名 HTTP 暴露面；外部脚本走本地信号目录 + 常时间令牌校验。
- **本地制码与签名指令**：二维码纯本地 SVG 编码不经第三方接口；手机远程按钮指令采用 HMAC-SHA256 签名防伪造。

## License

[MIT](./LICENSE)

---
name: dsh-wakeup
description: 通用异步定时唤醒、Cron 周期巡检与零 Token 事件守望工作流，适用于长耗时任务等待、CI/构建监控、接口轮询、数据处理、定时提醒与无人值守跟进。
whenToUse: 当任务需要等待一段时间、等待外部状态/进程/日志/HTTP 接口变化，或需要按固定/Cron 周期自动唤醒当前会话执行检查与后续操作时使用。
---

# 通用异步定时唤醒与事件守望指南 (`dsh-wakeup`)

## 何时使用

凡是需要**异步等待**或**定时跟进**的任务，都不要用终端 `sleep` 阻塞当前回合，而是调用 `wakeup_schedule` 设定唤醒计划后正常结束本轮（等待期间 0 Token 消耗）：
- **工程与运维**：等待 CI/CD 流水线、大型项目编译打包、Docker 构建/部署、线上灰度观察、接口健康巡检。
- **批处理与数据处理**：等待大文件下载/同步、音视频转码/渲染、数据清洗、模型训练或仿真作业。
- **信息与状态监控**：轮询 API 返回变化、等待关键文件/日志出现、定时汇报或日程跟进。

## 选择合适的调度模式

1. **`mode: "once"`（单次自适应接力，默认推荐）**：适合耗时不均匀的长任务。首次短睡探活（如 `"2m"`–`"5m"`），醒来后根据实测进度复用同一 `taskId` 动态决定下次等待多久（如 `"15m"`–`"45m"`），任务完成直接调用 `wakeup_complete`。
2. **`mode: "cron"`（标准 5 段 Cron 周期巡检）**：适合固定日程/巡检任务，传入 `cronExpr`（如 `"0 9 * * 1-5"`、`"@hourly"`、`"*/30 * * * *"`），本地时区精准触发。
3. **`mode: "interval"` / `"backoff"`**：适合固定周期盯控或指数拉长间隔的退避巡检。

## 挂载零 Token 哨兵探针（强烈推荐）

在设定定时保底的同时，尽量挂载 `triggers`（Host 端本地轻量检测，不消耗任何模型 Token），条件命中瞬间提前叫醒你：
- **HTTP / API 轮询 (`http_poll`)**：监控 CI/业务接口状态码（`statusIn` / `statusNotIn`）、响应正则、`jsonPath` 字段或内容变更（`triggerOnChange: true`）。
- **TCP 端口监控 (`port_watch`)**：监控本地或内网 TCP 服务端口变为开放就绪（`condition: "open"`）或关闭断开（`condition: "closed"`）。
- **本机进程存活 (`pid`)**：监控后台构建/下载/脚本进程，进程退出瞬间唤醒。
- **日志正则 (`log_pattern`)**：增量扫描指定日志文件尾部（支持 `%TEMP%`、`$HOME`、`~/` 展开），命中报错或完成关键字立刻唤醒并附带上下文。
- **静默卡死检测 (`stall_detect`)**：目标日志/输出文件超过 `stallForSec` 秒无写入增长时提前唤醒排查死锁。
- **文件产物监控 (`file_watch`)**：检测目标产物 `exists` / `modified` / `removed`。
- **轻量命令探针 (`command`)**：低频执行极简检查命令（如检查远端作业、队列长度或服务状态）。
- **零端口本地信号收件箱**：利用 `wakeup_schedule` 返回的 `inboxSignalFile` 路径，外部脚本只需写入一行 JSON 到该文件即可毫秒级提前唤醒（零匿名端口暴露）。
- **DAG 链式依赖编排 (`dependsOn` + `dependencyPolicy`)**：下游任务可声明前置任务 ID 列表（`all_succeeded` / `all_completed` / `any_failed` 补救），前置满足自动激活并注入前置结论汇总。
- **零 Token 进度条、趋势曲线与动态 ETA (`progressTracker`)**：对带进度百分比/步数或数值指标的日志/接口，可附带 `progressTracker`（如 `{ source: "log_file", path: "...", progressPattern: "step (\\d+)/(\\d+)", metricPatterns: { loss: "loss=([\\d.]+)" }, adaptiveEta: true }`），面板实时绘制进度条与迷你折线图，并按实时速率自动纠偏唤醒点。

## 跨轮检查点、权限边界与多任务编排

长会话可能发生上下文压缩。每次调用 `wakeup_schedule` 时写清：
- `goal`：最终目标与验收标准；
- `checkPlan`：醒来后具体执行哪些检查步骤；
- `nextActionRules`：不同观测结果下的决策分支；
- `autonomyLevel`：按风险设定醒来行动边界——`observe_only`（只读检查汇报，禁止写操作）/ `auto_recover`（按预设规则受控修复，默认）/ `full_auto`（全自主推进后续阶段）；
- `groupId` + `groupWaitFor: "all"`：当同时盯多个并行后台任务（如多服务构建、多路批处理）时归入同一分组，全部完成后合并唤醒一次横向对比；任一发生崩溃/卡死/异常仍立即止损唤醒；
- `metrics`：本次观测的关键状态或数值快照（自动形成历史趋势轨迹，并用于连续零进展防空转保护）。

收到 `<wakeup_event>` 醒来后：
1. 先按 `checkPlan` 实测最新状态，不凭记忆猜测；若期间用户发过新消息，优先遵循用户最新意图。
2. 仍需继续等待 → 复用原 `taskId` 再次调用 `wakeup_schedule` 续约并更新 `metrics`。
3. 已完成、失败或需人工决策 → **务必调用 `wakeup_complete`** 终结守望（可自动触发桌面/手机离屏推送）并向用户清晰汇报。

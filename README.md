# dsh-wakeup

English | [中文](README.zh.md)

Autonomous async wakeup, Cron scheduler, zero-token event watchdog, DAG task chaining, and two-way mobile remote control plugin for **DeepSeek Harness (`@deepseek-ai/dsh`)**.

Let AI schedule its own future check-ins after kicking off any long-running job — spending **zero LLM tokens while waiting**, waking immediately when an event probe or local signal fires, and letting you approve or pause directly from your phone lockscreen.

Ideal for CI/CD builds, HTTP/API polling, large downloads/transcoding, dev server readiness checks, scheduled Cron digests, and background training or simulation jobs.

---

## Highlights

### 1. Flexible Scheduling & DAG Task Chaining
- **Adaptive relay (`once`)**: AI decides the next check interval dynamically based on live progress; zero tokens spent while waiting.
- **Standard Cron (`cron`)**: 5-field Cron expressions plus `@hourly`, `@daily`, `@weekly`, and `@weekdays` in local timezone.
- **Fixed interval & exponential backoff (`interval` / `backoff`)**: Ideal for periodic health checks and progressive retries.
- **DAG chaining (`dependsOn` / `dependencyPolicy`)**: Chain downstream jobs (`all_succeeded`, `all_completed`, or `any_failed` recovery tasks) with cycle detection and automatic upstream result injection.
- **Parallel group barrier (`groupId` + `groupWaitFor: "all"`)**: Merge parallel child tasks into one summary wakeup once all finish, while breaking out immediately on error or stall.

### 2. 7 Zero-Token Probes + Zero-Port Local Signal Inbox
Monitor external state in the background without burning tokens; any hit wakes the session early with structured evidence:
- **`http_poll`**: Poll HTTP/HTTPS endpoints with status rules, regex matching, `jsonPath` extraction, and change detection (`triggerOnChange`).
- **`port_watch`**: Watch local or remote TCP ports becoming `open` (service ready) or `closed` (service down).
- **`pid`**: Wake immediately when a local process exits.
- **`log_pattern`**: Incremental tail regex matching on log files (supports `%TEMP%`, `$VAR`, `~/` expansion).
- **`file_watch`**: Trigger when an artifact file is created, modified, or removed.
- **`stall_detect`**: Detect stalled logs with no byte growth over a configured threshold.
- **`command`**: Low-frequency command probe with timeout and minimum-interval guardrails.
- **Zero-port Local Signal Inbox**: External scripts simply drop a JSON file into `~/.dsh/dsh-wakeup/inbox/<taskId>.<token>.json` for millisecond wakeups — **no anonymous HTTP routes required** (all HTTP endpoints use host-authenticated `auth: 'required'`).

### 3. Two-Way Phone Lockscreen Remote Control & 9 Push Channels
- **`ntfy` zero-config QR subscribe + two-way Action Buttons**: Locally generates a high-entropy topic and ISO/IEC 18004 SVG QR code (no third-party QR API). When a task needs approval (`needs_human`) or trips, phone lockscreen notifications include HMAC-signed **Continue Now / Snooze 30m / Pause** buttons backed by a signed SSE reply topic — zero self-hosted server required.
- **9 channels with per-provider profile isolation**: `ntfy`, WeChat WxPusher, Telegram Bot, Feishu (with HMAC sign), DingTalk (with sign), WeCom, Bark (iOS), PushPlus, and custom JSON Webhook. Switching providers preserves each channel's own credentials cleanly.

### 4. Interactive Sidebar Watchtower & Unobtrusive UX
- **Right-sidebar panel**: Live countdowns, compact stats bar (Active / Pending Deps / Completed / Probe Hits), 7 quick templates (including GitHub Actions CI & TCP Port), inline task editor, progress bar with live ETA, pure SVG metric sparklines, and one-click Markdown report export.
- **Bilingual UI (zh / en)**: Automatically follows the DeepSeek Harness interface language.
- **Header countdown capsule**: Highlights during the final 15 seconds (click to snooze `+10m`) and auto-defers 30 seconds while you are typing in the composer.
- **Clean composer delivery**: Defers while the session is busy and wakes via `agent.steer` / `agent.inject` without cluttering the composer queue bar; falls back to `typertGateway` for cold sessions.

### 5. Safety Guardrails & Unattended Reliability
- **Autonomy levels**: `observe_only`, `auto_recover`, and `full_auto` boundaries injected into every wakeup event.
- **Anti-spin & circuit breaker**: Zero-progress fingerprint detection, max wakeup budget, minimum interval debounce, consecutive-error circuit breaker, OS keep-awake lock (allows display sleep), and overnight Quiet Hours.

---

## Requirements

- DeepSeek Harness (`@deepseek-ai/dsh`) `>= 0.2.1-rc.1` (verified on `0.3.0-rc.5`)
- Node.js `>= 22`

---

## Installation

### Option 1: Install via dshmarket or npm

```bash
dsh plugin --profile desktop add dsh-wakeup
# or for web profile:
dsh plugin --profile web add dsh-wakeup
```

### Option 2: Install from GitHub Releases

Download `dsh-wakeup-0.6.0.tgz` from [Releases](https://github.com/LeafRider058/dsh-wakeup/releases):

```bash
dsh plugin --profile desktop add /path/to/dsh-wakeup-0.6.0.tgz
```

### Option 3: Build from Source

```bash
git clone https://github.com/LeafRider058/dsh-wakeup.git
cd dsh-wakeup
npm install
npm run build
dsh plugin --profile desktop add "link:$(pwd)"
```

Restart DeepSeek Harness after installing.

---

## Quick Usage

### 1. Ask AI Directly
The plugin registers 5 model tools (`wakeup_schedule`, `wakeup_list`, `wakeup_update`, `wakeup_complete`, `wakeup_cancel`) and a built-in `SKILL.md`:
- "Watch my build process PID 12345 and check back in 10 minutes, or wake immediately if the process exits or `ERROR` appears in `build.log`."
- "Poll `https://api.github.com/repos/owner/repo/actions/runs?per_page=1` until `workflow_runs.0.status` is `completed`, then summarize the result."
- "Schedule a follow-up deployment task that depends on task `wk_abc123` succeeding."

### 2. Slash Commands

```text
/wakeup list [--all]       List active (or all) wakeup tasks
/wakeup now <taskId>       Trigger a task immediately
/wakeup pause [id|all]     Pause one or all tasks
/wakeup resume [id|all]    Resume paused/missed/tripped tasks
/wakeup cancel <taskId>    Cancel a task
/wakeup clear              Clear archived terminal tasks
```

### 3. Zero-Port Local Signal Trigger from External Scripts
Copy the task's signal command from the sidebar panel, or write a JSON file directly:

```bash
printf '{"summary":"Batch job finished","metrics":{"processed":10000}}' \
  > "$HOME/.dsh/dsh-wakeup/inbox/<taskId>.<token>.json"
```

### 4. Zero-Config Phone Push & Lockscreen Remote Control (`ntfy`)
1. Open **Settings -> Long-Task Watchtower -> Multi-Channel Push**.
2. Enable push with **`ntfy`** selected and click **Generate Scan-to-Subscribe QR**.
3. Scan the locally rendered QR code with the free open-source **ntfy** app (iOS / Android, no account needed).
4. Keep **Lockscreen remote action buttons** enabled to approve, snooze, or pause tasks straight from phone notifications.

---

## Privacy & Security

- **100% local state**: Persisted atomically under `~/.dsh/dsh-wakeup/`.
- **Host-authenticated HTTP routes**: Every HTTP route uses `auth: 'required'`; external scripts use the zero-port local signal inbox with constant-time token verification.
- **Local QR rendering & signed remote commands**: QR codes are encoded locally in SVG; `ntfy` remote buttons are authenticated with HMAC-SHA256 signatures.

## License

[MIT](./LICENSE)

# AGY Quota Trigger

A Windows sidecar for Google Antigravity that watches Gemini quota and sends a single `hello` to start an idle five-hour window.

**启用后会自动发送真实请求，消耗 Gemini 订阅额度。** 想先查看状态，可以先运行下方的查询命令。

## 工作原理

Windows 上的 Antigravity 插件。桌面端通过 [Sidecar](https://antigravity.google/docs/sidecars/) 管理后台进程。插件每分钟读取一次 Gemini 额度。连续两次读到 5 小时额度为 100%，同时重置时间已过或随采样向后移动，才用 Gemini 4 Hydrogen Low 在独立的 CLI 会话发送一条 `hello`。检测到计时中、额度耗尽或状态未知时，继续轮询。

插件以当前 Windows 会话中的 Antigravity 桌面主进程为准，发送前再次检查。关闭窗口后驻留后台时继续检测，完全退出后停止检测。每轮查询耗时计入一分钟，状态稳定时约每五分钟记录一次心跳。休眠或查询中断后重新采样。发送使用订阅额度，并在该次 CLI 会话关闭 AI 积分抵扣。请使用与桌面端相同的 Google 账号登录 CLI。

发送前在本地保存记录，重启后继续生效。即使剩余比例仍为 100%，连续两次观察到相同的未来重置时间且倒计时已推进，也能确认窗口。到期后重新确认空闲。若发送超时或结果仍待确认，插件继续查询，默认保护期为五小时两分钟。仅在明确的进程启动失败时自动重试，每轮总计最多三次。

若服务端把上次已确认的重置时间按整五小时顺延，插件会核对连续两次采样。两次均显示五小时额度为 100%、周额度可用，且重置时间保持一致时，也会尝试触发一次。该判断依赖本机保存的上一轮记录。

## 安装与使用

需要 Windows、Node.js 22.18+、Antigravity 桌面端和已登录的 `agy` CLI。CLI 1.5.22+ 使用 `agy usage --json`，已验证的 1.5.5 使用 `agy -p /usage --output-format json`。在 PowerShell 中运行以下命令。

```powershell
git clone https://github.com/ZLY123-123/agy-quota-trigger.git
cd agy-quota-trigger

# 只查询当前额度状态
node quota-plugin/sidecars/watcher/watcher.mjs --check

# 安装并启用
node scripts/quota-timer.mjs enable

# 暂停自动检测和发送
node scripts/quota-timer.mjs disable
```

Antigravity 打开后可在 Automations 查看 Sidecar。安装后如列表尚未显示，重新打开 Antigravity。运行日志在 `%USERPROFILE%\.gemini\antigravity\sidecar_data\agy-quota-timer\watcher\logs`。

## 更新与排查

安装过旧版本的用户可以在仓库目录运行 `git pull --ff-only`，再运行一次启用命令，并重启 Antigravity。为沿用已有设置和发送记录，插件内部 ID 保留为 `agy-quota-timer`。

在日志中查找 `Hello sent` 可确认 CLI 已返回成功，`window confirmed` 表示插件已从额度报告确认计时。日志里的 `Z` 表示 UTC 时间。若出现 `Please sign in`，请在终端运行 `agy` 完成登录。

## 测试

在仓库根目录执行 `node --test`。测试使用临时目录、模拟时钟和模拟发送器，覆盖后台驻留、重启、超时、重复发送保护与跨窗口恢复。

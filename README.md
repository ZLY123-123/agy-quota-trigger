# AGY Quota Trigger

A Windows quota monitor for the Antigravity CLI. Run it at sign-in or as an Antigravity desktop sidecar.

**启用后会自动发送真实请求，消耗 Gemini 订阅额度。** 想先查看状态，可以先运行下方的查询命令。

## 工作原理

根据服务端返回的重置时间，通过 AGY CLI 动态查询 Gemini 额度。连续两次读到 5 小时额度为 100%，同时重置时间已过或随采样向后移动时，用 Gemini 4 Hydrogen Low 在独立的 CLI 会话发送一条 `hello`。服务端决定实际重置时间。

| 状态 | 下次查询 |
| --- | --- |
| 距重置超过 60 分钟 | 30 分钟后 |
| 距重置超过 10 分钟，最多 60 分钟 | 10 分钟后 |
| 距重置 10 分钟以内 | 2 分钟后 |
| 到达间隔切换点或重置时间 | 提前到该时间查询 |
| 需要确认空闲或刚刚发送 | 约 1 分钟后 |
| 连续收到限流提示 | 依次等待 5、10、20、30 分钟，之后每次等待 30 分钟 |

状态窗口显示「最近心跳」与「下次查询」。等待期间每分钟更新本地心跳，窗口从本地文件刷新。限流等待优先于重置时间，重启后继续生效。

关机或断电期间检测暂停。恢复供电并登录 Windows 后，独立后台会重新查询当前窗口，跳过已结束的窗口。休眠唤醒后按当前时间重新判断。若发送途中断电导致结果待确认，保留本地保护记录，优先避免重复发送，可能跳过当次尝试。

- **独立后台**通过 Windows 任务计划程序在当前用户登录时启动托盘程序，由它运行 Node.js 检测进程。退出 AGY 桌面端或关闭状态窗口后继续检测。计划任务注册权限受限时，安装器改用当前用户的启动文件夹。电脑休眠期间暂停，唤醒后恢复采样。
- **桌面插件**由 Antigravity [Sidecar](https://antigravity.google/docs/sidecars/) 管理。主进程驻留后台时继续检测，完全退出后停止。

两种模式共用同一用户的运行锁和发送记录，切换时原模式让出检测权。发送使用订阅额度，并在该次 CLI 会话关闭 AI 积分抵扣。请确认 CLI 登录的是目标账号。

发送前在本地保存记录，重启后继续生效。即使剩余比例仍为 100%，连续两次观察到相同的未来重置时间且倒计时已推进，也能确认窗口。到期后重新确认空闲。若发送超时或结果仍待确认，插件继续查询，默认保护期为五小时两分钟。仅在明确的进程启动失败时自动重试，每轮总计最多三次。

若服务端把上次已确认的重置时间按整五小时顺延，插件会核对连续两次采样。两次均显示五小时额度为 100%、周额度可用，且重置时间保持一致时，也会尝试触发一次。该判断依赖本机保存的上一轮记录。

## 安装与使用

需要 Windows、Node.js 22.18+ 和已登录的 `agy` CLI。桌面插件模式另需 Antigravity 桌面端。在 PowerShell 中运行以下命令。

```powershell
git clone https://github.com/ZLY123-123/agy-quota-trigger.git
cd agy-quota-trigger

# 只查询当前额度状态
node quota-plugin/sidecars/watcher/watcher.mjs --check

# 开启独立后台及登录自启，立即启动
node scripts/quota-timer.mjs background

# 查看最近心跳、额度、重置时间、发送状态和自启状态
node scripts/quota-timer.mjs status

# 可选：切回桌面插件，同时移除独立自启
node scripts/quota-timer.mjs enable

# 暂停自动检测和发送
node scripts/quota-timer.mjs disable
```

以上命令按需选择。安装器用 Windows 自带的 .NET Framework 4.x C# 编译器将 `scripts/QuotaTray.cs` 编译到 `%LOCALAPPDATA%\AGY Quota Trigger`。双击托盘图标或桌面 **AGY Quota Trigger Status** 查看状态，每 5 秒刷新本机快照。关闭状态窗口后后台继续运行。右键托盘图标可打开日志目录，或选择「退出后台」结束本次运行。下次登录会自动启动。长期暂停请使用 `disable`。桌面插件模式可在 Automations 查看 Sidecar。

本地日志位于 `%USERPROFILE%\.gemini\antigravity\sidecar_data\agy-quota-timer\watcher\logs`。独立后台写入 `background.log`，桌面插件写入 `sidecar.log`。请在分享日志前核对 CLI 报错中的个人信息。

## 更新与排查

更新时在仓库目录运行 `git pull --ff-only`，再执行所选模式的启用命令。若旧版桌面插件持续占用运行锁，完全退出一次 AGY 桌面端，独立后台将自动重试。插件内部 ID 保留为 `agy-quota-timer`。

在日志中查找 `Hello sent` 可确认 CLI 已返回成功，`window confirmed` 表示插件已从额度报告确认计时。日志里的 `Z` 表示 UTC 时间。若出现 `Please sign in`，请在终端运行 `agy` 完成登录。

## 测试

在仓库根目录执行 `node --test`。测试使用临时目录、模拟时钟和模拟发送器，覆盖后台驻留、重启、超时、重复发送保护与跨窗口恢复。

param([ValidateSet('install','start','remove','status')]$Action, [string]$Node, [string]$Worker)
$ErrorActionPreference = 'Stop'
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$name = 'AGY Quota Trigger ' + $identity.User.Value
$shortcut = Join-Path ([Environment]::GetFolderPath('Startup')) 'AGY Quota Trigger.lnk'
$dashboard = Join-Path ([Environment]::GetFolderPath('DesktopDirectory')) 'AGY Quota Trigger Status.lnk'
$arguments = '"' + $Node + '" "' + $Worker + '"'
$task = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
function Set-QuotaShortcut($file, $target, $params) {
    $link = (New-Object -ComObject WScript.Shell).CreateShortcut($file)
    $link.TargetPath = $target
    $link.Arguments = $params
    $link.WorkingDirectory = Split-Path $Worker
    $link.Save()
}
if ($Action -eq 'status') {
    if ($task) { "Task Scheduler: $($task.State) / AGY Quota Trigger" }
    elseif (Test-Path -LiteralPath $shortcut) { 'Startup folder: enabled' }
    else { 'Background autostart: off' }
} elseif ($Action -eq 'remove') {
    if ($task) { Unregister-ScheduledTask -TaskName $name -Confirm:$false }
    if (Test-Path -LiteralPath $shortcut) { Remove-Item -LiteralPath $shortcut }
} elseif ($Action -eq 'start') {
    if ($task) { Start-ScheduledTask -TaskName $name }
    elseif (Test-Path -LiteralPath $shortcut) {
        Invoke-Item -LiteralPath $shortcut
    } else { throw 'Install background mode first.' }
} else {
    $source = Join-Path $PSScriptRoot 'QuotaTray.cs'
    $dir = Join-Path $env:LOCALAPPDATA 'AGY Quota Trigger'
    New-Item -ItemType Directory -Force -Path $dir | Out-Null
    $hash = [Security.Cryptography.SHA256]::Create()
    try { $id = [BitConverter]::ToString($hash.ComputeHash([IO.File]::ReadAllBytes($source))).Replace('-','').Substring(0,12) }
    finally { $hash.Dispose() }
    $tray = Join-Path $dir ('QuotaTray-' + $id + '.exe')
    if (!(Test-Path -LiteralPath $tray)) {
        $compiler = Join-Path $env:SystemRoot 'Microsoft.NET\Framework\v4.0.30319\csc.exe'
        & $compiler /nologo /target:winexe /codepage:65001 /r:System.Windows.Forms.dll /r:System.Drawing.dll "/out:$tray" $source
        if ($LASTEXITCODE) { throw 'Tray compilation failed' }
    }
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User $identity.Name
    $job = New-ScheduledTaskAction -Execute $tray -Argument $arguments -WorkingDirectory (Split-Path $Worker)
    $principal = New-ScheduledTaskPrincipal -UserId $identity.Name -LogonType Interactive -RunLevel Limited
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -RestartCount 5 -RestartInterval (New-TimeSpan -Minutes 1) -StartWhenAvailable
    try {
        Register-ScheduledTask -TaskName $name -Action $job -Principal $principal -Trigger $trigger -Settings $settings -Force | Out-Null
        if (Test-Path -LiteralPath $shortcut) { Remove-Item -LiteralPath $shortcut }
        'Task Scheduler: enabled'
    } catch {
        if ($task -or ($_.Exception.HResult -ne -2147024891 -and $_.FullyQualifiedErrorId -notmatch '80070005|AccessDenied|PermissionDenied')) { throw }
        Set-QuotaShortcut $shortcut $tray $arguments
        'Task Scheduler access denied. Using current-user Startup folder.'
    }
    Set-QuotaShortcut $dashboard $tray ($arguments + ' --status')
}

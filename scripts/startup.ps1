param([ValidateSet('install','start','remove','status')]$Action, [string]$Node, [string]$Worker)
$ErrorActionPreference = 'Stop'
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$name = 'AGY Quota Trigger ' + $identity.User.Value
$shortcut = Join-Path ([Environment]::GetFolderPath('Startup')) 'AGY Quota Trigger.lnk'
$dashboard = Join-Path ([Environment]::GetFolderPath('DesktopDirectory')) 'AGY Quota Trigger Status.lnk'
$arguments = '"' + $Worker + '" --run'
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
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User $identity.Name
    $job = New-ScheduledTaskAction -Execute $Node -Argument $arguments -WorkingDirectory (Split-Path $Worker)
    $principal = New-ScheduledTaskPrincipal -UserId $identity.Name -LogonType Interactive -RunLevel Limited
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -RestartCount 5 -RestartInterval (New-TimeSpan -Minutes 1) -StartWhenAvailable
    try {
        Register-ScheduledTask -TaskName $name -Action $job -Principal $principal -Trigger $trigger -Settings $settings -Force | Out-Null
        if (Test-Path -LiteralPath $shortcut) { Remove-Item -LiteralPath $shortcut }
        'Task Scheduler: enabled'
    } catch {
        if ($task -or ($_.Exception.HResult -ne -2147024891 -and $_.FullyQualifiedErrorId -notmatch '80070005|AccessDenied|PermissionDenied')) { throw }
        Set-QuotaShortcut $shortcut $Node $arguments
        'Task Scheduler access denied. Using current-user Startup folder.'
    }
    Set-QuotaShortcut $dashboard $Node ('"' + $Worker + '" --live')
}

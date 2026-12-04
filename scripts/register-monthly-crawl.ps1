#Requires -Version 5.1
<#
.SYNOPSIS
    Register the monthly Sidera crawl with Windows Task Scheduler.

.DESCRIPTION
    Creates (or replaces) a task that runs scripts\monthly-crawl.ps1 on the
    first day of every month.  Run this once; after that Task Scheduler owns
    the schedule.

    The task is registered from XML rather than through New-ScheduledTaskTrigger
    because PowerShell 5.1 has no monthly trigger cmdlet, and the obvious
    schtasks shortcut is a trap:

        schtasks /SC MONTHLY /D 1        # <-- WRONG: January only, once a year

    With no /M switch, schtasks defaults the month list to January.  The task
    looks monthly, passes a casual query, and silently fires once a year.  The
    XML below spells out all twelve months explicitly, and the script reads the
    registered task back afterwards to prove the months are all there.

    No elevation is needed: the task is created for the current user.

.PARAMETER At
    Time of day to start, "HH:mm".  Default 03:00 - quiet hour, and a full
    crawl (~8 h) still finishes the same day.

.PARAMETER MinTopicRepos
    Topic cutoff passed through to the crawl script.  Default 30.

.PARAMETER Unregister
    Remove the task instead of creating it.

.EXAMPLE
    .\scripts\register-monthly-crawl.ps1

.EXAMPLE
    .\scripts\register-monthly-crawl.ps1 -At 02:30 -MinTopicRepos 50

.EXAMPLE
    .\scripts\register-monthly-crawl.ps1 -Unregister

.NOTES
    Inspect:   Get-ScheduledTask -TaskName 'Sidera monthly crawl' | Format-List
    Run now:   Start-ScheduledTask -TaskName 'Sidera monthly crawl'
    History:   Get-ScheduledTaskInfo -TaskName 'Sidera monthly crawl'
    Logs:      data\logs\crawl-*.log
#>
[CmdletBinding()]
param(
    [string] $TaskName = 'Sidera monthly crawl',
    [string] $At = '03:00',
    [int] $MinTopicRepos = 30,
    [switch] $Unregister
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path -Parent $PSScriptRoot
$crawlScript = Join-Path $PSScriptRoot 'monthly-crawl.ps1'

if ($Unregister) {
    $existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if (-not $existing) {
        Write-Host "Task '$TaskName' is not registered; nothing to remove."
        return
    }
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    Write-Host "Removed scheduled task '$TaskName'."
    return
}

if (-not (Test-Path $crawlScript)) {
    throw "Crawl script not found: $crawlScript"
}

# Validate the time here so a typo fails with a clear message, not a
# Task Scheduler HRESULT.
if ($At -notmatch '^\d{1,2}:\d{2}$') {
    throw "-At must look like 'HH:mm' (got '$At')."
}
$parts = $At.Split(':')
$hour = [int]$parts[0]
$minute = [int]$parts[1]
if ($hour -gt 23 -or $minute -gt 59) {
    throw "-At '$At' is not a valid time of day."
}
$startTime = (Get-Date).Date.AddHours($hour).AddMinutes($minute)

# PowerShell, not cmd: the crawl script is a .ps1 and needs -ExecutionPolicy
# Bypass to run unattended.
$arguments = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "{0}" -MinTopicRepos {1}' -f $crawlScript, $MinTopicRepos

$xml = @"
<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>Collect GitHub repositories and rebuild the Sidera graph payload on the first day of every month.</Description>
  </RegistrationInfo>
  <Triggers>
    <CalendarTrigger>
      <StartBoundary>$($startTime.ToString('yyyy-MM-ddTHH:mm:ss'))</StartBoundary>
      <Enabled>true</Enabled>
      <ScheduleByMonth>
        <DaysOfMonth><Day>1</Day></DaysOfMonth>
        <Months>
          <January /><February /><March /><April /><May /><June />
          <July /><August /><September /><October /><November /><December />
        </Months>
      </ScheduleByMonth>
    </CalendarTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>$env:USERDOMAIN\$env:USERNAME</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <IdleSettings><StopOnIdleEnd>false</StopOnIdleEnd><RestartOnIdle>false</RestartOnIdle></IdleSettings>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <WakeToRun>false</WakeToRun>
    <ExecutionTimeLimit>PT12H</ExecutionTimeLimit>
    <Priority>7</Priority>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>powershell.exe</Command>
      <Arguments>$([System.Security.SecurityElement]::Escape($arguments))</Arguments>
      <WorkingDirectory>$([System.Security.SecurityElement]::Escape($repoRoot))</WorkingDirectory>
    </Exec>
  </Actions>
</Task>
"@

$xmlPath = Join-Path $env:TEMP "sidera-monthly-$([guid]::NewGuid().ToString('N')).xml"
# schtasks requires the XML file to be UTF-16 with a BOM.
[System.IO.File]::WriteAllText($xmlPath, $xml, (New-Object System.Text.UnicodeEncoding($false, $true)))

try {
    $existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if ($existing) {
        Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
        Write-Host "Replacing existing task '$TaskName'."
    }

    $output = schtasks /Create /TN $TaskName /XML $xmlPath /F 2>&1
    if ($LASTEXITCODE -ne 0) {
        throw "schtasks failed (exit $LASTEXITCODE): $output"
    }
}
finally {
    Remove-Item $xmlPath -Force -ErrorAction SilentlyContinue
}

# Read the task back and confirm it really covers all twelve months.  This is
# the check that catches the /SC MONTHLY January-only trap.
$registered = Get-ScheduledTask -TaskName $TaskName
$xmlNow = [xml](schtasks /Query /TN $TaskName /XML 2>&1 | Out-String)
$months = $xmlNow.Task.Triggers.CalendarTrigger.ScheduleByMonth.Months.ChildNodes.Count
$days = $xmlNow.Task.Triggers.CalendarTrigger.ScheduleByMonth.DaysOfMonth.Day
if ($months -ne 12 -or $days -ne 1) {
    throw "Verification failed: registered trigger has $months month(s) and day-of-month '$days' (expected 12 months, day 1)."
}

Write-Host ""
Write-Host "Registered '$TaskName'." -ForegroundColor Green
Write-Host "  schedule : day 1 of every month at $At  ($months months, day $days)"
Write-Host "  command  : powershell.exe -File `"$crawlScript`" -MinTopicRepos $MinTopicRepos"
Write-Host "  workdir  : $repoRoot"
Write-Host "  logs     : data\logs\crawl-*.log"
Write-Host ""
Write-Host "Next run : $((Get-ScheduledTaskInfo -TaskName $TaskName).NextRunTime)"
Write-Host "Run now  : Start-ScheduledTask -TaskName '$TaskName'"

#Requires -Version 7.0
<#
.SYNOPSIS
  Runs on the VCC server. Deletes the backup chains of retired PCHC servers once every restore
  point in the chain is past its immutability date. Approved by Andy 2026-12-22.

  Only the seven chains below are ever considered, by exact ID AND exact name. A chain is skipped
  (and reported) if it is not what was reviewed: different name, more restore points than reviewed,
  or a backup newer than the last one reviewed (= the server came back into service).
  Nothing is touched directly in Wasabi; Veeam does the deletion and still enforces its own locks.

  -DryRun reports what would happen: no deletion, no e-mail, no change to the task.
#>
[CmdletBinding()]
param([switch]$DryRun)
$ErrorActionPreference = 'Stop'
$root = 'C:\ProgramData\Axus\BackupCleanup'
$log = Join-Path $root 'cleanup.log'
$taskPath = '\Axus\'; $taskName = 'RetiredBackupCleanup'

$chains = @(
    @{ Id = '8d727f85-35e1-4b26-8368-aa534c0a30c6'; Name = 'B-PCHC-WIN-ENT-SRV-WKY-SUN-1AM_PCHC-EXCHHYBRID'; Points = 17; Last = '2026-03-01' }
    @{ Id = '8bf50c1a-1715-4809-87f1-af8cd2de3c27'; Name = 'P-PCHC-WIN-ENT-SRV-WKY-SAT-1AM_PCHC-EXCHHYBRID'; Points = 17; Last = '2026-03-01' }
    @{ Id = '15741a18-3ece-4165-9ad0-ed4b71a8d625'; Name = 'B-PCHC-WIN-ENT-SRV-WKY-SUN-12AM_pchc-dap'; Points = 22; Last = '2026-04-12' }
    @{ Id = '24c34969-91b7-4b6f-9494-be7766f62ad0'; Name = 'P-PCHC-WIN-ENT-SRV-WKY-SAT-12AM_pchc-dap'; Points = 21; Last = '2026-04-12' }
    @{ Id = '66152249-b83a-4fbf-884f-05bcd15a23a5'; Name = 'B-PCHC-WIN-ENT-SRV-WKY-MON-1AM_PCHC-CMS01'; Points = 21; Last = '2026-04-06' }
    @{ Id = 'c7c11f13-205c-4fb6-b987-b88d51034586'; Name = 'P-PCHC-WIN-ENT-SRV-DLY-ALL-9PM_PCHC-CMS01'; Points = 29; Last = '2026-04-06' }
    @{ Id = '16b00b77-450e-4d1e-9b6d-6b832d6ac685'; Name = 'B-PCHC-WIN-ENT-SRV-WKY-SUN-3AM_PCHC-Print'; Points = 20; Last = '2026-06-28' }
)

function Log([string]$m) {
    $l = '{0} {1}{2}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $(if ($DryRun) { '[DRYRUN] ' }), $m
    Add-Content -Path $log -Value $l -Encoding UTF8; $l
}
function Notify([string]$subject, [string]$body, [string]$severity) {
    if ($DryRun) { return }
    Import-Module 'C:\ProgramData\Axus\CertRenewal\bin\AxusCertRenewal.psm1'
    $ok = Send-CRNotification -Subject $subject -Body $body -Severity $severity -Config (Get-CRConfig)
    Log "notification sent=$ok : $subject"
}

try {
    Import-Module Veeam.Backup.PowerShell -WarningAction SilentlyContinue
    $all = @([Veeam.Backup.Core.CBackup]::GetAll())
    # An empty answer means Veeam could not be read, not that everything is gone.
    if ($all.Count -eq 0) { throw 'Veeam returned no backups at all; stopping.' }
    $now = [datetime]::UtcNow
    $events = @(); $problem = $false; $gone = 0

    foreach ($c in $chains) {
        $b = @($all | Where-Object { "$($_.Id)" -eq $c.Id })
        if ($b.Count -eq 0) { $gone++; Log "GONE    $($c.Name)"; continue }
        $b = $b[0]
        $s = @($b.GetAllStorages())
        $newest = $s | ForEach-Object { $_.CreationTime } | Sort-Object | Select-Object -Last 1
        $why = if ($b.Name -ne $c.Name) { "name is now '$($b.Name)'" }
        elseif ($s.Count -eq 0) { 'no restore points could be read' }
        elseif ($s.Count -gt $c.Points) { "has $($s.Count) restore points, reviewed $($c.Points)" }
        elseif ($newest -ge ([datetime]$c.Last).AddDays(2)) { "has a newer backup from $newest" }
        if ($why) { $problem = $true; $events += Log "SKIPPED $($c.Name): $why"; continue }

        $lock = $s | Where-Object { $_.ImmutableTillUtc } | ForEach-Object { [datetime]$_.ImmutableTillUtc } | Sort-Object | Select-Object -Last 1
        if ($lock -and $lock -gt $now) { Log "WAITING $($c.Name): $($s.Count) points, locked until $($lock.ToString('yyyy-MM-dd HH:mm')) UTC"; continue }
        if ($DryRun) { Log "WOULD DELETE $($c.Name): $($s.Count) points"; continue }

        try {
            Remove-VBRBackup -Backup $b -FromDisk -IncludeGFS -Confirm:$false | Out-Null
        } catch { Log "Veeam error on $($c.Name): $($_.Exception.Message)" }
        $left = @([Veeam.Backup.Core.CBackup]::GetAll() | Where-Object { "$($_.Id)" -eq $c.Id })
        if ($left.Count -eq 0) { $gone++; $events += Log "DELETED $($c.Name): $($s.Count) points" }
        else { $problem = $true; $events += Log "FAILED  $($c.Name): still present after deletion, see Veeam History" }
    }

    if ($gone -eq $chains.Count) {
        $events += Log 'All retired PCHC chains are gone. Task disabled.'
        if (-not $DryRun) { Disable-ScheduledTask -TaskPath $taskPath -TaskName $taskName | Out-Null }
    }
    if ($events.Count) {
        Notify "PCHC retired backup cleanup$(if ($problem) { ': needs attention' })" ($events -join "`r`n") $(if ($problem) { 'Warning' } else { 'Information' })
    }
} catch {
    Log "ERROR $($_.Exception.Message)"
    Notify 'PCHC retired backup cleanup: ERROR' "$($_.Exception.Message)" 'Error'
    exit 1
}

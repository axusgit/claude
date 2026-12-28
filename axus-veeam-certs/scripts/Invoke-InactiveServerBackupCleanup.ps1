#Requires -Version 7.0
<#
.SYNOPSIS
  Runs daily on the VCC server. Finds backup sets of servers that are no longer active, e-mails the
  list, and deletes ONLY sets Andy has approved (approved.json), once every immutability lock ended.

  Active server = at least one backup set for that server has a restore point newer than -InactiveDays.
  A missing agent looks the same as a retired server (PCHC-MIPACS01, Nov-Dec 2026), so finding a set
  never deletes it. Approved sets are matched by exact ID, name, point count and newest date, and are
  skipped if the server is active again. Veeam does the deletion; Wasabi is never touched directly.

  approved.json: [ { "Id": "<guid>", "Name": "...", "Points": 36, "Last": "2025-11-30" } ]
  -DryRun: no deletion, no e-mail, no state change.
#>
[CmdletBinding()]
param([switch]$DryRun, [int]$InactiveDays = 90, [string]$ApprovedPath = 'C:\ProgramData\Axus\BackupCleanup\approved.json')
$ErrorActionPreference = 'Stop'
$root = 'C:\ProgramData\Axus\BackupCleanup'
$log = Join-Path $root 'inactive.log'
$statePath = Join-Path $root 'inactive-reported.json'
# Already handled by the RetiredBackupCleanup task (approved 2026-12-22).
$otherTask = Join-Path $root 'Invoke-RetiredBackupCleanup.ps1'

function Log([string]$m) {
    $l = '{0} {1}{2}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $(if ($DryRun) { '[DRYRUN] ' }), $m
    Add-Content -Path $log -Value $l -Encoding UTF8; $l
}
function Get-NotifyConfig([string[]]$to) {
    $cfg = Get-CRConfig
    if ($to) { if ($cfg -is [System.Collections.IDictionary]) { $cfg = $cfg.Clone(); $cfg['NotifyTo'] = $to } else { $cfg = $cfg | Select-Object *; $cfg.NotifyTo = $to } }
    $cfg
}
function Notify([string]$subject, [string]$body, [string]$severity, [string[]]$to) {
    if ($DryRun) { return }
    Import-Module 'C:\ProgramData\Axus\CertRenewal\bin\AxusCertRenewal.psm1'
    $ok = Send-CRNotification -Subject $subject -Body $body -Severity $severity -Config (Get-NotifyConfig $to)
    Log "notification sent=$ok : $subject"
    if (-not $ok) { throw "notification failed: $subject" }
}

try {
    Import-Module Veeam.Backup.PowerShell -WarningAction SilentlyContinue
    $repo = @{}; Get-VBRBackupRepository | ForEach-Object { $repo["$($_.Id)"] = $_.Name }
    $sets = @([Veeam.Backup.Core.CBackup]::GetAll() | ForEach-Object {
        $s = @($_.GetAllStorages())
        [pscustomobject]@{
            Backup = $_; Id = "$($_.Id)"; Name = $_.Name; Server = ($_.Name -split '_')[-1].ToUpperInvariant()
            Repo = $repo["$($_.RepositoryId)"]; Points = $s.Count
            Newest = $s | ForEach-Object { $_.CreationTime } | Sort-Object | Select-Object -Last 1
            GB = [math]::Round(($s | ForEach-Object { $_.Stats.BackupSize } | Measure-Object -Sum).Sum / 1GB)
            Lock = $s | Where-Object { $_.ImmutableTillUtc } | ForEach-Object { [datetime]$_.ImmutableTillUtc } | Sort-Object | Select-Object -Last 1
        }
    })
    $now = Get-Date
    # No recent data anywhere means Veeam or the backups are broken, not that every server retired.
    if (@($sets | Where-Object { $_.Newest -gt $now.AddDays(-3) }).Count -lt 10) { throw 'Too few sets with recent data; stopping.' }
    $active = @($sets | Where-Object { $_.Newest -gt $now.AddDays(-$InactiveDays) } | ForEach-Object Server | Sort-Object -Unique)
    $handled = Get-Content $otherTask -Raw
    $found = @($sets | Where-Object { $_.Points -gt 0 -and $active -notcontains $_.Server -and -not $handled.Contains($_.Id) })
    $approved = @(); if (Test-Path $ApprovedPath) { $approved = @(Get-Content $ApprovedPath -Raw | ConvertFrom-Json) }
    $reported = @(); if (Test-Path $statePath) { $reported = @(Get-Content $statePath -Raw | ConvertFrom-Json) }
    Log "checked $($sets.Count) sets, $($active.Count) active servers, $($found.Count) inactive sets, $($approved.Count) approved"

    # Approved sets
    $events = @(); $problem = $false
    foreach ($a in $approved) {
        $b = @($sets | Where-Object Id -eq $a.Id)
        if ($b.Count -eq 0) { Log "GONE    $($a.Name)"; continue }
        $b = $b[0]
        $why = if ($b.Name -ne $a.Name) { "name is now '$($b.Name)'" }
        elseif ($active -contains $b.Server) { 'server is active again' }
        elseif ($b.Points -eq 0) { 'no restore points could be read' }
        elseif ($b.Points -gt $a.Points) { "has $($b.Points) restore points, approved $($a.Points)" }
        elseif ($b.Newest -ge ([datetime]$a.Last).AddDays(2)) { "has a newer backup from $($b.Newest)" }
        if ($why) { $line = Log "SKIPPED $($b.Name): $why"; $line; if ($reported -notcontains "skip:$($b.Id)") { $problem = $true; $events += $line; $reported += "skip:$($b.Id)" }; continue }
        if ($b.Lock -and $b.Lock -gt [datetime]::UtcNow) { Log "WAITING $($b.Name): locked until $($b.Lock.ToString('yyyy-MM-dd'))"; continue }
        if ($DryRun) { Log "WOULD DELETE $($b.Name): $($b.Points) points"; continue }
        try { Remove-VBRBackup -Backup $b.Backup -FromDisk -IncludeGFS -Confirm:$false | Out-Null }
        catch { Log "Veeam error on $($b.Name): $($_.Exception.Message)" }
        if (@([Veeam.Backup.Core.CBackup]::GetAll() | Where-Object { "$($_.Id)" -eq $b.Id }).Count -eq 0) { $line = Log "DELETED $($b.Name): $($b.Points) points, $($b.GB) GB"; $line; $events += $line }
        else { $line = Log "FAILED  $($b.Name): still present after deletion, see Veeam History"; $line; if ($reported -notcontains "fail:$($b.Id)") { $problem = $true; $events += $line; $reported += "fail:$($b.Id)" } }
    }

    # Newly found sets that nobody approved: report once
    $new = @($found | Where-Object { @($approved.Id) -notcontains $_.Id })
    $lines = @($new | Sort-Object Server | ForEach-Object {
        "$($_.Server): $($_.Name)`r`n   ID $($_.Id), $($_.Repo), $($_.Points) points, $($_.GB) GB, last backup $($_.Newest.ToString('yyyy-MM-dd')), locked until $(if ($_.Lock) { $_.Lock.ToString('yyyy-MM-dd') } else { 'not locked' })" })
    $lines | ForEach-Object { Log "FOUND   $_" }
    $unreported = @($new | Where-Object { $reported -notcontains $_.Id })
    if ($unreported.Count) {
        Notify "Veeam: $($new.Count) backup sets from inactive servers need your review" ("No backup for $InactiveDays days or more. Nothing was deleted. Approve a set only if the server is retired.`r`n`r`n" + ($lines -join "`r`n`r`n")) 'Warning'
        $reported += $unreported.Id
    }
    if ($events.Count) { Notify "Veeam inactive server cleanup$(if ($problem) { ': needs attention' })" ($events -join "`r`n") $(if ($problem) { 'Warning' } else { 'Information' }) }

    # One final mail to Andy when every approved set of a server, and any other set of it, is gone (asked 2026-12-27)
    if ($approved.Count) {
        $current = @([Veeam.Backup.Core.CBackup]::GetAll())
        if ($current.Count -lt 10) { throw 'Backup list came back too short; not confirming any removal.' }
        foreach ($g in ($approved | Group-Object { ($_.Name -split '_')[-1].ToUpperInvariant() })) {
            $left = @($current | Where-Object { $g.Group.Id -contains "$($_.Id)" -or ($_.Name -split '_')[-1] -eq $g.Name })
            if ($left.Count -or $reported -contains "gone:$($g.Name)") { continue }
            if ($DryRun) { Log "WOULD EMAIL $($g.Name) completely gone"; continue }
            Notify "$($g.Name) backups are completely gone" ("All approved backup sets of $($g.Name) are deleted and no other set for it is left on Veeam Cloud Connect:`r`n`r`n" + ($g.Group.Name -join "`r`n")) 'Information' 'acarr@axustechnologies.com'
            $reported += "gone:$($g.Name)"
        }
    }
    if (-not $DryRun) { ConvertTo-Json @($reported) | Set-Content $statePath -Encoding utf8 }
} catch {
    Log "ERROR $($_.Exception.Message)"
    try { Notify 'Veeam inactive server cleanup: ERROR' "$($_.Exception.Message)" 'Error' } catch { }
    exit 1
}

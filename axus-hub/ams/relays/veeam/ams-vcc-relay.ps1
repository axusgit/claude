# AMS Veeam Cloud Connect relay. Runs on axususeast2srv2 (VCC) as SYSTEM every
# 15 min under PowerShell 7 (the VBR 13 module needs pwsh 7).
# READ-ONLY: Get-* cmdlets only. Pushes raw tenant / repository / config-backup
# data to AMS. Token: C:\ProgramData\Axus\AMS\token.txt (SYSTEM + Administrators).
$ErrorActionPreference = 'Stop'
$AmsUrl = 'https://ams.axustechnologies.com/api/ingest/veeam-vcc'
$Dir = 'C:\ProgramData\Axus\AMS'
$Token = (Get-Content "$Dir\token.txt" -Raw).Trim()
$Log = "$Dir\vcc-relay.log"

function Send-Ams($obj) {
    $json = $obj | ConvertTo-Json -Depth 6 -Compress
    Invoke-RestMethod -Method Post -Uri $AmsUrl -Body ([Text.Encoding]::UTF8.GetBytes($json)) `
        -ContentType 'application/json' -Headers @{ Authorization = "Bearer $Token" } -TimeoutSec 60
}
function Iso($d) {
    if ($null -eq $d -or "$d" -eq '') { return $null }
    try { $t = [datetime]$d } catch { return $null }
    if ($t.Year -gt 1900) { $t.ToUniversalTime().ToString('o') } else { $null }
}

try {
    Import-Module Veeam.Backup.PowerShell -WarningAction SilentlyContinue
    $tenants = @(Get-VBRCloudTenant | ForEach-Object {
        [ordered]@{ name = $_.Name; enabled = [bool]$_.Enabled; lastActive = (Iso $_.LastActive); lastResult = "$($_.LastResult)" }
    })
    $repos = @(Get-VBRBackupRepository | ForEach-Object {
        $c = $_.GetContainer()
        [ordered]@{ name = $_.Name; type = "$($_.Type)"; free = [double]$c.CachedFreeSpace.InBytes; total = [double]$c.CachedTotalSpace.InBytes }
    })
    $cb = Get-VBRConfigurationBackupJob
    $payload = [ordered]@{
        now          = (Get-Date).ToUniversalTime().ToString('o')
        tenants      = $tenants
        repos        = $repos
        configBackup = [ordered]@{ lastResult = "$($cb.LastResult)"; lastRun = (Iso $cb.LastRun) }
    }
    $r = Send-Ams $payload
    "$(Get-Date -Format s) pushed tenants=$($tenants.Count) repos=$($repos.Count) -> items=$($r.items)" | Add-Content $Log
} catch {
    $msg = "$($_.Exception.Message)"
    "$(Get-Date -Format s) ERROR $msg" | Add-Content $Log
    try { Send-Ams @{ error = $msg } | Out-Null } catch { }
}
if ((Get-Item $Log -ErrorAction SilentlyContinue).Length -gt 1MB) { Get-Content $Log -Tail 500 | Set-Content $Log }

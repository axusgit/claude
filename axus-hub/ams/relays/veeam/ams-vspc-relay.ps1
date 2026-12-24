# AMS Veeam VSPC relay. Runs on axususeast2srv1 (VSPC) as SYSTEM every 15 min.
# READ-ONLY: GET calls to the VSPC REST API using the existing Axus CertRenewal
# module's API key. Pushes the raw data to AMS, which interprets it.
# Token: C:\ProgramData\Axus\AMS\token.txt (SYSTEM + Administrators only).
$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$AmsUrl = 'https://ams.axustechnologies.com/api/ingest/veeam-vspc'
$Dir = 'C:\ProgramData\Axus\AMS'
$Token = (Get-Content "$Dir\token.txt" -Raw).Trim()
$Log = "$Dir\vspc-relay.log"

function Send-Ams($obj) {
    $json = $obj | ConvertTo-Json -Depth 8 -Compress
    $bytes = [Text.Encoding]::UTF8.GetBytes($json)
    Invoke-RestMethod -Method Post -Uri $AmsUrl -Body $bytes -ContentType 'application/json' `
        -Headers @{ Authorization = "Bearer $Token" } -TimeoutSec 60
}

function Get-All($path) {
    $all = @(); $offset = 0
    do {
        $sep = if ($path.Contains('?')) { '&' } else { '?' }
        $r = Invoke-CRVspcApi -Method GET -Path "$path${sep}limit=500&offset=$offset" -Retries 2
        $page = @($r.data); $all += $page; $offset += $page.Count
    } while ($page.Count -eq 500)
    $all
}

try {
    Import-Module C:\ProgramData\Axus\CertRenewal\bin\AxusCertRenewal.psm1 -WarningAction SilentlyContinue
    $payload = [ordered]@{
        now       = (Get-Date).ToUniversalTime().ToString('o')
        companies = @(Get-All '/organizations/companies' | Select-Object instanceUid, name, status)
        jobs      = @(Get-All '/infrastructure/backupAgents/jobs')
        agents    = @(Get-All '/infrastructure/backupAgents' | Select-Object instanceUid, name, organizationUid, status, managementAgentStatus, versionStatus)
        alarms    = @(Get-All '/alarms/active')
        templates = @(Get-All '/alarms/templates' | Select-Object instanceUid, name)
    }
    $r = Send-Ams $payload
    "$(Get-Date -Format s) pushed jobs=$($payload.jobs.Count) agents=$($payload.agents.Count) alarms=$($payload.alarms.Count) -> items=$($r.items)" | Add-Content $Log
} catch {
    $msg = "$($_.Exception.Message)"
    "$(Get-Date -Format s) ERROR $msg" | Add-Content $Log
    try { Send-Ams @{ error = $msg } | Out-Null } catch { }
}
# Keep the log small.
if ((Get-Item $Log -ErrorAction SilentlyContinue).Length -gt 1MB) { Get-Content $Log -Tail 500 | Set-Content $Log }

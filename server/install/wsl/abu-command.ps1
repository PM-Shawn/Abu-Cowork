$ErrorActionPreference = 'Stop'
$Identity = [Security.Principal.WindowsIdentity]::GetCurrent()
if (-not [Security.Principal.WindowsPrincipal]::new($Identity).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw '请使用管理员 PowerShell 运行 abu'
}
$Exchange = Join-Path $PSScriptRoot 'exchange'
$Request = Join-Path $Exchange 'request.json'
$Response = Join-Path $Exchange 'replies\response.json'
$Lock = [IO.File]::Open((Join-Path $Exchange 'command.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
try {
    $Install = $args.Count -eq 1 -and $args[0] -eq '-Install'
    if (-not $Install) {
        @{ mode = 'command'; arguments = @($args | ForEach-Object { [string]$_ }) } |
            ConvertTo-Json -Compress | Set-Content -Encoding UTF8 $Request
    }
    $Elapsed = [Diagnostics.Stopwatch]::StartNew()
    while ((Get-ScheduledTask -TaskName 'AbuCommand').State -eq 'Running') {
        if ($Elapsed.Elapsed.TotalMinutes -ge 10) { throw '等待服务器命令完成超时' }
        Start-Sleep -Milliseconds 250
    }
    if (Test-Path $Response) { Remove-Item -LiteralPath $Response }
    Start-ScheduledTask -TaskName 'AbuCommand'
    while (-not (Test-Path $Response)) {
        if ($Elapsed.Elapsed.TotalMinutes -ge 10) { throw '等待服务器命令完成超时' }
        Start-Sleep -Milliseconds 250
    }
    $Result = Get-Content -Raw -Encoding UTF8 $Response | ConvertFrom-Json
    if ($Result.output) { Write-Output $Result.output }
    exit ([int]$Result.code)
} finally {
    $Lock.Dispose()
}

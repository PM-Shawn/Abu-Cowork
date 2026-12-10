$ErrorActionPreference = 'Stop'
$Exchange = Join-Path $PSScriptRoot 'exchange'
$Request = Get-Content -Raw -Encoding UTF8 (Join-Path $Exchange 'request.json') | ConvertFrom-Json
$Wsl = "$env:WINDIR\System32\wsl.exe"
$Utf8 = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = $Utf8
$env:WSL_UTF8 = '1'

function Invoke-Wsl([string[]] $Arguments) {
    & $Wsl @Arguments
    if ($LASTEXITCODE -ne 0) { throw "WSL 命令失败，退出码 $LASTEXITCODE" }
}

$Code = 1
$Output = ''
try {
    if ($Request.mode -eq 'install') {
        $Registry = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Lxss'
        $Distros = @()
        if (Test-Path $Registry) {
            $Distros = @(Get-ChildItem $Registry | Get-ItemProperty | Select-Object -ExpandProperty DistributionName)
        }
        if ('Abu' -notin $Distros) {
            [IO.File]::WriteAllLines((Join-Path $env:USERPROFILE '.wslconfig'), [string[]]$Request.wslconfig, $Utf8)
            Invoke-Wsl @('--import', 'Abu', $Request.distro, $Request.rootfs, '--version', '2')
            Invoke-Wsl @('-d', 'Abu', '--exec', 'sh', '-ec', "printf '%s\n' '[boot]' 'systemd=true' > /etc/wsl.conf")
            Invoke-Wsl @('--terminate', 'Abu')
        }
        $Installer = (Invoke-Wsl @('-d', 'Abu', '--exec', 'wslpath', '-a', $Request.installer)).Trim()
        $Source = $Installer.Substring(0, $Installer.LastIndexOf('/'))
        $Output = (Invoke-Wsl @('-d', 'Abu', '--exec', 'env', "ABU_INSTALL_SOURCE=$Source", 'sh', $Installer, '--host-checked', '--no-pair') | Out-String).TrimEnd()
        $Code = 0
    } elseif ($Request.mode -eq 'command') {
        $Arguments = [string[]]$Request.arguments
        $Output = (& $Wsl -d Abu --exec /usr/local/bin/abu @Arguments | Out-String).TrimEnd()
        $Code = $LASTEXITCODE
    } else {
        throw '未知的服务器命令'
    }
} finally {
    if ($Error.Count -gt 0 -and $Code -eq 1 -and -not $Output) { $Output = [string]$Error[0] }
    $Stage = Join-Path $Exchange 'replies\response.pending'
    @{ code = $Code; output = $Output } | ConvertTo-Json -Compress | Set-Content -Encoding UTF8 $Stage
    Move-Item -LiteralPath $Stage -Destination (Join-Path $Exchange 'replies\response.json')
}

function Test-MirroredNetworking([int] $Build, [int] $ProductType) {
    return ($ProductType -eq 1 -and $Build -ge 22621)
}

function Get-WslConfiguration([int] $MemoryMiB, [int] $Build, [int] $ProductType) {
    "[wsl2]"
    "memory=${MemoryMiB}MB"
    if (Test-MirroredNetworking $Build $ProductType) {
        "networkingMode=mirrored"
    } else {
        Write-Warning '这台服务器不能使用自己的地址。请通过阿布的线路连接。'
    }
}

function Invoke-Native([string] $Exe, [string[]] $Arguments) {
    & $Exe @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Exe 执行失败，退出码 $LASTEXITCODE" }
}

function Get-AbuFile([string] $Name) {
    $Entry = $Manifest.files.PSObject.Properties[$Name]
    if ($null -eq $Entry) { throw "发布清单缺少文件：$Name" }
    $File = Join-Path $Work ($Name | Split-Path -Leaf)
    Invoke-WebRequest -UseBasicParsing -Uri "$Base/$Name" -OutFile $File
    if ((Get-Item $File).Length -ne $Entry.Value.size) { throw "文件大小校验失败：$Name" }
    if ((Get-FileHash $File -Algorithm SHA256).Hash -ne $Entry.Value.sha256) { throw "SHA-256 校验失败：$Name" }
    return $File
}

function New-AbuDirectoryAcl([string] $ServiceSid, [bool] $Writable) {
    $Acl = [Security.AccessControl.DirectorySecurity]::new()
    $Acl.SetAccessRuleProtection($true, $false)
    $Administrators = [Security.Principal.SecurityIdentifier]::new('S-1-5-32-544')
    $Acl.SetOwner($Administrators)
    foreach ($Principal in 'S-1-5-32-544', 'S-1-5-18', $ServiceSid) {
        if (-not $Principal) { continue }
        $Rights = 'FullControl'
        if ($Principal -eq $ServiceSid) {
            $Rights = if ($Writable) { 'Modify' } else { 'ReadAndExecute' }
        }
        $Rule = [Security.AccessControl.FileSystemAccessRule]::new(
            [Security.Principal.SecurityIdentifier]::new($Principal), $Rights,
            'ContainerInherit,ObjectInherit', 'None', 'Allow')
        $Acl.AddAccessRule($Rule)
    }
    return $Acl
}

function Test-AbuServiceAccess([string] $Principal, [string] $ServiceSid, [Security.AccessControl.FileSystemRights] $Rights, [bool] $Writable) {
    $Allowed = [Security.AccessControl.FileSystemRights]'ReadAndExecute,Synchronize'
    if ($Writable) { $Allowed = [Security.AccessControl.FileSystemRights]'Modify,Synchronize' }
    return ($Principal -eq $ServiceSid -and ($Rights -band (-bnot $Allowed)) -eq 0)
}

function Assert-AbuPath([string] $Path, [string] $ServiceSid, [bool] $Writable) {
    $Item = Get-Item -LiteralPath $Path -Force
    if ($Item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "安装路径是重解析点：$Path" }
    $Acl = Get-Acl -LiteralPath $Path
    $SidType = [Security.Principal.SecurityIdentifier]
    if ($Acl.GetOwner($SidType).Value -ne 'S-1-5-32-544') { throw "安装路径的属主需要为 Administrators：$Path" }
    $Descriptor = [Security.AccessControl.RawSecurityDescriptor]::new($Acl.GetSecurityDescriptorBinaryForm(), 0)
    if ($null -eq $Descriptor.DiscretionaryAcl) { throw "安装路径缺少 DACL：$Path" }
    foreach ($Ace in $Descriptor.DiscretionaryAcl) {
        if ($Ace.AceType -ne 'AccessAllowed') { throw "安装路径包含无法验证的授权：$Path" }
    }
    $Full = @()
    foreach ($Rule in $Acl.GetAccessRules($true, $true, $SidType)) {
        $Sid = $Rule.IdentityReference.Value
        if ($Rule.AccessControlType -ne 'Allow') { throw "安装路径的授权不符合要求：$Path" }
        if ($Sid -in 'S-1-5-32-544', 'S-1-5-18') {
            if ($Rule.FileSystemRights -eq 'FullControl' -and !($Rule.PropagationFlags -band 'InheritOnly')) { $Full += $Sid }
            continue
        }
        if (-not (Test-AbuServiceAccess $Sid $ServiceSid $Rule.FileSystemRights $Writable)) {
            throw "安装路径包含未经允许的授权：$Path ($Sid)"
        }
    }
    if ('S-1-5-32-544' -notin $Full -or 'S-1-5-18' -notin $Full) { throw "安装路径缺少管理员或 SYSTEM 授权：$Path" }
}

function Set-AbuFileOwner([string] $Path) {
    $Acl = Get-Acl -LiteralPath $Path
    $Acl.SetOwner([Security.Principal.SecurityIdentifier]::new('S-1-5-32-544'))
    Set-Acl -LiteralPath $Path -AclObject $Acl
}

function Initialize-AbuDirectory([string] $Path, [string] $ServiceSid, [bool] $Writable) {
    $Acl = New-AbuDirectoryAcl $ServiceSid $Writable
    if (-not (Test-Path -LiteralPath $Path)) {
        $Directory = [IO.DirectoryInfo]::new($Path)
        if ($PSVersionTable.PSEdition -eq 'Core') {
            [IO.FileSystemAclExtensions]::Create($Directory, $Acl)
        } else {
            $Directory.Create($Acl)
        }
    }
    Assert-AbuPath $Path $ServiceSid $Writable
    Set-Acl -LiteralPath $Path -AclObject $Acl
}

function Set-AbuServiceLogon([string] $Account, [string] $Password) {
    $Service = Get-CimInstance Win32_Service -Filter "Name='AbuServer'"
    $Change = Invoke-CimMethod -InputObject $Service -MethodName Change -Arguments @{ StartName = $Account; StartPassword = $Password }
    if ($Change.ReturnValue -ne 0) { throw "无法更新服务凭证，错误编号 $($Change.ReturnValue)" }
}

function Update-AbuPassword($Service, [string] $Account, [string] $Old, [string] $New, [string] $Next, [string] $Saved, [scriptblock] $Check) {
    $Running = $Service.Status -eq 'Running'
    $Complete = $false
    $Changed = $false
    $ServiceChanged = $false
    $TaskChanged = $false
    $Journal = "$Saved.rotation"
    [IO.File]::WriteAllText($Journal, [string]$Running)
    try {
        if ($Running) { Stop-Service AbuServer }
        Set-LocalUser -Name 'abu-svc' -Password (ConvertTo-SecureString $New -AsPlainText -Force)
        $Changed = $true
        Set-AbuServiceLogon $Account $New
        $ServiceChanged = $true
        Set-ScheduledTask -TaskName 'AbuCommand' -User $Account -Password $New | Out-Null
        $TaskChanged = $true
        if ($Running) { Start-Service AbuServer }
        & $Check
        [IO.File]::Replace($Next, $Saved, "$Next.previous")
        $Complete = $true
    } finally {
        if (-not $Complete) {
            if ($Changed) {
                Set-LocalUser -Name 'abu-svc' -Password (ConvertTo-SecureString $Old -AsPlainText -Force)
            }
            if ($ServiceChanged) { Set-AbuServiceLogon $Account $Old }
            if ($TaskChanged) { Set-ScheduledTask -TaskName 'AbuCommand' -User $Account -Password $Old | Out-Null }
            if ($Running -and (Get-Service AbuServer).Status -ne 'Running') { Start-Service AbuServer }
        }
        Remove-Item -LiteralPath $Journal
    }
    Remove-Item -LiteralPath "$Next.previous"
}

function Select-AbuMirror([string] $Domestic, [string] $Overseas) {
    switch ($env:ABU_MIRROR) {
        'cn' { return @{ Base = $Domestic; Mirror = 'cn' } }
        'global' { return @{ Base = $Overseas; Mirror = 'global' } }
        { -not $_ } { break }
        default { throw 'ABU_MIRROR 需要设为 cn 或 global' }
    }
    Add-Type -AssemblyName System.Net.Http
    $Client = [Net.Http.HttpClient]::new()
    $Client.Timeout = [TimeSpan]::FromSeconds(3)
    $Jobs = [ordered]@{
        cn = $Client.GetAsync("$Domestic/latest.json")
        global = $Client.GetAsync("$Overseas/latest.json")
    }
    try {
        while ($Jobs.Count -gt 0) {
            $Names = @($Jobs.Keys)
            $Index = [Threading.Tasks.Task]::WaitAny([Threading.Tasks.Task[]]@($Jobs.Values))
            $Name = $Names[$Index]
            $Task = $Jobs[$Name]
            $Jobs.Remove($Name)
            if ($Task.Status -eq 'RanToCompletion' -and $Task.Result.IsSuccessStatusCode) {
                if ($Name -eq 'cn') { return @{ Base = $Domestic; Mirror = $Name } }
                return @{ Base = $Overseas; Mirror = $Name }
            }
        }
        throw '无法从下载地址取得 latest.json'
    } finally {
        $Client.Dispose()
    }
}

function main {
    $ErrorActionPreference = 'Stop'
    $AllowedSigner = '@ABU_RELEASE_SSH_SIGNER@'
    $Domestic = '@ABU_DOWNLOAD_CN@'
    $Overseas = '@ABU_DOWNLOAD_GLOBAL@'
    foreach ($Value in $AllowedSigner, $Domestic, $Overseas) {
        if (-not $Value -or $Value -match '@[A-Z_]+@') { throw '安装命令缺少下载地址或发布公钥，请使用发布版本' }
    }
    $System = Get-CimInstance Win32_OperatingSystem
    $Processor = @(Get-CimInstance Win32_Processor)
    $Machine = Get-CimInstance Win32_ComputerSystem
    $Target = Join-Path $env:ProgramData 'AbuServer'
    $Disk = Get-CimInstance Win32_LogicalDisk -Filter "DeviceID='$([IO.Path]::GetPathRoot($Target).TrimEnd('\'))'"
    $Cores = ($Processor | Measure-Object NumberOfLogicalProcessors -Sum).Sum
    $Memory = [int][Math]::Floor($System.TotalVisibleMemorySize / 1024)
    $Insufficient = $false
    if ($Cores -lt 2) { "处理器需要至少 2 核，目前 $Cores 核"; $Insufficient = $true }
    if ($Memory -lt 3584) { "内存需要至少 3.5 GiB，目前 $Memory MiB"; $Insufficient = $true }
    if ($Disk.Size -lt 37GB) { "磁盘总容量需要至少 37 GiB，目前 $([int][Math]::Floor($Disk.Size / 1GB)) GiB"; $Insufficient = $true }
    if ($Disk.FreeSpace -lt 15GB) { "磁盘剩余空间需要至少 15 GiB，目前 $([int][Math]::Floor($Disk.FreeSpace / 1GB)) GiB"; $Insufficient = $true }
    if ([int]$System.BuildNumber -lt 19041 -or ([int]$System.ProductType -ne 1 -and [int]$System.BuildNumber -lt 20348)) {
        "工作站需要 Windows 内部版本 19041，服务器需要 20348，目前 $($System.BuildNumber)"
        $Insufficient = $true
    }
    if (-not $Machine.HypervisorPresent -and ($Processor | Where-Object { -not $_.VirtualizationFirmwareEnabled })) {
        '服务器需要启用处理器虚拟化，目前未启用。云服务器需要嵌套虚拟化。'
        $Insufficient = $true
    }
    $Arch = switch ($Processor[0].Architecture) {
        9 { 'x64' }
        12 { 'arm64' }
        default { Write-Host "服务器需要 x86_64 或 ARM64，目前的处理器编号为 $($Processor[0].Architecture)"; $Insufficient = $true }
    }
    if ($Insufficient) { throw '当前服务器未满足安装要求。' }
    $Identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    if (-not [Security.Principal.WindowsPrincipal]::new($Identity).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        throw '请使用管理员 PowerShell 运行安装命令'
    }
    $Service = Get-Service -Name AbuServer -ErrorAction SilentlyContinue
    $Restart = $false
    foreach ($Feature in 'Microsoft-Windows-Subsystem-Linux', 'VirtualMachinePlatform') {
        $State = (Get-WindowsOptionalFeature -Online -FeatureName $Feature).State
        if ($State -eq 'EnablePending') { $Restart = $true }
        if ($State -ne 'Enabled' -and $State -ne 'EnablePending') {
            $Change = Enable-WindowsOptionalFeature -Online -FeatureName $Feature -All -NoRestart
            $Restart = $Restart -or $Change.RestartNeeded
        }
    }
    if ($Restart) {
        Write-Host '重启后再运行一次同一条命令。'
        return
    }
    if (-not $Service) { Invoke-Native "$env:WINDIR\System32\wsl.exe" @('--update', '--web-download') }
    $SshKeygen = Join-Path $env:WINDIR 'System32\OpenSSH\ssh-keygen.exe'
    if (-not (Test-Path $SshKeygen)) {
        Add-WindowsCapability -Online -Name 'OpenSSH.Client~~~~0.0.1.0' | Out-Null
    }

    $Selection = Select-AbuMirror $Domestic $Overseas
    $Base = $Selection.Base
    $User = 'abu-svc'
    $Existing = Get-LocalUser -Name $User -ErrorAction SilentlyContinue
    $ServiceSid = if ($Existing) { $Existing.SID.Value }
    if (Test-Path -LiteralPath $Target) {
        Assert-AbuPath $Target $ServiceSid $false
        foreach ($Child in Get-ChildItem -LiteralPath $Target -Force) {
            Assert-AbuPath $Child.FullName $ServiceSid ($Child.Name -in 'logs', 'distro')
            if ($Child.Name -eq 'exchange') {
                foreach ($Entry in Get-ChildItem -LiteralPath $Child.FullName -Force) {
                    Assert-AbuPath $Entry.FullName $ServiceSid ($Entry.Name -eq 'replies')
                }
            }
        }
    } else {
        Initialize-AbuDirectory $Target $ServiceSid $false
    }
    $InstallLock = [IO.File]::Open((Join-Path $Target 'install.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
    $Work = Join-Path $Target ([Guid]::NewGuid().ToString())
    Initialize-AbuDirectory $Work $ServiceSid $false
    try {
        $Latest = Join-Path $Work 'latest.json'
        $Sig = Join-Path $Work 'latest.json.sshsig'
        $Signers = Join-Path $Work 'allowed_signers'
        Invoke-WebRequest -UseBasicParsing "$Base/latest.json" -OutFile $Latest
        Invoke-WebRequest -UseBasicParsing "$Base/latest.json.sshsig" -OutFile $Sig
        Set-Content -Encoding ASCII -Path $Signers -Value $AllowedSigner
        $Check = Start-Process -FilePath $SshKeygen -ArgumentList @('-Y', 'verify', '-f', "`"$Signers`"", '-I', 'abu-release', '-n', 'abu-release', '-s', "`"$Sig`"") -RedirectStandardInput $Latest -NoNewWindow -Wait -PassThru
        if ($Check.ExitCode -ne 0) { throw 'latest.json 签名验证失败' }
        $Manifest = Get-Content -Raw -Encoding UTF8 $Latest | ConvertFrom-Json
        if ($Manifest.version -notmatch '^[0-9]+\.[0-9]+\.[0-9]+([.-][A-Za-z0-9.-]+)?$') { throw '发布清单的版本号无效' }
        Invoke-WebRequest -UseBasicParsing "$Base/latest.json.sig" -OutFile (Join-Path $Work 'latest.json.sig')
        foreach ($Name in "abu-server-$($Manifest.version)-linux-$Arch.tar.zst", "abu-task-$($Manifest.version)-linux-$Arch-rootfs.tar.zst", "abu-connector-$($Manifest.version)-linux-$Arch-rootfs.tar.zst") {
            Get-AbuFile $Name | Out-Null
        }
        $Rootfs = Get-AbuFile "abu-wsl-debian12-$Arch.tar.gz"
        $LinuxInstall = Get-AbuFile 'install.sh'
        $WinSW = Get-AbuFile "WinSW-$Arch.exe"
        $Command = Get-AbuFile 'wsl/abu-command.ps1'
        $Task = Get-AbuFile 'wsl/abu-task.ps1'

        $SecretDirectory = Join-Path $Target 'credentials'
        $Saved = Join-Path $SecretDirectory "service-$ServiceSid.bin"
        $Account = "$env:COMPUTERNAME\$User"
        $Wrapper = Join-Path $Target 'AbuServer.exe'
        Add-Type -AssemblyName System.Security
        $Scope = [Security.Cryptography.DataProtectionScope]::LocalMachine
        if ($Service -and -not $Existing) { throw '现有服务缺少 abu-svc 账户。' }
        if ($Existing) {
            if (-not (Test-Path -LiteralPath $Saved)) { throw '现有安装缺少可恢复的服务凭证，原服务继续使用当前设置。' }
            Assert-AbuPath $SecretDirectory '' $false
            Assert-AbuPath $Saved '' $false
            $OldPassword = [Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($Saved), $null, $Scope))
        }
        if ($Service) {
            if ((Get-FileHash $Wrapper).Hash -ne (Get-FileHash $WinSW).Hash) { throw '现有 WinSW 与签名清单不符，原服务继续使用当前设置。' }
            if (Test-Path -LiteralPath "$Saved.rotation") {
                $WasRunning = [bool]::Parse([IO.File]::ReadAllText("$Saved.rotation"))
                Set-LocalUser -Name $User -Password (ConvertTo-SecureString $OldPassword -AsPlainText -Force)
                Set-AbuServiceLogon $Account $OldPassword
                Set-ScheduledTask -TaskName 'AbuCommand' -User $Account -Password $OldPassword | Out-Null
                if ($WasRunning -and $Service.Status -ne 'Running') { Start-Service AbuServer }
                Remove-Item -LiteralPath "$Saved.rotation"
                $Service.Refresh()
            }
        }
        $Secret = [byte[]]::new(32)
        $Generator = [Security.Cryptography.RandomNumberGenerator]::Create()
        $Generator.GetBytes($Secret)
        $Generator.Dispose()
        $Password = [Convert]::ToBase64String($Secret) + 'aA1!'
        $Secure = ConvertTo-SecureString $Password -AsPlainText -Force
        if (-not $Existing) {
            New-LocalUser -Name $User -Password $Secure -PasswordNeverExpires -UserMayNotChangePassword | Out-Null
        } elseif (-not $Service) {
            $Password = $OldPassword
        }
        $Sid = (Get-LocalUser -Name $User).SID.Value
        $Distro = Join-Path $Target 'distro'
        $Exchange = Join-Path $Target 'exchange'
        $Replies = Join-Path $Exchange 'replies'
        Initialize-AbuDirectory $Target $Sid $false
        Initialize-AbuDirectory $Work $Sid $false
        Initialize-AbuDirectory $SecretDirectory '' $false
        $Next = Join-Path $SecretDirectory ([Guid]::NewGuid().ToString())
        [IO.File]::WriteAllBytes($Next, [Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes($Password), $null, $Scope))
        Set-AbuFileOwner $Next
        if (-not $Existing) {
            $Saved = Join-Path $SecretDirectory "service-$Sid.bin"
            [IO.File]::Move($Next, $Saved)
        }
        Initialize-AbuDirectory $Exchange $Sid $false
        foreach ($Directory in $Distro, $Replies, (Join-Path $Target 'logs')) {
            Initialize-AbuDirectory $Directory $Sid $true
        }
        $WindowsPowerShell = "$env:WINDIR\System32\WindowsPowerShell\v1.0\powershell.exe"
        $TaskScript = Join-Path $Target 'abu-task.ps1'
        Copy-Item $Task $TaskScript -Force
        Copy-Item $Command (Join-Path $Target 'abu.ps1') -Force
        $Launch = Join-Path $Target 'abu.cmd'
        Set-Content -Encoding ASCII -Path $Launch -Value @('@echo off', '"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "%~dp0abu.ps1" %*')
        foreach ($File in $TaskScript, (Join-Path $Target 'abu.ps1'), $Launch) { Set-AbuFileOwner $File }
        $Action = New-ScheduledTaskAction -Execute $WindowsPowerShell -Argument "-NoProfile -ExecutionPolicy Bypass -File `"$TaskScript`""
        $Settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 10) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
        if (-not $Service) {
            Register-ScheduledTask -TaskName 'AbuCommand' -Action $Action -Settings $Settings -User $Account -Password $Password -Force:([bool]$Existing) | Out-Null
        }

        $WslConfig = @(Get-WslConfiguration ($Memory - 1024) ([int]$System.BuildNumber) ([int]$System.ProductType))
        $Boot = @{ mode = 'install'; distro = $Distro; rootfs = $Rootfs; installer = $LinuxInstall; mirror = $Selection.Mirror; wslconfig = $WslConfig }
        $Boot | ConvertTo-Json -Compress | Set-Content -Encoding UTF8 (Join-Path $Exchange 'request.json')
        Set-AbuFileOwner (Join-Path $Exchange 'request.json')
        $env:Path = "$Target;$env:Path"
        & (Join-Path $Target 'abu.ps1') -Install
        if ($LASTEXITCODE -ne 0) { throw "WSL 中的安装命令失败，退出码 $LASTEXITCODE" }
        Set-AbuFileOwner (Join-Path $Exchange 'command.lock')
        if (-not (Get-CimInstance Win32_UserProfile -Filter "SID='$Sid'")) { throw '未找到 abu-svc 的用户配置文件' }

        $Config = Join-Path $Target 'AbuServer.xml'
        if ($Service) {
            [xml]$InstalledConfig = Get-Content -Raw -LiteralPath $Config
            $Timeout = $InstalledConfig.SelectSingleNode('/service/stoptimeout')
            if (-not $Timeout) { $Timeout = $InstalledConfig.DocumentElement.AppendChild($InstalledConfig.CreateElement('stoptimeout')) }
            $Timeout.InnerText = '210 sec'
            $InstalledConfig.Save($Config)
        } else {
            Copy-Item $WinSW $Wrapper
            Set-AbuFileOwner $Wrapper
            $Xml = "<service><id>AbuServer</id><name>Abu Server</name><description>Abu server in WSL</description><executable>$env:WINDIR\System32\wsl.exe</executable><arguments>-d Abu --exec /usr/bin/sleep infinity</arguments><startmode>Automatic</startmode><stoptimeout>210 sec</stoptimeout><onfailure action=`"restart`" delay=`"5 sec`"/><logpath>%BASE%\logs</logpath></service>"
            $ServiceAccount = "<serviceaccount><domain>$env:COMPUTERNAME</domain><user>$User</user><password>$Password</password><allowservicelogon>true</allowservicelogon></serviceaccount>"
            Set-Content -Encoding UTF8 $Config $Xml
            Set-AbuFileOwner $Config
            $PublicConfigAcl = Get-Acl -LiteralPath $Config
            $PrivateConfigAcl = Get-Acl -LiteralPath $Config
            $PrivateConfigAcl.SetAccessRuleProtection($true, $true)
            $PrivateConfigAcl.PurgeAccessRules([Security.Principal.SecurityIdentifier]::new($Sid))
            Set-Acl -LiteralPath $Config -AclObject $PrivateConfigAcl
            try {
                Set-Content -Encoding UTF8 $Config ($Xml.Replace('</service>', "$ServiceAccount</service>"))
                Invoke-Native $Wrapper @('install')
            } finally {
                Set-Content -Encoding UTF8 $Config $Xml
                Set-Acl -LiteralPath $Config -AclObject $PublicConfigAcl
            }
            Start-Service AbuServer
        }
        if (Test-MirroredNetworking ([int]$System.BuildNumber) ([int]$System.ProductType)) {
            foreach ($Protocol in 'TCP', 'UDP') {
                $Rule = "AbuServer-7810-$Protocol"
                if (-not (Get-NetFirewallRule -Name $Rule -ErrorAction SilentlyContinue)) {
                    New-NetFirewallRule -Name $Rule -DisplayName $Rule -Direction Inbound -Action Allow -Protocol $Protocol -LocalPort 7810 | Out-Null
                }
                $HyperVRule = Get-Command New-NetFirewallHyperVRule -ErrorAction SilentlyContinue
                if ($HyperVRule -and -not (Get-NetFirewallHyperVRule -Name $Rule -ErrorAction SilentlyContinue)) {
                    New-NetFirewallHyperVRule -Name $Rule -DisplayName $Rule -Direction Inbound -Action Allow -Protocol $Protocol -LocalPorts 7810 -VMCreatorId '{40E0AC32-46A5-438A-A0B2-2B479E8F2E90}' | Out-Null
                }
            }
        }
        $MachinePath = [Environment]::GetEnvironmentVariable('Path', 'Machine')
        if ($Target -notin $MachinePath.Split(';')) {
            [Environment]::SetEnvironmentVariable('Path', "$MachinePath;$Target", 'Machine')
        }
        $AbuStatus = & (Join-Path $Target 'abu.ps1') status --wait
        if ($LASTEXITCODE -ne 0) { throw '服务器没有在线' }
        if (($AbuStatus | ConvertFrom-Json).devices -eq 0) {
            & (Join-Path $Target 'abu.ps1') pair --print-current
            if ($LASTEXITCODE -ne 0) { throw '无法取得配对码' }
        } else {
            Write-Host '服务器已有配对设备。需要新的配对码时，请运行 abu pair。'
        }
        if (Test-MirroredNetworking ([int]$System.BuildNumber) ([int]$System.ProductType)) {
            Write-Host '使用自己的地址时，请同时转发 7810 端口的 TCP 和 UDP。'
        } else {
            Write-Host '这台服务器不能使用自己的地址。请通过阿布的线路连接。'
        }
        if ($Service) {
            Update-AbuPassword $Service $Account $OldPassword $Password $Next $Saved {
                & (Join-Path $Target 'abu.ps1') status --wait | Out-Null
                if ($LASTEXITCODE -ne 0) { throw '更新服务凭证后，服务器没有在线。' }
            }
        }
    } finally {
        if ($Next -and (Test-Path -LiteralPath $Next)) { Remove-Item -LiteralPath $Next }
        Remove-Item -LiteralPath $Work -Recurse -Force
        $InstallLock.Dispose()
        Set-AbuFileOwner (Join-Path $Target 'install.lock')
    }
}

main

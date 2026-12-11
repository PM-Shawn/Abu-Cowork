import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const installer = readFileSync('server/install/install.ps1', 'utf8').replace(/\nmain\s*$/, '');
// Each case starts one real pwsh process: 0.4-0.8 s idle, measured up to 12 s at load average 38-46.
const PWSH_TEST_TIMEOUT_MS = 30_000;

describe('Windows 安装命令', { timeout: PWSH_TEST_TIMEOUT_MS }, () => {
  it('limits service writes to designated directories and rejects other principals', () => {
    const script = `${installer}
Test-AbuServiceAccess 'service' 'service' 'ReadAndExecute,Synchronize' $false
Test-AbuServiceAccess 'service' 'service' Modify $false
Test-AbuServiceAccess 'service' 'service' Modify $true
Test-AbuServiceAccess 'service' 'service' ChangePermissions $true
Test-AbuServiceAccess 'other' 'service' Modify $true`;
    const result = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8' });
    expect(result.stdout.trim().split(/\r?\n/)).toEqual(['True', 'False', 'True', 'False', 'False']);
  });
  it('restores the running service and its credentials when the new service cannot start', () => {
    const script = `${installer}
$ErrorActionPreference = 'Stop'
$script:running = $true
$script:attempt = 0
function Stop-Service($Name) { $script:running = $false }
function Start-Service($Name) {
  $script:attempt++
  if ($script:attempt -eq 1) { throw 'service start failed' }
  $script:running = $true
}
function Get-Service($Name) { @{ Status = $(if ($script:running) {'Running'} else {'Stopped'}) } }
function Set-LocalUser($Name, $Password) { $script:userPassword = [Net.NetworkCredential]::new('', $Password).Password }
function Get-CimInstance($Class, $Filter) { @{} }
function Invoke-CimMethod($InputObject, $MethodName, $Arguments) { $script:servicePassword = $Arguments.StartPassword; @{ ReturnValue = 0 } }
function Set-ScheduledTask($TaskName, $User, $Password) { $script:taskPassword = $Password }
try { Update-AbuPassword @{ Status='Running' } 'abu-svc' 'previous' 'candidate' 'unused' (Join-Path $env:TEST_WORK 'service.bin') { throw 'unexpected health check' } } catch { $_.Exception.Message }
"$running $userPassword $servicePassword $taskPassword"`;
    mkdirSync(resolve('.agent'), { recursive: true });
    const directory = mkdtempSync(resolve('.agent/service-credential-'));
    try {
      const result = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', script],
        { encoding: 'utf8', env: { ...process.env, TEST_WORK: directory } });
      expect(result.stdout.trim().split(/\r?\n/)).toEqual(['service start failed', 'True previous previous previous']);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
  it('rejects incomplete release settings', () => {
    const check = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command',
      `${installer}\nmain`], { encoding: 'utf8' });
    expect(check.stderr).toContain('发布版本');
  });

  it('reports every insufficient resource', () => {
    const hardware = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command',
      `${installer.replace(/@ABU_[A-Z_]+@/g, 'fixture')}
$env:ProgramData = (Get-Location).Path
function Get-CimInstance($Class, $Filter) {
  switch ($Class) {
    Win32_Processor { @{NumberOfLogicalProcessors=1;Architecture=9;VirtualizationFirmwareEnabled=$true} | ForEach-Object { [pscustomobject]$_ } }
    Win32_OperatingSystem { @{TotalVisibleMemorySize=1048576;BuildNumber=22621;ProductType=1} }
    Win32_LogicalDisk { @{Size=10GB;FreeSpace=1GB} }
    Win32_ComputerSystem { @{HypervisorPresent=$true} }
  }
}
main`], { encoding: 'utf8' });
    expect(hardware.status).not.toBe(0);
    expect(hardware.stdout.trim().split(/\r?\n/)).toHaveLength(4);
    for (const actual of ['1 核', '1024 MiB', '10 GiB', '1 GiB']) expect(hardware.stdout).toContain(actual);
  });
  it.each([
    ['Windows 11 22H2', 22621, 1, true],
    ['Windows 11 21H2', 22000, 1, false],
    ['Windows 10', 19045, 1, false],
    ['Windows Server 2022', 20348, 3, false],
    ['Windows Server 2025', 26100, 3, false],
  ])('为 %s 写入对应的 WSL 设置', (_name, build, productType, supported) => {
    const script = `${installer}\nGet-WslConfiguration 3072 ${build} ${productType}`;
    const result = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8' });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('memory=3072MB');
    expect(result.stdout.includes('networkingMode=mirrored')).toBe(supported);
    expect(result.stdout.includes('这台服务器不能使用自己的地址')).toBe(!supported);
  });
});

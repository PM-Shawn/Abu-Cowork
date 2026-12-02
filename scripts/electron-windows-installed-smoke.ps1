param(
  [string]$OutputDirectory = "release-electron",
  [switch]$HostedCandidateInteraction
)

$ErrorActionPreference = "Stop"

if ($env:CI -ne "true") {
  throw "This installer smoke mutates the current user's installed applications and is CI-only."
}
if ($HostedCandidateInteraction -and (
    $env:GITHUB_ACTIONS -cne "true" -or $env:RUNNER_ENVIRONMENT -cne "github-hosted" -or $env:RUNNER_OS -cne "Windows"
)) {
  throw "Installed smoke requires a GitHub-hosted Windows runner."
}

$repositoryRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$outputRoot = Join-Path $repositoryRoot $OutputDirectory
if ($HostedCandidateInteraction) {
  $candidateVersion = $env:ABU_ELECTRON_VERSION
  if ($candidateVersion -cnotmatch '^\d+\.\d+\.\d+([+-][0-9A-Za-z.-]+)?$') {
    throw "The resolved candidate version is missing or invalid."
  }
  if ([IO.Path]::GetFullPath($outputRoot) -ne (Join-Path $repositoryRoot 'release-electron')) {
    throw "Candidate interaction requires the candidate output directory."
  }
  $installer = Get-Item -LiteralPath (Join-Path $outputRoot "Abu-$candidateVersion-windows-x64-setup.exe")
} else {
  $installer = Get-ChildItem -Path $outputRoot -Filter "Abu-*-windows-x64-setup.exe" -File |
    Sort-Object LastWriteTimeUtc -Descending |
    Select-Object -First 1
  if (-not $installer) {
    throw "Windows x64 NSIS installer not found under $outputRoot"
  }
}
$appGuid = '1745b824-591d-57ff-905f-ead8016076b3'
$candidateInstallKey = "HKCU:\Software\$appGuid"
$candidateUninstallKey = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\$appGuid"
if ((Test-Path -LiteralPath $candidateInstallKey) -or (Test-Path -LiteralPath $candidateUninstallKey)) {
  throw "The runner already has an Electron Abu registration."
}

$signature = Get-AuthenticodeSignature -FilePath $installer.FullName
if ($signature.Status -ne [System.Management.Automation.SignatureStatus]::NotSigned) {
  throw "Baseline installer must be unsigned; Authenticode status was $($signature.Status)"
}

$programsRoot = [System.IO.Path]::GetFullPath((Join-Path $env:LOCALAPPDATA "Programs"))
$candidateInstallRoot = Join-Path $programsRoot 'Abu'
if (Test-Path -LiteralPath $candidateInstallRoot) {
  throw "The candidate installation directory already exists: $candidateInstallRoot"
}
$beforePids = @(Get-Process -Name "Abu" -ErrorAction SilentlyContinue | ForEach-Object { $_.Id })
$installerProcess = $null
$installedExe = $null
$installedProcess = $null
$installedProcesses = @()
$uninstaller = $null
$updaterRelaunchVerified = $false
$upgradeFixtureName = "ci-electron-transition-$([Guid]::NewGuid().ToString('N'))"
$tauriFixture = Join-Path $env:APPDATA "com.abu.app\conversations\$upgradeFixtureName"
$electronFixture = Join-Path $env:APPDATA "com.abu.app.electron\conversations\$upgradeFixtureName"
$migrationBackupRoot = Join-Path $env:APPDATA "com.abu.app.electron-backups"
$mediaEvidence = Join-Path $repositoryRoot '.agent/windows-branch-acceptance'
$migrationDiagnostics = Join-Path $mediaEvidence `
  "abu-electron-migration-$upgradeFixtureName.json"
$expectMigration = $env:ABU_EXPECT_TAURI_MIGRATION -eq "true"
$tauriInstallRoot = Join-Path $env:LOCALAPPDATA "Abu"
$tauriRollbackMarker = Join-Path $tauriInstallRoot "$upgradeFixtureName.rollback"
$tauriLegacyExe = Join-Path $tauriInstallRoot "abu.exe"
$tauriLegacyUninstaller = Join-Path $tauriInstallRoot "uninstall.exe"
$legacyUninstallRoot = 'Software\Microsoft\Windows\CurrentVersion\Uninstall'
$tauriLegacyUninstallKey = "Registry::HKEY_CURRENT_USER\$legacyUninstallRoot\Abu"
$tauriTransitionHiddenMarker = "AbuElectronTransitionHidden"
$createdLegacyUninstallFixture = $false
$createdTauriInstallRoot = $false
$createdTauriFixture = $false
$createdElectronFixture = $false
$createdLegacyFiles = [Collections.Generic.List[string]]::new()
$startedFixtureMigration = $false
$primaryFailure = $null
$cleanupFailure = $null

if ($expectMigration) {
  foreach ($path in @(
    $tauriLegacyUninstallKey, $tauriLegacyExe, $tauriLegacyUninstaller, $tauriRollbackMarker,
    $tauriFixture, $electronFixture, $migrationDiagnostics
  )) {
    if (Test-Path -LiteralPath $path) { throw "The migration fixture path is already occupied: $path" }
  }
  if (Test-Path -LiteralPath $tauriInstallRoot) {
    $legacyDirectory = Get-Item -LiteralPath $tauriInstallRoot -Force
    if (-not $legacyDirectory.PSIsContainer -or
        ($legacyDirectory.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
        (Get-ChildItem -LiteralPath $tauriInstallRoot -Force | Select-Object -First 1)) {
      throw "The existing Tauri directory cannot be used for migration fixtures."
    }
  }
}

function Get-InstalledAbuProcesses([string]$path) {
  Get-Process -Name 'Abu' -ErrorAction SilentlyContinue | Where-Object {
    try {
      $beforePids -notcontains $_.Id -and $_.Path -and
        [IO.Path]::GetFullPath($_.Path).Equals($path, [StringComparison]::OrdinalIgnoreCase)
    } catch {
      # A process can exit before its path is read.
      $false
    }
  }
}

try {
  if ($expectMigration) {
    # Open or create the shared parent without changing any existing entries.
    $legacyUninstallParent = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey($legacyUninstallRoot)
    if ($null -eq $legacyUninstallParent) { throw 'Cannot prepare the current-user uninstall registry parent.' }
    $legacyUninstallParent.Dispose()
    New-Item -ItemType Directory -Path (Split-Path $tauriFixture -Parent) -Force | Out-Null
    New-Item -ItemType Directory -Path $tauriFixture | Out-Null
    $createdTauriFixture = $true
    Set-Content -Path (Join-Path $tauriFixture "messages.jsonl") `
      -Value '{"role":"user","content":"upgrade-fixture"}' -NoNewline
    New-Item -ItemType Directory -Path (Split-Path $electronFixture -Parent) -Force | Out-Null
    New-Item -ItemType Directory -Path $electronFixture | Out-Null
    $createdElectronFixture = $true
    Set-Content -Path (Join-Path $electronFixture "messages.jsonl") `
      -Value '{"role":"user","content":"preexisting-electron-fixture"}' -NoNewline
    Set-Content -Path (Join-Path $electronFixture "electron-only.txt") `
      -Value "electron-only" -NoNewline
    if (-not (Test-Path -LiteralPath $tauriInstallRoot)) {
      New-Item -ItemType Directory -Path $tauriInstallRoot | Out-Null
      $createdTauriInstallRoot = $true
    }
    New-Item -ItemType File -Path $tauriRollbackMarker -Value 'tauri-rollback' | Out-Null
    $createdLegacyFiles.Add($tauriRollbackMarker)
    New-Item -ItemType File -Path $tauriLegacyExe -Value 'ci-tauri-exe-fixture' | Out-Null
    $createdLegacyFiles.Add($tauriLegacyExe)
    New-Item -ItemType File -Path $tauriLegacyUninstaller -Value 'ci-tauri-uninstaller-fixture' | Out-Null
    $createdLegacyFiles.Add($tauriLegacyUninstaller)
    New-Item -Path $tauriLegacyUninstallKey | Out-Null
    $createdLegacyUninstallFixture = $true
    New-ItemProperty -Path $tauriLegacyUninstallKey -Name "DisplayName" `
      -Value "Abu" -PropertyType String | Out-Null
    New-ItemProperty -Path $tauriLegacyUninstallKey -Name "DisplayVersion" `
      -Value "0.33.0" -PropertyType String | Out-Null
    New-ItemProperty -Path $tauriLegacyUninstallKey -Name "InstallLocation" `
      -Value "`"$tauriInstallRoot`"" -PropertyType String | Out-Null
    New-ItemProperty -Path $tauriLegacyUninstallKey -Name "UninstallString" `
      -Value "`"$tauriLegacyUninstaller`"" -PropertyType String | Out-Null
    # The actual app normally requires the user to click “Start safe upgrade”.
    # This CI-only triple gate lets the unattended installed smoke take that
    # exact code path without weakening normal packaged launches.
    $env:ABU_PACKAGED_E2E = "1"
    $env:ABU_E2E_AUTO_CONFIRM_TRANSITION = "1"
    New-Item -ItemType Directory -Path $mediaEvidence -Force | Out-Null
    $env:ABU_E2E_MIGRATION_DIAGNOSTICS_PATH = $migrationDiagnostics
    $startedFixtureMigration = $true
  }

  $installerArguments = if ($expectMigration) {
    # Exact argument family used by tauri-plugin-updater on Windows.
    @("/P", "/R", "/UPDATE", "/ARGS")
  } else {
    @("/S")
  }
  $installerProcess = Start-Process -FilePath $installer.FullName `
    -ArgumentList $installerArguments -PassThru
  if (-not $installerProcess.WaitForExit(120000)) {
    $installerProcess.Kill()
    throw "NSIS installer did not finish within 120 seconds"
  }
  if ($installerProcess.ExitCode -ne 0) {
    throw "NSIS installer exited with $($installerProcess.ExitCode)"
  }

  $registeredLocation = Get-ItemPropertyValue -LiteralPath $candidateInstallKey -Name InstallLocation
  if ($registeredLocation -ne $candidateInstallRoot) {
    throw "The registered installation location does not match the new candidate directory: $registeredLocation"
  }
  $installedExe = Get-Item -LiteralPath (Join-Path $candidateInstallRoot 'Abu.exe')
  if ($installedExe.PSIsContainer) { throw 'The candidate executable path is a directory.' }
  $installedPath = $installedExe.FullName
  $installedResources = Join-Path (Split-Path $installedPath) 'resources'
  $packagedResources = Join-Path $outputRoot 'win-unpacked/resources'
  $packagedUnpacked = Join-Path $packagedResources 'app.asar.unpacked'
  $installedUnpacked = Join-Path $installedResources 'app.asar.unpacked'
  foreach ($module in @('sharp', '@img')) {
    if (-not (Test-Path (Join-Path $installedUnpacked "node_modules/$module"))) {
      throw "Installed media module is missing: $module"
    }
  }
  $packagedFiles = @('app.asar') + @(
    Get-ChildItem $packagedUnpacked -Recurse -File |
      ForEach-Object { [System.IO.Path]::GetRelativePath($packagedResources, $_.FullName) }
  )
  $installedFiles = @('app.asar') + @(
    Get-ChildItem $installedUnpacked -Recurse -File |
      ForEach-Object { [System.IO.Path]::GetRelativePath($installedResources, $_.FullName) }
  )
  if (Compare-Object ($packagedFiles | Sort-Object) ($installedFiles | Sort-Object)) {
    throw 'Installed archive and unpacked module inventory differs from the packaged build'
  }
  $mediaPackageProof = @(
    foreach ($relative in $packagedFiles) {
      $expectedHash = (Get-FileHash (Join-Path $packagedResources $relative) -Algorithm SHA256).Hash
      $installedHash = (Get-FileHash (Join-Path $installedResources $relative) -Algorithm SHA256).Hash
      if ($installedHash -ne $expectedHash) {
        throw "Installed archive or unpacked module content differs: $relative"
      }
      [PSCustomObject]@{ path = $relative; sha256 = $installedHash }
    }
  )
  New-Item -ItemType Directory -Force $mediaEvidence | Out-Null
  $mediaPackageProof | ConvertTo-Json -Depth 4 |
    Out-File (Join-Path $mediaEvidence 'installed-media-package.json') -Encoding utf8
  if ($expectMigration -and -not (Test-Path $tauriRollbackMarker)) {
    throw "Transition installer modified the old Tauri install; rollback marker is missing"
  }
  $startMenuShortcut = Join-Path $env:APPDATA `
    "Microsoft\Windows\Start Menu\Programs\Abu.lnk"
  if (-not (Test-Path $startMenuShortcut)) {
    throw "Current-user Start menu shortcut was not created"
  }
  $shortcut = (New-Object -ComObject WScript.Shell).CreateShortcut($startMenuShortcut)
  $shortcutTarget = [System.IO.Path]::GetFullPath($shortcut.TargetPath)
  if (-not $shortcutTarget.Equals($installedPath, [System.StringComparison]::OrdinalIgnoreCase)) {
    throw "Start menu shortcut does not target the installed Electron app: $shortcutTarget"
  }

  if ($expectMigration) {
    # The Tauri updater argument family asks NSIS to relaunch the installed
    # application through the Windows shell. That shell launch intentionally
    # does not inherit this PowerShell process's CI-only environment variables,
    # so the real application must stop at its user confirmation dialog. Verify
    # that updater handoff first, then close it and perform a second explicit
    # launch that inherits the triple-gated unattended migration controls.
    $updaterLaunchDeadline = [DateTime]::UtcNow.AddSeconds(45)
    while ([DateTime]::UtcNow -lt $updaterLaunchDeadline) {
      Start-Sleep -Milliseconds 500
      $installedProcesses = @(Get-InstalledAbuProcesses $installedPath)
      if ($installedProcesses | Where-Object { $_.MainWindowHandle -ne 0 }) {
        $updaterRelaunchVerified = $true
        break
      }
    }
    if (-not $updaterRelaunchVerified) {
      throw "Tauri updater arguments did not relaunch the installed Electron app"
    }
    foreach ($process in $installedProcesses) {
      if (-not $process.HasExited) {
        Stop-Process -Id $process.Id -Force -ErrorAction SilentlyContinue
      }
    }
    $shutdownDeadline = [DateTime]::UtcNow.AddSeconds(15)
    do {
      Start-Sleep -Milliseconds 250
      $installedProcesses = @(Get-InstalledAbuProcesses $installedPath)
    } while ($installedProcesses.Count -gt 0 -and [DateTime]::UtcNow -lt $shutdownDeadline)
    if ($installedProcesses.Count -gt 0) {
      throw "Updater-relaunched Electron app did not stop before migration smoke"
    }
  }
  if ($HostedCandidateInteraction) {
    $windowsPowerShell = Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe'
    & $windowsPowerShell -NoProfile -NonInteractive -ExecutionPolicy Bypass `
      -File (Join-Path $PSScriptRoot 'electron-windows-installer-processes.ps1') `
      -Installer $installer.FullName -CandidateInstalledExe $installedPath
    if ($LASTEXITCODE -ne 0) {
      throw "Candidate installer interaction failed with exit code $LASTEXITCODE"
    }
  }
  $installedProcess = Start-Process -FilePath $installedPath -PassThru
  $deadline = [DateTime]::UtcNow.AddSeconds(45)
  $windowReady = $false
  while ([DateTime]::UtcNow -lt $deadline) {
    Start-Sleep -Milliseconds 500
    $installedProcesses = @(Get-InstalledAbuProcesses $installedPath)
    if ($installedProcesses | Where-Object { $_.MainWindowHandle -ne 0 }) {
      $windowReady = $true
      break
    }
    if ($installedProcess -and $installedProcess.HasExited) {
      throw "Installed Abu exited before opening its main window (exit $($installedProcess.ExitCode))"
    }
  }
  if (-not $windowReady) {
    throw "Installed Abu did not open a main window within 45 seconds"
  }
  if ($expectMigration) {
    $legacyConvergenceDeadline = [DateTime]::UtcNow.AddSeconds(15)
    $legacySystemComponent = $null
    $legacyTransitionMarker = $null
    while ([DateTime]::UtcNow -lt $legacyConvergenceDeadline) {
      # The migrated app writes these values through two registry operations.
      # Read both optional properties until the complete transition is visible.
      $legacyEntry = Get-ItemProperty -Path $tauriLegacyUninstallKey -ErrorAction Stop
      $legacySystemComponent = $legacyEntry.SystemComponent
      $legacyTransitionMarker = $legacyEntry.$tauriTransitionHiddenMarker
      if ($legacySystemComponent -eq 1 -and $legacyTransitionMarker -eq 1) {
        break
      }
      Start-Sleep -Milliseconds 250
    }
    if ($legacySystemComponent -ne 1) {
      throw "Electron did not hide the recognized legacy Tauri uninstall entry; SystemComponent=$legacySystemComponent; transitionMarker=$legacyTransitionMarker"
    }
    if ($legacyTransitionMarker -ne 1) {
      throw "Electron did not record how to restore the legacy Tauri uninstall entry; SystemComponent=$legacySystemComponent; transitionMarker=$legacyTransitionMarker"
    }
    $migratedFile = Join-Path $electronFixture "messages.jsonl"
    $migrationDeadline = [DateTime]::UtcNow.AddSeconds(45)
    while (
      [DateTime]::UtcNow -lt $migrationDeadline -and
      (
        -not (Test-Path $migratedFile) -or
        (Get-Content $migratedFile -Raw) -ne '{"role":"user","content":"upgrade-fixture"}'
      )
    ) {
      Start-Sleep -Milliseconds 250
    }
    if (-not (Test-Path $migratedFile)) {
      throw "Installed transition build did not copy the Tauri conversation fixture"
    }
    if ((Get-Content $migratedFile -Raw) -ne '{"role":"user","content":"upgrade-fixture"}') {
      $sentinel = Join-Path (Split-Path (Split-Path $electronFixture -Parent) -Parent) `
        "tauri-migration.json"
      $sentinelState = if (Test-Path $sentinel) {
        Get-Content $sentinel -Raw
      } else {
        "missing"
      }
      $diagnosticsState = if (Test-Path $migrationDiagnostics) {
        Get-Content $migrationDiagnostics -Raw
      } else {
        "missing"
      }
      throw "Tauri source did not win the migration conflict; sentinel=$sentinelState; diagnostics=$diagnosticsState"
    }
    if ((Get-Content (Join-Path $tauriFixture "messages.jsonl") -Raw) -ne '{"role":"user","content":"upgrade-fixture"}') {
      throw "Migration modified the original Tauri conversation"
    }
    if ((Get-Content (Join-Path $electronFixture "electron-only.txt") -Raw) -ne "electron-only") {
      throw "Migration did not retain Electron-only data"
    }
    $recoveredElectronFiles = @(
      Get-ChildItem -Path $migrationBackupRoot -Filter "messages.jsonl" -File -Recurse `
        -ErrorAction SilentlyContinue |
        Where-Object {
          $_.FullName -like "*\$upgradeFixtureName\messages.jsonl" -and
          (Get-Content $_.FullName -Raw) -eq '{"role":"user","content":"preexisting-electron-fixture"}'
        }
    )
    if ($recoveredElectronFiles.Count -lt 1) {
      throw "Expected a recovery copy of the preexisting Electron conflict"
    }
  }

  $uninstaller = Get-ChildItem -Path $installedExe.DirectoryName -Filter "Uninstall*.exe" -File |
    Select-Object -First 1
  if (-not $uninstaller) {
    throw "NSIS uninstaller was not created beside the installed application"
  }

}
catch {
  # Cleanup must not replace the actual installed-app failure. Preserve both so
  # a broken launch/migration and a broken rollback path remain independently
  # actionable in CI instead of whichever exception happened last winning.
  $primaryFailure = $_
}
finally {
  try {
  foreach ($process in $installedProcesses) {
    if (-not $process.HasExited) {
      Stop-Process -Id $process.Id -Force -ErrorAction SilentlyContinue
    }
  }
  # A failure before the happy-path lookup must still uninstall the candidate
  # and restore the legacy entry. Resolve the uninstaller again from the
  # installed executable instead of skipping rollback with a null variable.
  if (-not $uninstaller -and $installedExe -and (Test-Path $installedExe.DirectoryName)) {
    $uninstaller = Get-ChildItem -Path $installedExe.DirectoryName `
      -Filter "Uninstall*.exe" -File -ErrorAction SilentlyContinue |
      Select-Object -First 1
  }
  if ($uninstaller -and (Test-Path $uninstaller.FullName)) {
    # Do not start the uninstaller while an Electron process is still winding
    # down. The real NSIS path also checks this, but making the CI precondition
    # explicit prevents a late ready-to-show callback from rewriting the legacy
    # visibility marker while rollback restoration is under test.
    $appShutdownDeadline = [DateTime]::UtcNow.AddSeconds(30)
    $remainingInstalledProcesses = @()
    do {
      $remainingInstalledProcesses = @(Get-InstalledAbuProcesses $installedPath)
      foreach ($process in $remainingInstalledProcesses) {
        Stop-Process -Id $process.Id -Force -ErrorAction SilentlyContinue
      }
      if ($remainingInstalledProcesses.Count -gt 0) {
        Start-Sleep -Milliseconds 250
      }
    } while (
      $remainingInstalledProcesses.Count -gt 0 -and
      [DateTime]::UtcNow -lt $appShutdownDeadline
    )
    if ($remainingInstalledProcesses.Count -gt 0) {
      $remainingAbuPids = ($remainingInstalledProcesses | ForEach-Object { $_.Id }) -join ","
      throw "Installed Abu processes did not stop before uninstall (pids=$remainingAbuPids)"
    }

    $uninstallProcess = Start-Process -FilePath $uninstaller.FullName -ArgumentList "/S" -PassThru
    if (-not $uninstallProcess.WaitForExit(120000)) {
      $uninstallProcess.Kill()
      throw "NSIS uninstaller did not finish within 120 seconds"
    }
    if ($uninstallProcess.ExitCode -ne 0) {
      throw "NSIS uninstaller exited with $($uninstallProcess.ExitCode)"
    }

    # NSIS first launches a short-lived bootstrap process, then performs the
    # actual uninstall from a temporary Un_*.exe child. WaitForExit only covers
    # the bootstrap. Require both the observable rollback state and the absence
    # of a current-user temporary uninstaller to remain stable for three seconds
    # so a transient mid-uninstall registry state can never count as success.
    $uninstallConvergenceDeadline = [DateTime]::UtcNow.AddSeconds(120)
    $uninstallStateConverged = $false
    $uninstallStableSince = $null
    $electronExecutablePresent = $true
    $legacyEntryPresent = -not $createdLegacyUninstallFixture
    $remainingSystemComponent = $null
    $remainingTransitionMarker = $null
    $activeUninstallerPids = @()
    $tempRoot = [System.IO.Path]::GetFullPath($env:TEMP).TrimEnd("\") + "\"
    while ([DateTime]::UtcNow -lt $uninstallConvergenceDeadline) {
      $electronExecutablePresent = Test-Path $installedExe.FullName
      $activeUninstallerPids = @(
        Get-Process -ErrorAction SilentlyContinue |
          Where-Object { $_.ProcessName -like "Un_*" } |
          ForEach-Object {
            try {
              if (
                $_.Path -and
                [System.IO.Path]::GetFullPath($_.Path).StartsWith(
                  $tempRoot,
                  [System.StringComparison]::OrdinalIgnoreCase
                )
              ) {
                $_.Id
              }
            } catch {
              # Ignore unrelated protected processes; only a readable
              # current-user temporary uninstaller is relevant to this smoke.
            }
          }
      )
      if ($createdLegacyUninstallFixture) {
        $restoredLegacyEntry = Get-ItemProperty -Path $tauriLegacyUninstallKey `
          -ErrorAction SilentlyContinue
        $legacyEntryPresent = $null -ne $restoredLegacyEntry
        $remainingSystemComponent = if ($legacyEntryPresent) {
          $restoredLegacyEntry.SystemComponent
        } else {
          $null
        }
        $remainingTransitionMarker = if ($legacyEntryPresent) {
          $restoredLegacyEntry.$tauriTransitionHiddenMarker
        } else {
          $null
        }
      }
      if (
        -not $electronExecutablePresent -and
        $legacyEntryPresent -and
        $remainingSystemComponent -ne 1 -and
        $null -eq $remainingTransitionMarker -and
        $activeUninstallerPids.Count -eq 0
      ) {
        if ($null -eq $uninstallStableSince) {
          $uninstallStableSince = [DateTime]::UtcNow
        } elseif (([DateTime]::UtcNow - $uninstallStableSince).TotalSeconds -ge 3) {
          $uninstallStateConverged = $true
          break
        }
      } else {
        $uninstallStableSince = $null
      }
      Start-Sleep -Milliseconds 250
    }
    if (-not $uninstallStateConverged) {
      throw "Electron uninstall state did not converge within 120 seconds " +
        "(electronExecutablePresent=$electronExecutablePresent; " +
        "legacyEntryPresent=$legacyEntryPresent; " +
        "SystemComponent=$remainingSystemComponent; " +
        "transitionMarker=$remainingTransitionMarker; " +
        "activeUninstallerPids=$($activeUninstallerPids -join ','))"
    }
  }
  if ($expectMigration -and -not (Test-Path $tauriRollbackMarker)) {
    throw "Electron uninstall removed the preserved Tauri rollback install"
  }
  if ($createdLegacyUninstallFixture) {
    if (-not (Test-Path $tauriLegacyUninstallKey)) {
      throw "Electron uninstall deleted the legacy Tauri uninstall entry"
    }
    $restoredLegacyEntry = Get-ItemProperty -Path $tauriLegacyUninstallKey
    $expectedLegacyInstallLocation = "`"$tauriInstallRoot`""
    $expectedLegacyUninstallString = "`"$tauriLegacyUninstaller`""
    if (
      $restoredLegacyEntry.DisplayName -ne "Abu" -or
      $restoredLegacyEntry.DisplayVersion -ne "0.33.0" -or
      $restoredLegacyEntry.InstallLocation -ne $expectedLegacyInstallLocation -or
      $restoredLegacyEntry.UninstallString -ne $expectedLegacyUninstallString
    ) {
      throw "Electron uninstall corrupted the legacy Tauri uninstall entry"
    }
    if ($restoredLegacyEntry.SystemComponent -eq 1) {
      $remainingTransitionMarker = $restoredLegacyEntry.$tauriTransitionHiddenMarker
      throw "Electron uninstall did not restore the legacy Tauri uninstall entry " +
        "(transitionMarker=$remainingTransitionMarker)"
    }
    if ($null -ne $restoredLegacyEntry.$tauriTransitionHiddenMarker) {
      throw "Electron uninstall did not clear the legacy Tauri transition marker"
    }
    if (-not (Test-Path $tauriLegacyExe) -or -not (Test-Path $tauriLegacyUninstaller)) {
      throw "Electron uninstall removed a preserved Tauri rollback executable"
    }
  }
  if ($createdTauriFixture) { Remove-Item -LiteralPath $tauriFixture -Recurse -Force }
  if ($createdElectronFixture) { Remove-Item -LiteralPath $electronFixture -Recurse -Force }
  if ($startedFixtureMigration -and (Test-Path -LiteralPath $migrationBackupRoot)) {
    foreach ($backup in Get-ChildItem -LiteralPath $migrationBackupRoot -Directory) {
      $backupFixture = Join-Path $backup.FullName "conversations\$upgradeFixtureName"
      if (Test-Path -LiteralPath $backupFixture) { Remove-Item -LiteralPath $backupFixture -Recurse -Force }
    }
  }
  foreach ($path in $createdLegacyFiles) {
    if (Test-Path -LiteralPath $path) { Remove-Item -LiteralPath $path -Force }
  }
  if ($createdLegacyUninstallFixture) {
    if (Test-Path -LiteralPath $tauriLegacyUninstallKey) {
      Remove-Item -LiteralPath $tauriLegacyUninstallKey -Recurse -Force
    }
  }
  if ($createdTauriInstallRoot -and -not (Get-ChildItem -LiteralPath $tauriInstallRoot -Force | Select-Object -First 1)) {
    Remove-Item -LiteralPath $tauriInstallRoot
  }
  if ($startedFixtureMigration) {
    Remove-Item Env:ABU_E2E_AUTO_CONFIRM_TRANSITION -ErrorAction SilentlyContinue
    Remove-Item Env:ABU_E2E_MIGRATION_DIAGNOSTICS_PATH -ErrorAction SilentlyContinue
    Remove-Item Env:ABU_PACKAGED_E2E -ErrorAction SilentlyContinue
  }
  }
  catch {
    $cleanupFailure = $_
  }
}

if ($primaryFailure -and $cleanupFailure) {
  throw "Installed smoke failed: $($primaryFailure.Exception.Message); " +
    "cleanup/rollback also failed: $($cleanupFailure.Exception.Message)"
}
if ($primaryFailure) {
  throw $primaryFailure
}
if ($cleanupFailure) {
  throw $cleanupFailure
}

Write-Host "[windows-installed-smoke] PASS"
Write-Host "installer=$($installer.FullName)"
Write-Host "installedExe=$installedPath"
Write-Host "installScope=current-user"
Write-Host "signature=unsigned"
Write-Host "tauriMigration=$expectMigration"
Write-Host "tauriUpdaterArguments=$expectMigration"
Write-Host "updaterRelaunchVerified=$updaterRelaunchVerified"
Write-Host "tauriRollbackPreserved=$expectMigration"

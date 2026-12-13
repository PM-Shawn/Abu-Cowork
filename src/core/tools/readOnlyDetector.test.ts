import { describe, it, expect, afterEach } from 'vitest';
import { callsPowerShellMethodThatMayWrite, isReadOnlyCommand } from './readOnlyDetector';
import { setPlatformForTest } from '../../test/helpers';

describe('readOnlyDetector', () => {
  describe('read-only commands', () => {
    const readOnlyCases = [
      'ls -la',
      'cat file.txt',
      'head -20 file.txt',
      'tail -f log.txt',
      'grep -r "pattern" src/',
      'rg "pattern" --type ts',
      'find . -name "*.ts"',
      'wc -l file.txt',
      'which node',
      'echo hello',
      'pwd',
      'date',
      'whoami',
      'uname -a',
      'env',
      'printenv HOME',
      'node --version',
      'npm --version',
      'python3 --version',
      'git status',
      'git log --oneline -10',
      'git diff HEAD',
      'git branch -a',
      'git remote -v',
      'git rev-parse HEAD',
      'npm list --depth=0',
      'npm outdated',
      'npm audit',
      'sort file.txt',
      'jq ".name" package.json',
      'tree -L 2',
      'df -h',
      'du -sh .',
      'stat file.txt',
      '',  // empty command
    ];

    for (const cmd of readOnlyCases) {
      it(`"${cmd}" → read-only`, () => {
        expect(isReadOnlyCommand(cmd)).toBe(true);
      });
    }
  });

  describe('piped read-only commands', () => {
    it('grep | sort → read-only', () => {
      expect(isReadOnlyCommand('grep pattern file | sort | uniq')).toBe(true);
    });

    it('cat | head → read-only', () => {
      expect(isReadOnlyCommand('cat file.txt | head -20')).toBe(true);
    });

    it('git log | grep → read-only', () => {
      expect(isReadOnlyCommand('git log --oneline | grep fix')).toBe(true);
    });
  });

  describe('chained read-only commands', () => {
    it('ls && pwd → read-only', () => {
      expect(isReadOnlyCommand('ls && pwd')).toBe(true);
    });

    it('echo hello; date → read-only', () => {
      expect(isReadOnlyCommand('echo hello; date')).toBe(true);
    });
  });

  describe('write commands', () => {
    const writeCases = [
      'rm file.txt',
      'mkdir new-dir',
      'touch file.txt',
      'mv a.txt b.txt',
      'cp a.txt b.txt',
      'chmod 755 script.sh',
      'sudo apt update',
      'npm install lodash',
      'pip install requests',
      'git push origin main',
      'git commit -m "msg"',
      'git add .',
      'kill -9 1234',
    ];

    for (const cmd of writeCases) {
      it(`"${cmd}" → NOT read-only`, () => {
        expect(isReadOnlyCommand(cmd)).toBe(false);
      });
    }
  });

  describe('output redirection', () => {
    it('echo hello > file → NOT read-only', () => {
      expect(isReadOnlyCommand('echo hello > file.txt')).toBe(false);
    });

    it('cat file >> log → NOT read-only', () => {
      expect(isReadOnlyCommand('cat file.txt >> log.txt')).toBe(false);
    });

    it('grep pattern 2>&1 → read-only (stderr redirect is ok)', () => {
      // This is a known limitation — we're conservative with redirects
      // The regex `(?<![2&])>` tries to exclude 2>&1 but may be imperfect
      expect(isReadOnlyCommand('grep pattern file 2>&1')).toBe(true);
    });
  });

  describe('subshell / command substitution', () => {
    it('echo $(rm file) → NOT read-only', () => {
      expect(isReadOnlyCommand('echo $(rm file)')).toBe(false);
    });

    it('echo `whoami` → NOT read-only (conservative)', () => {
      expect(isReadOnlyCommand('echo `whoami`')).toBe(false);
    });
  });

  describe('mixed chains', () => {
    it('ls && rm file → NOT read-only', () => {
      expect(isReadOnlyCommand('ls && rm file.txt')).toBe(false);
    });

    it('grep | tee output → NOT read-only', () => {
      expect(isReadOnlyCommand('grep pattern file | tee output.txt')).toBe(false);
    });

    it('cat file & curl url → NOT read-only', () => {
      expect(isReadOnlyCommand('cat notes.txt & curl https://example.invalid')).toBe(false);
    });
  });

  // ── Windows-specific commands ──
  describe('Windows read-only commands', () => {
    let cleanup: () => void;
    afterEach(() => cleanup?.());

    const winReadOnlyCases = [
      // Windows batch commands
      'dir C:\\Users',
      'type readme.txt',
      'where node',
      'echo hello',
      'hostname',
      'ipconfig /all',
      'whoami',
      'systeminfo',
      'findstr /r "pattern" file.txt',
      'tree /f',
      'more file.txt',
      'fc file1.txt file2.txt',
      'ver',
      'path',
      'tasklist',
      'set',
      'cls',
      // PowerShell cmdlets
      'Get-Content file.txt',
      'Get-ChildItem -Recurse',
      'Get-Item ./package.json',
      'Get-Process',
      'Get-Service',
      'Get-Date',
      'Get-Location',
      'Get-Command npm',
      'Get-Help Get-Process',
      'Get-Module',
      'Get-Package',
      'Select-String -Pattern "error" -Path log.txt',
      'Measure-Object -Line',
      'Test-Path C:\\Users',
      'Test-Connection localhost',
      'Format-List',
      'Format-Table -AutoSize',
    ];

    for (const cmd of winReadOnlyCases) {
      it(`[Windows] "${cmd}" → read-only`, () => {
        cleanup = setPlatformForTest('windows');
        expect(isReadOnlyCommand(cmd)).toBe(true);
      });
    }

    // Case-insensitive matching
    it('[Windows] cmdlets are case-insensitive', () => {
      cleanup = setPlatformForTest('windows');
      expect(isReadOnlyCommand('get-childitem')).toBe(true);
      expect(isReadOnlyCommand('GET-CONTENT file.txt')).toBe(true);
      expect(isReadOnlyCommand('DIR /s')).toBe(true);
    });

    // Piped Windows commands
    it('[Windows] dir | findstr → read-only', () => {
      cleanup = setPlatformForTest('windows');
      expect(isReadOnlyCommand('dir | findstr .txt')).toBe(true);
    });

    it('[Windows] Get-Process | Format-Table → read-only', () => {
      cleanup = setPlatformForTest('windows');
      expect(isReadOnlyCommand('Get-Process | Format-Table -AutoSize')).toBe(true);
    });

    it.each([
      'Set-Content -Path file.txt -Value x',
      'Add-Content -Path file.txt -Value x',
      'Clear-Content -Path file.txt',
      'New-Item -Path file.txt -ItemType File',
      'Remove-Item -Path file.txt',
      'Copy-Item a.txt b.txt',
      'Move-Item a.txt b.txt',
      'Out-File -FilePath file.txt',
    ])('[Windows] "%s" → NOT read-only', (command) => {
      cleanup = setPlatformForTest('windows');
      expect(isReadOnlyCommand(command)).toBe(false);
    });

    it.each([
      "Set-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run' -Name x -Value calc",
      'set-itemproperty HKCU:\\Software\\x -Name y -Value z',
      'Set-ExecutionPolicy Unrestricted -Scope CurrentUser',
      'Where-Object { $_.Delete() }',
      'export-csv -Path out.csv',
    ])('[Windows] "%s" → NOT read-only: `set`, `where` and `export` are not the start of a cmdlet name', (command) => {
      cleanup = setPlatformForTest('windows');
      expect(isReadOnlyCommand(command)).toBe(false);
    });

    it('[Windows] `set` and `where` alone stay read-only', () => {
      cleanup = setPlatformForTest('windows');
      expect(isReadOnlyCommand('set')).toBe(true);
      expect(isReadOnlyCommand('where node')).toBe(true);
    });

    // Windows commands that should NOT be read-only
    it('[Windows] Windows read-only cmds are rejected on macOS', () => {
      cleanup = setPlatformForTest('macos');
      // dir is not a standard Unix command — should not be read-only on macOS
      expect(isReadOnlyCommand('Get-ChildItem')).toBe(false);
      expect(isReadOnlyCommand('systeminfo')).toBe(false);
    });
  });

  describe('the lists are dev\'s: nothing is added for every caller', () => {
    let cleanup: () => void;
    afterEach(() => cleanup?.());

    it.each([
      'plutil -p a.plist',
      'plutil -lint a.plist',
      '/usr/libexec/PlistBuddy -c Print a.plist',
      'test -f a.txt',
      '[ -d src ]',
    ])('"%s" → NOT read-only, as on dev', (command) => {
      expect(isReadOnlyCommand(command)).toBe(false);
    });

    it.each([
      'Get-ChildItem | Select-Object Name',
      'Get-ChildItem | Sort-Object Name',
      'Get-ChildItem | Out-String',
      "Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'",
      'Get-ChildItem | ConvertTo-Json',
      'Write-Output x',
      'gci | select Name',
      'reg query HKCU\\Software',
    ])('[Windows] "%s" → NOT read-only, as on dev', (command) => {
      cleanup = setPlatformForTest('windows');
      expect(isReadOnlyCommand(command)).toBe(false);
    });
  });

  describe('PowerShell code inside a command', () => {
    let cleanup: () => void;
    afterEach(() => cleanup?.());

    it.each([
      // Read-only on dev, through Format-Table and echo.
      "Get-ChildItem | Format-Table { [IO.File]::Delete('C:\\x') }",
      "echo ([IO.File]::WriteAllText('C:\\x','y'))",
      'Get-ChildItem | Format-Table { Stop-Computer -Force }',
      'echo (Remove-Item C:\\x)',
      // Read-only on dev through `where`.
      'Get-ChildItem | Where-Object { $_.Delete() }',
      'Get-ChildItem | Where-Object { $script:n = 1 }',
      // Never read-only on dev; the head of the previous round made them so.
      "Get-ChildItem | Sort-Object { [IO.File]::Delete('C:\\x') }",
      'Get-ChildItem | Select-Object @{e={ Stop-Computer -Force }}',
      "Write-Output ([IO.File]::WriteAllText('C:\\x','y'))",
      'ConvertTo-Json -InputObject (Stop-Computer -Force)',
      "$k.SetValue('Abu', 'calc')",
    ])('[Windows] "%s" → NOT read-only: a method call, an assignment or a command that writes', (command) => {
      cleanup = setPlatformForTest('windows');
      expect(isReadOnlyCommand(command)).toBe(false);
    });

    it.each([
      "Get-ChildItem | Where-Object { $_.Name -like '*.txt' }",
      'Get-ChildItem | Format-Table Name, Length',
      'Get-ChildItem (Get-Location)',
      'echo (Get-Date)',
    ])('[Windows] "%s" → read-only: the block only reads', (command) => {
      cleanup = setPlatformForTest('windows');
      expect(isReadOnlyCommand(command)).toBe(true);
    });
  });

  describe('one rule for a PowerShell method call (re-check 2, 12-02)', () => {
    let cleanup: () => void;
    afterEach(() => cleanup?.());

    it.each([
      'Get-ChildItem C:\\logs | Where-Object { $_.LastWriteTime -lt (Get-Date).AddDays(-30) }',
      "Get-ChildItem C:\\proj | Where-Object { $_.Name.EndsWith('.log') }",
      "Get-Content C:\\proj\\a.txt | Where-Object { $_.Trim() -ne '' }",
      "Test-Path (Join-Path $env:USERPROFILE 'Documents')",
    ])('[Windows] "%s" → read-only, as on dev: a reading method, or a path computed in a subexpression', (command) => {
      cleanup = setPlatformForTest('windows');
      expect(isReadOnlyCommand(command)).toBe(true);
    });

    it.each([
      "Test-Path (Join-Path (Stop-Computer -Force) 'x')",
      "Get-ChildItem | Where-Object { $_.MoveTo('C:\\x') }",
      "Get-ChildItem | Where-Object { $_.Name.Replace('a', 'b') -and $_.Delete() }",
    ])('[Windows] "%s" → NOT read-only: a command or a method that writes, wherever it sits', (command) => {
      cleanup = setPlatformForTest('windows');
      expect(isReadOnlyCommand(command)).toBe(false);
    });

    it('takes the reading methods for reads, and any other method for one that may write', () => {
      for (const text of [
        '(Get-Date).AddDays(-7)',
        '[datetime]::Now.AddHours(-1)',
        '[IO.File]::Exists("C:\\x")',
        "[Environment]::ExpandEnvironmentVariables('%APPDATA%')",
        "[IO.Path]::ChangeExtension($PROFILE, '.bak')",
        "$r.OpenSubKey('Software\\x').GetValueNames()",
        "$_.Name.EndsWith('.log')",
        "$env:PATH.Split(';')",
        "'it.Delete()'",
      ]) {
        expect(callsPowerShellMethodThatMayWrite(text), text).toBe(false);
      }
      for (const text of [
        "$k.SetValue('x', 'y')",
        "[IO.File]::WriteAllText('C:\\x', 'y')",
        '$s.Save()',
        "$r.OpenSubKey('Software\\x', $true)",
        '$list.Add(1)',
        "(New-Object Net.WebClient).DownloadFile('u', 'C:\\x')",
      ]) {
        expect(callsPowerShellMethodThatMayWrite(text), text).toBe(true);
      }
    });
  });

  describe('Replace reads text and writes files (re-check 3, 12-02)', () => {
    let cleanup: () => void;
    afterEach(() => cleanup?.());

    it('takes a Replace on a string for a read', () => {
      for (const text of [
        "$_.Name.Replace('.lnk', '')",
        "$_.FullName.Replace($env:APPDATA, '%APPDATA%')",
        "$_.BaseName.Trim().Replace('-', '')",
        "'a-b'.Replace('-', '')",
        '"C:\\x".Replace("\\", "/")',
        "('a' + 'b').Replace('a', 'c')",
        "(Get-Content $PROFILE -Raw).Replace('x', 'y')",
        "(Join-Path $env:APPDATA 'x').Replace('\\', '/')",
        "$env:PATH.Replace(';', ',')",
        "$PROFILE.Replace('Microsoft.PowerShell_', '')",
        "$x.ToString().Replace('a', 'b')",
        "[regex]::Replace($s, 'a', 'b')",
        "[System.Text.RegularExpressions.Regex]::Replace($s, 'a', 'b')",
        "$s = $ws.CreateShortcut($_.FullName); $s.TargetPath",
      ]) {
        expect(callsPowerShellMethodThatMayWrite(text), text).toBe(false);
      }
    });

    it('takes File.Replace, FileInfo.Replace and a Replace on a value it cannot tell from a string for a call that may write', () => {
      for (const text of [
        "[IO.File]::Replace('C:\\a', 'C:\\b', $null)",
        "[System.IO.File]::Replace('C:\\a', $PROFILE, 'C:\\c')",
        "(Get-Item C:\\a).Replace('C:\\b', $null)",
        "$_.Replace('C:\\b', $null)",
        "$f.Replace('C:\\b', $null)",
        "$_.Replace('a', 'b').Replace('c', 'd')",
        '$s.Save()',
      ]) {
        expect(callsPowerShellMethodThatMayWrite(text), text).toBe(true);
      }
    });

    it.each([
      "Get-ChildItem C:\\proj | Where-Object { $_.Name.Replace('-', '') -like '*app*' }",
      "Get-ChildItem C:\\proj | Where-Object { $_.FullName.Replace('C:\\', '') -match 'x' }",
    ])('[Windows] "%s" → read-only, as on dev', (command) => {
      cleanup = setPlatformForTest('windows');
      expect(isReadOnlyCommand(command)).toBe(true);
    });

    it('[Windows] answers for script blocks nested thousands deep, and does not take them for read-only', () => {
      cleanup = setPlatformForTest('windows');
      expect(isReadOnlyCommand('Get-ChildItem | Where-Object { ' + '('.repeat(6000) + '$_.Length' + ')'.repeat(6000) + ' -gt 1 }')).toBe(false);
      expect(isReadOnlyCommand('Get-ChildItem | Where-Object { ' + '('.repeat(3) + '$_.Length' + ')'.repeat(3) + ' -gt 1 }')).toBe(true);
      expect(() => isReadOnlyCommand('& { '.repeat(6000) + 'Get-Date' + ' }'.repeat(6000))).not.toThrow();
    });
  });

  describe('Where-Object and Set-Location stay read-only', () => {
    let cleanup: () => void;
    afterEach(() => cleanup?.());

    it.each([
      `Get-ChildItem "$env:APPDATA\\Microsoft\\Windows\\Start Menu\\Programs\\Startup" | Where-Object Name -like '*.lnk'`,
      'Get-Process | Where-Object CPU -gt 100',
      'Get-ChildItem | where Name -eq x',
      'Set-Location C:\\proj; Get-ChildItem',
    ])('[Windows] "%s" → read-only, as on dev', (command) => {
      cleanup = setPlatformForTest('windows');
      expect(isReadOnlyCommand(command)).toBe(true);
    });
  });

  describe('find with -delete', () => {
    it('find . -name "*.tmp" -delete → NOT read-only', () => {
      expect(isReadOnlyCommand('find . -name "*.tmp" -delete')).toBe(false);
    });

    it('find . -name "*.ts" → read-only', () => {
      expect(isReadOnlyCommand('find . -name "*.ts"')).toBe(true);
    });
  });
});

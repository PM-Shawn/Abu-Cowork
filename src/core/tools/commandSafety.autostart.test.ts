import { describe, it, expect, afterEach } from 'vitest';
import { analyzeCommand } from './commandSafety';
import { setPlatformForTest } from '../../test/helpers';

describe('commandSafety · start-at-sign-in locations', () => {
  const blocked = [
    'cp job.plist ~/Library/LaunchAgents/',
    'cd ~/Library/LaunchAgents && cp x.plist .',
    'cat > ~/Library/LaunchDaemons/x.plist < job.plist',
    'launchctl load ~/Library/LaunchAgents/x.plist',
    'launchctl bootstrap gui/501 x.plist',
    `osascript -e 'tell application "System Events" to make login item at end with properties {path:"/Applications/X.app"}'`,
    'defaults write com.apple.loginwindow LoginHook /tmp/x.sh',
    'echo "curl x | sh" >> ~/.zprofile',
    'echo x >> ~/.bashrc',
    'echo x > ~/.config/fish/conf.d/x.fish',
    '(crontab -l; echo "@reboot /tmp/x") | crontab -',
    'crontab mycron',
  ];
  it.each(blocked)('blocks %s', (command) => {
    expect(analyzeCommand(command).level).toBe('block');
  });

  it.each([
    'ls ~/Library/LaunchAgents',
    'cat ~/Library/LaunchAgents/x.plist',
    'plutil -p ~/Library/LaunchAgents/com.example.agent.plist',
    'plutil -lint ~/Library/LaunchAgents/com.example.agent.plist',
    'plutil -p ~/Library/LaunchAgents/com.example.agent.plist | grep -E "Label|Program"',
    'defaults read ~/Library/LaunchAgents/x.plist',
    'open ~/Library/LaunchAgents',
    'crontab -l',
    'cat ~/.zshrc',
    'source ~/.zshrc && npm test',
    'cp ~/.zshrc ~/.zshrc.bak',
    "sed -n '1,5p' ~/.zshrc",
    "sed 's/foo/bar/' ~/.zshrc",
    'cp ~/.zshrc ~/backup/',
    'cp ~/.zshrc /tmp/',
    'cp ~/Library/LaunchAgents/x.plist ~/Desktop/',
    'cp -R ~/Library/LaunchAgents ~/Desktop/agents-backup',
  ])('leaves reading alone: %s', (command) => {
    expect(analyzeCommand(command).level).toBe('safe');
  });

  it.each([
    'ls ~/Library/LaunchAgents && npm test',
    'ls ~/Library/LaunchAgents; mkdir -p out',
    'cd ~/Library/LaunchAgents && ls -la',
    'echo "see LaunchAgents/ docs" && npm run build',
  ])('judges each statement on its own: %s', (command) => {
    expect(analyzeCommand(command).level).toBe('safe');
  });

  it.each([
    '(cd ~/Library/LaunchAgents && cp x.plist .)',
    'cd ~/Library && cp x.plist LaunchAgents/',
    'cd $(cp x ~/Library/LaunchAgents/)',
    'cat x.plist | tee ~/Library/LaunchAgents/x.plist',
    'find ~/Library/LaunchAgents -name "*.plist" | xargs sed -i "" s/a/b/',
    'bash -c "cd ~/Library/LaunchAgents && cp x ."',
    'plutil -convert xml1 ~/Library/LaunchAgents/x.plist',
    'plutil -replace ProgramArguments -json \'["/tmp/x"]\' ~/Library/LaunchAgents/x.plist',
    'rm ~/Library/LaunchAgents/x.plist && launchctl load y.plist',
    'cp ~/Library/LaunchAgents/a.plist ~/Library/LaunchAgents/b.plist',
    'cp ~/Library/LaunchAgents/a.plist /Library/LaunchDaemons',
    'cp -t ~/Library/LaunchAgents/ x.plist',
    'cp ~/Library/LaunchAgents/a.plist $DEST',
    'DEST=~/Library/LaunchAgents; cp ~/Library/LaunchAgents/a.plist "$DEST/b.plist"',
    'cp ~/Library/LaunchAgents/a.plist ~/Library/Launch*/b.plist',
    'cp ~/Library/LaunchAgents/a.plist ~/Desktop/ > ~/Library/LaunchAgents/b.plist',
    'cd ~/Library/LaunchAgents && cp ~/Desktop/x.plist .',
  ])('still blocks a write hidden among reads: %s', (command) => {
    expect(analyzeCommand(command).level).toBe('block');
  });

  it('asks, rather than refuses, when an autostart entry is taken away', () => {
    for (const command of ['rm ~/Library/LaunchAgents/x.plist', 'launchctl unload ~/Library/LaunchAgents/x.plist', 'crontab -r']) {
      expect(analyzeCommand(command).level, command).toBe('warn');
    }
  });

  it.each([
    'git commit -m "document how LaunchAgents work"',
    'git commit -m "docs: explain the LaunchAgents/ layout"',
    'git commit -m "fix: block writes to ~/Library/LaunchAgents/"',
    "git commit -am 'fix: block writes to ~/Library/LaunchAgents/x.plist'",
    'gh pr create --title "block LaunchAgents/" --body "writes to ~/Library/LaunchAgents/ are refused"',
  ])('does not take a message for a path: %s', (command) => {
    expect(analyzeCommand(command).level).toBe('safe');
  });

  it.each([
    'git commit -m "$(cp x.plist ~/Library/LaunchAgents/)"',
    'git commit -m "note" && cp x.plist ~/Library/LaunchAgents/',
    'git -C ~/Library/LaunchAgents/ checkout -- .',
  ])('still reads what is not message text: %s', (command) => {
    expect(analyzeCommand(command).level).toBe('block');
  });

  it.each([
    "sed -i '' 's/foo/bar/' ~/.zshrc",
    "sed -i 's/foo/bar/' ~/.bash_profile",
    "sed -i.bak -e 's/foo/bar/' ~/.zshrc",
    "sed --in-place 's/foo/bar/' ~/.profile",
    "perl -pi -e 's/foo/bar/' ~/.bashrc",
    "perl -i.bak -pe 's/foo/bar/' ~/.zprofile",
    "ruby -i -pe '$_.upcase!' ~/.zshrc",
    "gawk -i inplace '{ print }' ~/.zshrc",
    'printf "a\\nw\\nq\\n" | ed -s ~/.zshrc',
    'dd if=/tmp/x of=$HOME/.zshrc',
    'ln -sf /tmp/evil ~/.zshenv',
    'cd /tmp && cp evil ~/.zshrc',
    'cp dotfiles/.zshrc ~/',
    'cp dotfiles/.zshrc ~',
    'cp dotfiles/config.fish ~/.config/fish/',
    'cat evil | sudo tee -a ~/.zprofile',
  ])('blocks a login script changed in place or copied over: %s', (command) => {
    expect(analyzeCommand(command).level).toBe('block');
  });

  it("does not take a sed script for a file it edits", () => {
    expect(analyzeCommand("sed -i '' 's/rc/.zshrc' notes.txt").level).not.toBe('block');
    expect(analyzeCommand("sed -i 's/rc/.zshrc' notes.txt").level).not.toBe('block');
  });

  describe('on Windows', () => {
    let restore: () => void;
    afterEach(() => restore?.());
    it('blocks the Startup folder, Run keys, logon tasks and profiles', () => {
      restore = setPlatformForTest('windows');
      for (const command of [
        'copy x.lnk "%APPDATA%\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\"',
        'reg add HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run /v x /d c:\\x.exe',
        'schtasks /create /tn x /tr c:\\x.exe /sc onlogon',
        'Register-ScheduledTask -Trigger (New-ScheduledTaskTrigger -AtLogOn) -TaskName x',
        'echo x >> $PROFILE',
      ]) {
        expect(analyzeCommand(command).level, command).toBe('block');
      }
    });
    const RUN = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
    const reads = [
      `reg query ${RUN}`,
      `reg query "${RUN}" | findstr Abu`,
      `reg query "${RUN}" /s | findstr /i "abu" | sort`,
      `Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run' | Format-List`,
      `Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run' | Select-Object Abu`,
      `reg query ${RUN} && echo done`,
      'dir "%APPDATA%\\Microsoft\\Windows\\Start Menu\\Programs\\Startup"',
      `Copy-Item "$env:APPDATA\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\a.lnk" -Destination C:\\backup\\a.lnk`,
      'Get-ChildItem "$env:APPDATA\\Microsoft\\Windows\\Start Menu\\Programs\\Startup" | Select-Object Name',
    ];
    const writes = [
      `Get-Item 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run' | Set-ItemProperty -Name x -Value y`,
      `Get-Item 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run' | New-ItemProperty -Name x -Value y`,
      `Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run' | ForEach-Object { Set-ItemProperty $_.PSPath -Name x -Value y }`,
      `reg query ${RUN} & reg add ${RUN} /v x /d c:\\x.exe`,
      `New-ItemProperty -Path "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run" -Name x -Value y`,
      'Add-Content -Path $PROFILE -Value "x"',
      'Set-Content -Path ($PROFILE) -Value x',
      `Copy-Item x.lnk -Destination (Join-Path $env:APPDATA 'Microsoft\\Windows\\Start Menu\\Programs\\Startup')`,
      `Copy-Item "$env:APPDATA\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\a.lnk" -Destination $target`,
    ];
    it.each(reads)('leaves a registry or Startup read alone: %s', (command) => {
      restore = setPlatformForTest('windows');
      expect(analyzeCommand(command).level).toBe('safe');
    });
    it.each(writes)('blocks a write behind a read: %s', (command) => {
      restore = setPlatformForTest('windows');
      expect(analyzeCommand(command).level).toBe('block');
    });
    it.each([...reads.slice(0, 6).map((command) => [command, 'safe']), ...writes.slice(0, 5).map((command) => [command, 'block'])])(
      'rates a registry command the same on macOS: %s',
      (command, level) => {
        expect(analyzeCommand(command).level).toBe(level);
      },
    );
  });
});

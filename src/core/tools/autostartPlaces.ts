/**
 * The places a program is started from when the user signs in, read by the
 * file tools (`pathSafety.ts`) and by the command rule (`autostartCommand.ts`),
 * so both refuse the same places.
 */

/**
 * In the home folder on macOS. Writing there makes something run on every
 * start without anyone asking, so no mode writes there.
 */
export const AUTOSTART_PATHS_MAC = [
  'Library/LaunchAgents',
  'Library/LaunchDaemons',
  'Library/Application Support/com.apple.backgroundtaskmanagementagent',
];

/** In the home folder on Windows. */
export const AUTOSTART_PATHS_WIN = [
  'AppData/Roaming/Microsoft/Windows/Start Menu/Programs/Startup',
];

/**
 * The system-wide ones. The file tools refuse every write under these system
 * roots already; a command can still write there with `sudo`, so the command
 * rule names them.
 */
export const SYSTEM_AUTOSTART_PATHS = [
  '/Library/LaunchAgents',
  '/Library/LaunchDaemons',
  'C:/ProgramData/Microsoft/Windows/Start Menu/Programs/Startup',
];

/**
 * The shell login and profile scripts in the home folder, run at every
 * sign-in or new shell, on both systems (Git Bash and PowerShell 7 read them
 * on Windows too). Some are also closed to reads on macOS (`BLOCKED_PATHS` in
 * `pathSafety.ts`).
 */
export const LOGIN_SCRIPT_PATHS = [
  '.zlogin',
  '.zprofile',
  '.zshrc',
  '.zshenv',
  '.bash_login',
  '.bash_profile',
  '.bashrc',
  '.profile',
  '.config/fish',
  '.config/powershell',
];

/**
 * A PowerShell profile (`profile.ps1`, `Microsoft.PowerShell_profile.ps1`,
 * `…ISE_profile.ps1`) in a `WindowsPowerShell` or `PowerShell` folder: found by
 * name, because Documents may be redirected (OneDrive) away from home.
 * `foldedPath` uses `/` and lower case.
 */
export function isPowerShellProfile(foldedPath: string): boolean {
  const parts = foldedPath.split('/');
  const name = parts[parts.length - 1] ?? '';
  const parent = parts[parts.length - 2] ?? '';
  return (parent === 'windowspowershell' || parent === 'powershell')
    && (name === 'profile.ps1' || name.endsWith('_profile.ps1'));
}

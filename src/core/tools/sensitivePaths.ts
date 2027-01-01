/**
 * Paths below the home folder that hold credentials or run at shell start. File tools refuse
 * them (`pathSafety.ts`), and a folder sent to the cloud leaves them out (`uploadExclusions.ts`).
 * No imports: the Electron main process and its scan worker load this file directly.
 */
export const SENSITIVE_HOME_PATHS: readonly string[] = [
  // SSH keys and config
  '.ssh',
  // Cloud credentials
  '.aws',
  '.config/gcloud',
  '.azure',
  '.kube',
  // API keys and tokens
  '.netrc',
  '.npmrc',
  '.pypirc',
  '.docker/config.json',
  // Shell configs (can be used for injection)
  '.bashrc',
  '.bash_profile',
  '.zshrc',
  '.zprofile',
  '.profile',
  '.zshenv',
  // Git credentials
  '.git-credentials',
  '.gitconfig',
  // Application sensitive data
  '.gnupg',
  '.password-store',
  'Library/Keychains',
  'Library/Application Support/Google/Chrome/Default/Login Data',
  'Library/Application Support/Firefox/Profiles',
  // Environment files that may contain secrets
  '.env',
  '.env.local',
  '.env.production',
];

export const WINDOWS_SENSITIVE_HOME_PATHS: readonly string[] = [
  // Windows credential stores
  'AppData/Local/Microsoft/Credentials',
  'AppData/Roaming/Microsoft/Credentials',
  'AppData/Roaming/Microsoft/Protect',
  'AppData/Local/Microsoft/Vault',
  'AppData/Roaming/Microsoft/Vault',
  // PowerShell profiles (can be used for injection)
  'Documents/WindowsPowerShell/Microsoft.PowerShell_profile.ps1',
  'Documents/PowerShell/Microsoft.PowerShell_profile.ps1',
  // Browser credentials
  'AppData/Local/Google/Chrome/User Data/Default/Login Data',
  'AppData/Local/Google/Chrome/User Data/Default/Cookies',
  'AppData/Local/Microsoft/Edge/User Data/Default/Login Data',
  'AppData/Roaming/Mozilla/Firefox/Profiles',
  // Standard dotfile secrets
  '.ssh',
  '.aws',
  '.azure',
  '.kube',
  '.gnupg',
  '.password-store',
  '.npmrc',
  '.netrc',
  '_netrc',
  '.pypirc',
  '.docker/config.json',
  '.git-credentials',
  '.gitconfig',
  '.env',
  '.env.local',
  '.env.production',
];

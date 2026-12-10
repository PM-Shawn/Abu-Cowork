/**
 * The shell that runs commands on macOS and Linux. The command host runs them
 * with `$SHELL -lc`, and with `/bin/zsh` when `SHELL` is not set
 * (`electron/commandHost.cjs`); Windows runs PowerShell whatever `SHELL` says.
 * The command safety rule reads a line as zsh / bash read it, so it needs to
 * know when another shell (fish, `pwsh`) runs it (`autostartCommand.ts`).
 */

import { invoke } from '@tauri-apps/api/core';
import { isWindows } from './platform';

let commandShell: string | null = null;

/** Read `SHELL` through the command host. Call once at app startup, after `initPlatform()`. */
export async function initCommandShell(): Promise<void> {
  if (isWindows()) return;
  const env = await invoke<Record<string, string> | undefined>('get_env_vars', { names: ['SHELL'] });
  commandShell = (env?.SHELL || '/bin/zsh').split('/').pop() || 'zsh';
}

/** The base name of that shell (`zsh`, `bash`, `fish`, …); `null` until `initCommandShell()` has read it, and when it could not. */
export function getCommandShell(): string | null {
  return commandShell;
}

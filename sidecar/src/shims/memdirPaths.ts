/**
 * Sidecar-local replacement for `src/core/memdir/paths.ts`.
 *
 * NEW finding beyond the P1-3a-pre inventory (which only traced STATIC
 * top-of-file imports): `subagentLoop.ts` does a DYNAMIC
 * `await import('../memdir/scan')` mid-function (its "Load and inject
 * persistent memory from memdir" step) — `scan.ts` in turn imports
 * `getMemoryDir` from THIS module, which imports `homeDir` from
 * `@tauri-apps/api/path`. Per the card's hard rule ("no silent no-op shim
 * for anything behavior-bearing"): memory injection is real product
 * behavior (it shapes the subagent's system prompt), and it would
 * otherwise fail on EVERY sidecar-run subagent (not a rare edge case) if
 * left unshimmed — that's a silent, total feature loss, not an acceptable
 * degradation. So this gets a real shim, not a stub.
 *
 * Home comes from `bootstrap.ts`'s `resolveHomeDir()` — the shell's own
 * resolved home passed down as the `ABU_HOME_DIR` spawn env var, falling
 * back to `os.homedir()` (the direct Node equivalent of Tauri's `homeDir()`
 * — sidecar and webview are separate PROCESSES but always siblings on the
 * SAME machine). The env var matters because the shell's home is NOT always
 * the OS home: E2E launches redirect `app.getPath('home')` into an isolated
 * data root (see electron/main.cjs), and both sides must keep resolving the
 * identical `~/.abu/...` paths for the same workspace — the shell and the
 * sidecar both read/write the same memory files across different runs.
 *
 * Project key resolution is shared with `src/core/memdir/paths.ts` so both
 * processes use the same project directory for each workspace.
 *
 * Only `getMemoryDir` is implemented — `getMemoryEntrypoint`/`isMemoryPath`
 * aren't reachable from `subagentLoop.ts`'s call path (verified: it only
 * calls `scanMemoryFiles`/`loadMemoryIndex`, both of which only need
 * `getMemoryDir`), so they're intentionally omitted rather than
 * speculatively duplicated.
 */
import { resolveHomeDir } from '../bootstrap';
import { currentRuntimeHost } from '../runtimeHostContext';
import { resolveProjectKey } from '@/core/memdir/projectKey';

export { sanitizePath } from '@/core/memdir/projectKey';

// joinPath/normalizeSeparators copied verbatim from src/utils/pathUtils.ts
// rather than imported: that module ALSO has an unrelated function
// (ensureParentDir) with a dynamic `await import('@tauri-apps/plugin-fs')`
// — esbuild doesn't tree-shake it away just because this shim only uses
// two of its exports, so importing the real module here would drag the
// whole file (and its Tauri leaf) into the bundle. These two functions are
// tiny and pure; inlining avoids a whole extra SHIM_TARGETS entry for a
// two-line dependency.
function normalizeSeparators(p: string): string {
  return p.replace(/\\/g, '/');
}

export function joinPath(...segments: string[]): string {
  return segments
    .map((s) => normalizeSeparators(s))
    .join('/')
    .replace(/\/{2,}/g, '/');
}

export async function getMemoryDir(workspacePath?: string | null, projectKey?: string): Promise<string> {
  const taskKey = currentRuntimeHost()?.memoryProjectKey;
  const key = taskKey === undefined ? resolveProjectKey(workspacePath, projectKey)
    : resolveProjectKey(null, workspacePath ? taskKey ?? undefined : undefined);
  const home = resolveHomeDir();
  if (key !== undefined) {
    return joinPath(home, '.abu', 'projects', key, 'memory');
  }
  return joinPath(home, '.abu', 'memory');
}

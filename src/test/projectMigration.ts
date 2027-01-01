import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { invoke } from '@tauri-apps/api/core';
import { vi } from 'vitest';
import { sanitizePath } from '@/core/memdir/legacyProjectKey';

const { createProjectHost } = createRequire(import.meta.url)('../../electron/projectHost.cjs') as {
  createProjectHost: (options: { home: string; appDataDir: string; checkpoint: (stage: string) => void }) => {
    start: (paths: string[] | null) => Promise<void>;
    prepare: (workspace: string, options: Record<string, unknown>) => Promise<string | undefined>;
    memory: (command: string, args: unknown) => Promise<unknown>;
  };
};

export const failures = ['copy', 'sources'] as const;

/** Run the real host, replacing only IPC and the external filesystem root. */
export async function withProjectFailure(
  failure: typeof failures[number], workspace: string, run: (home: string) => Promise<void>,
) {
  const parent = resolve('.agent');
  mkdirSync(parent, { recursive: true });
  const home = mkdtempSync(join(parent, 'project-registration-'));
  const ipc = vi.mocked(invoke);
  const previous = ipc.getMockImplementation();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(1_700_000_000_000);
  try {
    const old = join(home, '.abu', 'projects', sanitizePath(workspace), 'memory');
    mkdirSync(old, { recursive: true });
    writeFileSync(join(old, 'note.md'), '---\nname: Saved\n---\ncontent');
    const host = createProjectHost({ home, appDataDir: home, checkpoint(stage) {
      if (failure === 'copy' && stage === 'copied') throw new Error('ENOSPC');
    } });
    await host.start(failure === 'sources' ? null : [workspace]);
    ipc.mockImplementation(async <T>(cmd: string, args?: unknown) => {
      if (cmd === 'project_prepare') {
        const options = args as { workspacePath: string };
        return await host.prepare(options.workspacePath, options) as T;
      }
      if (cmd.startsWith('memory_')) return await host.memory(cmd, args) as T;
      return undefined as T;
    });
    await run(home);
  } finally {
    vi.useRealTimers();
    ipc.mockReset();
    if (previous) ipc.mockImplementation(previous);
    rmSync(home, { recursive: true, force: true });
  }
}

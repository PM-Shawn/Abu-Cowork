import { vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { homeDir } from '@tauri-apps/api/path';
import { invoke } from '@tauri-apps/api/core';
import { exists, readDir, readTextFile } from '@tauri-apps/plugin-fs';
import { _resetCachedHome } from '@/core/memdir/paths';

const { createProjectHost } = createRequire(import.meta.url)('../../electron/projectHost.cjs');

/** Use a separate desktop home and the actual privileged memory handlers for each test. */
export async function memoryFiles() {
  const originalInvoke = vi.mocked(invoke).getMockImplementation()!;
  const originalHome = vi.mocked(homeDir).getMockImplementation()!;
  vi.useFakeTimers({ now: 1700000000000, toFake: ['Date'] });
  mkdirSync(resolve('.agent'), { recursive: true });
  const home = mkdtempSync(resolve('.agent/memory-files-'));
  vi.mocked(homeDir).mockResolvedValue(home);
  _resetCachedHome();
  const host = createProjectHost({ home, appDataDir: home });
  await host.start([]);
  vi.mocked(exists).mockImplementation(async path => existsSync(path));
  vi.mocked(readDir).mockImplementation(async dir => readdirSync(dir, { withFileTypes: true }).map(entry => ({
    name: entry.name, isDirectory: entry.isDirectory(), isFile: entry.isFile(), isSymlink: entry.isSymbolicLink(),
  })));
  vi.mocked(readTextFile).mockImplementation(async path => readFileSync(path, 'utf8'));
  vi.mocked(invoke).mockImplementation(async (cmd, args) => {
    if (cmd === 'project_prepare') return host.prepare((args as { workspacePath: string }).workspacePath, args);
    if (cmd === 'project_delete') return host.delete(args);
    if (cmd === 'project_private') return host.makePrivate(args);
    return host.memory(cmd, args);
  });
  function keys() {
    return readdirSync(home, { recursive: true, encoding: 'utf8' }).filter(name => /\.md$/i.test(name))
      .map(name => join(home, name).replaceAll('\\', '/')).sort();
  }
  return {
    keys,
    has: existsSync,
    get: (path: string) => readFileSync(path, 'utf8'),
    set(path: string, text: string) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text);
    },
    snapshot: () => keys().map(path => [path, readFileSync(path, 'utf8')]),
    dispose() {
      vi.useRealTimers();
      vi.mocked(invoke).mockImplementation(originalInvoke);
      vi.mocked(homeDir).mockImplementation(originalHome);
      for (const operation of [exists, readDir, readTextFile]) vi.mocked(operation).mockReset();
      _resetCachedHome();
      rmSync(home, { recursive: true, force: true });
    },
  };
}

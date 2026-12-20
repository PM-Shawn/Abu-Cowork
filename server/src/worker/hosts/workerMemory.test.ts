import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { testDir } from '../../testing/fixtures';
import { getI18n } from '@/i18n';
import type { RuntimeHost } from '@/core/agent/runtimeHost';
import { runtimeHostContext } from '../../../../sidecar/src/runtimeHostContext';
import { loadMemoryIndex, scanMemoryFilesAt } from '../../../../sidecar/src/shims/memdirScan';
import { memoryTarget, validMemoryFilename, withMemoryLock, workerMemoryTools } from './workerMemory';

it('excludes a second SQLite writer through the asynchronous work and releases it afterwards', async () => {
  const dir = testDir();
  const second = new DatabaseSync(join(dir.path, 'memory-lock.db'));
  try {
    second.exec('PRAGMA busy_timeout=0');
    await withMemoryLock(dir.path, async () => {
      await Promise.resolve();
      expect(() => second.exec('BEGIN IMMEDIATE')).toThrow(/locked/);
    });
    second.exec('BEGIN IMMEDIATE; COMMIT');
  } finally {
    second.close();
    dir.remove();
  }
});

it.each(['../note.md', '/note.md', 'a\\note.md', 'MEMORY.md', 'Memory.md', '.abu-sync-note.md', 'a.txt'])(
  'rejects model filename %s', async name => {
    expect(validMemoryFilename(name)).toBe(false);
    const tools = workerMemoryTools({ request: async (): Promise<never> => { throw new Error('Unexpected request'); } });
    const update = tools.find(tool => tool.name === 'update_memory')!;
    for (const action of ['edit', 'delete']) {
      expect(await update.execute({ filename: name, action, content: 'test' })).toBe(getI18n().toolResult.memory.invalidFilename);
    }
  },
);

it('restricts writes to direct memory files in the two run directories', async () => {
  const dir = testDir();
  try {
    const root = join(dir.path, '.abu');
    const memory = join(root, 'projects', 'project', 'memory');
    mkdirSync(memory, { recursive: true });
    const check = (file: string) => memoryTarget(dir.path, 'project', file);
    for (const file of [join(memory, 'new.md'), join(root, 'memory', 'note.md'), join(memory, 'MEMORY.md')]) {
      expect(await check(file)).toBe(true);
    }
    for (const name of ['SOUL.md', 'skills/a.md', 'agents/a.md', 'projects/other/memory/a.md', 'memory/nested/a.md']) {
      expect(await check(join(root, name))).toBe(false);
    }
    writeFileSync(join(root, 'SOUL.md'), 'protected');
    symlinkSync(join(root, 'SOUL.md'), join(memory, 'link.md'));
    expect(await check(join(memory, 'link.md'))).toBe(false);
  } finally { dir.remove(); }
});

it('follows a link to the server data folder and refuses a linked memory folder', async () => {
  const dir = testDir();
  try {
    const data = join(dir.path, 'data');
    const memory = join(data, 'home', '.abu', 'memory');
    mkdirSync(memory, { recursive: true });
    writeFileSync(join(memory, 'note.md'), '---\nname: note\n---\nNote');
    writeFileSync(join(memory, '.abu-sync-temp.md'), '---\nname: hidden\n---\nIncomplete note');
    const home = join(dir.path, 'linked', 'home');
    symlinkSync(data, join(dir.path, 'linked'));
    const projects = join(data, 'home', '.abu', 'projects', 'project');
    mkdirSync(projects, { recursive: true });
    symlinkSync(memory, join(projects, 'memory'));
    const linked = join(home, '.abu', 'projects', 'project', 'memory');

    expect(await memoryTarget(home, 'project', join(home, '.abu', 'memory', 'note.md'))).toBe(true);
    expect(await memoryTarget(home, 'project', join(linked, 'note.md'))).toBe(false);

    const host = { memoryProjectKey: 'project', directories: { homeDir: home } } as unknown as RuntimeHost;
    await runtimeHostContext.run(host, async () => {
      expect(await scanMemoryFilesAt(join(home, '.abu', 'memory'))).toMatchObject([{ filename: 'note.md' }]);
      await expect(scanMemoryFilesAt(linked)).rejects.toThrow('Invalid memory directory');
      expect(await loadMemoryIndex()).toBe('');
      symlinkSync(join(memory, 'note.md'), join(memory, 'MEMORY.md'));
      await expect(loadMemoryIndex()).rejects.toThrow('MEMORY.md');
    });
    symlinkSync(home, join(data, 'other'));
    expect(await memoryTarget(join(data, 'other'), null, join(data, 'other/.abu/memory/note.md'))).toBe(false);
  } finally { dir.remove(); }
});

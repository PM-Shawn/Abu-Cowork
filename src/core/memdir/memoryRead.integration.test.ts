import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { exists, readDir, readTextFile } from '@tauri-apps/plugin-fs';
import { memoryFiles, resetMemoryFiles } from '@/test/memoryFiles';
import { updateMemoryTool } from '@/core/tools/definitions/memoryToolSpecs';
import { createRecallTool, readMemoryTool } from '@/core/tools/definitions/recallSpecs';
import { getMemoryDir } from './paths';
import { _resetScanCache, loadMemoryIndex, readMemory, scanMemory, scanMemoryFiles } from './scan';
import { findRelevantMemories } from './relevance';
import { publicMemoryFilename } from './findMemory';
import { migrateMemdirIfNeeded, migrateWorkspaceIfNeeded } from './migrate';
import { clearAllMemories, deleteMemory, setMemoryDescription, setMemoryPrivate, touchMemory, writeMemory } from './write';
import { MAX_MEMORY_FILES, PRIVATE_MEMORY_DESCRIPTION, PRIVATE_MEMORY_NAME } from './types';

vi.mock('../agent/ports/settingsReader', () => ({
  getSettingsReader: () => ({ getSnapshot: () => ({ safety: { enableContentGuard: true, bypass: [] } }) }),
}));

const context = { workspacePath: '/work/demo' };
const filename = 'note.md';
const note = '---\nname: topic\ncreated: 1\nupdated: 1\n---\nGLOBAL_BODY';
let files: Map<string, string>;
let global: string;
let project: string;

beforeEach(async () => {
  files = memoryFiles();
  _resetScanCache();
  global = await getMemoryDir(null);
  project = await getMemoryDir(context.workspacePath);
});
afterEach(resetMemoryFiles);

describe('memory read states', () => {
  it.each(['invalid', 'directory', 'file'])('stops at a project %s failure for all named operations', async reason => {
    files.set(global + '/note.md', note);
    files.set(project + '/note.md', reason === 'invalid' ? 'plain text' : note.replace('GLOBAL', 'PROJECT'));
    const before = new Map(files);
    const list = vi.mocked(readDir).getMockImplementation()!;
    const read = vi.mocked(readTextFile).getMockImplementation()!;
    vi.mocked(readDir).mockImplementation(async dir => {
      if (dir === project && reason === 'directory') throw new Error('EACCES: permission denied');
      return list(dir);
    });
    vi.mocked(readTextFile).mockImplementation(async path => {
      if (path === project + '/note.md' && reason === 'file') throw new Error('ENOENT: disappeared after listing');
      return read(path);
    });
    for (const action of ['read', 'edit', 'delete']) {
      const result = action === 'read' ? await readMemoryTool.execute({ filename }, context)
        : await updateMemoryTool.execute({ action, filename, content: 'changed' }, context);
      expect.soft(result).toMatch(/no changes/i);
      expect.soft(files).toEqual(before);
    }
  });

  it('checks exact names outside the list limit', async () => {
    for (let i = 0; i < MAX_MEMORY_FILES; i++) files.set(project + '/' + i + '.md', note);
    files.set(project + '/note.md', note.replace('GLOBAL', 'PROJECT'));
    files.set(global + '/note.md', note);
    files.set(project + '/MEMORY.md', note);
    expect(await readMemoryTool.execute({ filename }, context)).toContain('PROJECT_BODY');
    for (const name of ['Note.md', '../note.md', 'MEMORY.md']) {
      expect(await readMemory(project, name)).toEqual({ status: 'missing' });
    }
  });

  it('reports a failed delete if the file becomes unreadable after lookup', async () => {
    files.set(global + '/note.md', note);
    vi.mocked(readTextFile).mockResolvedValueOnce(note).mockRejectedValueOnce(new Error('EACCES: denied'));
    expect(await updateMemoryTool.execute({ action: 'delete', filename }, { workspacePath: '' })).toMatch(/no changes/i);
    expect(files.get(global + '/note.md')).toBe(note);
  });

  it.each([
    new Error("Error invoking remote method 'tauri:invoke': Error: ENOENT: no such file or directory, scandir '/a/memory'"),
    Object.assign(new Error('directory'), { code: 'ENOTDIR' }),
  ])('recognizes a missing directory and saves the first memory into it', async error => {
    vi.mocked(readDir).mockRejectedValue(error);
    expect(await scanMemory(null)).toEqual({ status: 'missing', headers: [], withheld: [] });
    expect(await readMemory(global, filename)).toEqual({ status: 'missing' });
    const saved = await writeMemory({ name: 'one', type: 'user', description: '', content: 'body' });
    expect(files.get(global + '/' + saved)).toContain('body');
  });

  it('recognizes a directory the desktop host may not list', async () => {
    vi.mocked(readDir).mockRejectedValue(
      new Error("Error invoking remote method 'tauri:invoke': Error: EACCES: permission denied, scandir '/a/no such file or directory'"));
    expect(await scanMemory(null)).toEqual({ status: 'unreadable', headers: [], withheld: [] });
  });

  it.each(['invalid', 'unreadable'])('rejects changes from settings to an %s file', async reason => {
    files.set(global + '/note.md', reason === 'invalid' ? 'plain text' : note);
    const before = new Map(files);
    if (reason === 'unreadable') vi.mocked(readTextFile).mockRejectedValue(new Error('EACCES: permission denied'));
    await expect.soft(deleteMemory(filename)).rejects.toThrow('Cannot read memory file');
    await expect.soft(setMemoryPrivate(filename, true)).rejects.toThrow('Cannot read memory file');
    await expect.soft(setMemoryDescription(filename, 'topic')).rejects.toThrow('Cannot read memory file');
    expect(files).toEqual(before);
  });

  it('blocks writes, clearing and both migrations when a directory cannot be listed', async () => {
    vi.mocked(readDir).mockRejectedValue(new Error('EACCES: denied'));
    await expect.soft(writeMemory({ name: 'one', type: 'user', description: '', content: 'body' })).rejects.toThrow();
    await expect.soft(publicMemoryFilename(null, 'one', 'user', 'user_manual')).rejects.toThrow();
    await expect.soft(clearAllMemories(null)).rejects.toThrow();
    expect(await updateMemoryTool.execute({ action: 'clear' }, context)).toMatch(/no changes/i);
    vi.mocked(exists).mockClear();
    vi.mocked(readTextFile).mockClear();
    await migrateMemdirIfNeeded();
    await migrateWorkspaceIfNeeded(context.workspacePath);
    expect(exists).not.toHaveBeenCalled();
    expect(readTextFile).not.toHaveBeenCalled();
    expect(files.size).toBe(0);
  });

  it('withholds malformed and unreadable files by link target and clears only valid records', async () => {
    files.set(global + '/bad.md', '---\nname: bad\nprivate: unknown\n---\nsecret');
    files.set(global + '/open.md', '---\nname: open');
    files.set(global + '/locked.md', note);
    files.set(global + '/note.md', note);
    const read = vi.mocked(readTextFile).getMockImplementation()!;
    vi.mocked(readTextFile).mockImplementation(async path => {
      if (path === global + '/locked.md') throw new Error('EACCES: denied');
      return read(path);
    });
    files.set(global + '/MEMORY.md', '- [bad.md](note.md) keep\n- [b](bad.md) hide\n- [c](open.md) hide\n- [d](locked.md) hide');
    expect(await loadMemoryIndex(null)).toBe('- [bad.md](note.md) keep');
    expect((await scanMemory(null)).withheld).toEqual(['bad.md', 'open.md', 'locked.md']);
    expect(await clearAllMemories(null)).toBe(1);
    expect(files.size).toBe(4);
  });

  it.each(['relevance', 'recall'])('checks privacy again for %s previews', async mode => {
    files.set(global + '/note.md', note);
    vi.mocked(readTextFile).mockResolvedValueOnce(note);
    files.set(global + '/note.md', note.replace('created:', 'private: YES\ncreated:'));
    const result = mode === 'recall' ? await createRecallTool(async () => []).execute({ query: 'topic' }, { workspacePath: '' })
      : await findRelevantMemories('topic', null);
    expect(JSON.stringify(result)).not.toContain('GLOBAL_BODY');
  });

  it('changes only the header when field names and separators occur in the body', async () => {
    const body = '\r\nprivate: false\r\nupdated: 77\r\naccessCount: 8\r\ndescription: test\r\n---\r\n';
    const path = global + '/note.md';
    files.set(path, '---\r\nname: note\r\n---\r\n' + body);
    await setMemoryPrivate(filename, true);
    await setMemoryDescription(filename, 'price $& $$ $1');
    await touchMemory(path);
    expect(files.get(path)?.endsWith(body)).toBe(true);
    expect(await readMemory(global, filename)).toMatchObject({
      status: 'found', header: { private: true, description: 'price $& $$ $1', accessCount: 1, updated: 1700000000000 },
    });
  });
});

describe('memory field boundaries', () => {
  it('preserves a legacy separator in the name when inserting a missing description', async () => {
    const path = global + '/note.md';
    files.set(path, '---\nname: topic\n---\nmore\ntype: user\nsource: user_manual\ncreated: 1\nupdated: 1\naccessCount: 0\nprivate: true\n---\nbody');
    await setMemoryDescription(filename, 'price $$');
    await touchMemory(path);
    expect(await readMemory(global, filename)).toMatchObject({
      status: 'found', header: { description: 'price $$', private: true, accessCount: 1 }, content: 'body',
    });
  });

  it.each(['topic '.repeat(180), 'topic\n---\nmore', 'topic\n- [x](x) — y', 'topic\n'.repeat(35)])(
    'keeps private content out of previews for old and newly saved files %#', async description => {
      const tail = 'type: user\nsource: agent_explicit\ncreated: 1\nupdated: 1\naccessCount: 0\nprivate: true\n---\n\nPRIVATE_BODY';
      files.set(global + '/legacy.md', '---\nname: salary\ndescription: ' + description + '\n' + tail);
      await writeMemory({ name: 'salary new', description, content: 'PRIVATE_BODY', type: 'user', private: true });
      expect((await scanMemoryFiles(null)).map(h => h.private)).toEqual([true, true]);
      expect(JSON.stringify(await findRelevantMemories('salary topic', null))).not.toContain('PRIVATE_BODY');
      expect((await loadMemoryIndex(null)).split('\n').filter(line => line.startsWith('- '))).toHaveLength(1);
      expect(await readMemory(global, 'legacy.md')).toMatchObject({ status: 'found', content: 'PRIVATE_BODY' });
    });

  it('normalizes line separators in names and descriptions only', async () => {
    const text = 'one\r\n\n---\u2028\u2029two\rthree';
    const file = await writeMemory({ name: text, description: text, type: 'user', content: text });
    expect((await scanMemoryFiles(null))[0]).toMatchObject({ name: 'one --- two three', description: 'one --- two three' });
    await setMemoryDescription(file, 'literal $&\r\n- [x](x) — y');
    expect((await scanMemoryFiles(null))[0].description).toBe('literal $& - [x](x) — y');
    expect(files.get(global + '/' + file)).toContain(text);
    expect(await loadMemoryIndex(null)).not.toContain('\n- [x]');
  });

  it.each(['first', 'first second'])('removes body-derived defaults when making "%s" private', async value => {
    files.set(global + '/note.md', '---\nname: ' + value + '\ndescription: ' + value + '\n---\nfirst\nsecond');
    await updateMemoryTool.execute({ action: 'edit', filename, private: true, content: 'new body' }, { workspacePath: '' });
    expect((await scanMemoryFiles(null))[0]).toMatchObject({ name: PRIVATE_MEMORY_NAME, description: PRIVATE_MEMORY_DESCRIPTION });
  });
});

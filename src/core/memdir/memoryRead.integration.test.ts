import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, relative } from 'node:path';
import { createLibraryWatcher, createLibraryTransfers } from '../../../electron/cloud/libraryWatcher.cjs';
import { createLibrarySync, newLibraryState } from '../cloud/librarySync';
import { invoke } from '@tauri-apps/api/core';
import { readDir } from '@tauri-apps/plugin-fs';
import { getI18n } from '@/i18n';
import { memoryFiles } from '@/test/memoryFiles';
import { readMemory as readSidecarMemory } from '../../../sidecar/src/shims/memdirScan';
import type { LLMAdapter } from '@/core/llm/adapter';
import { memoryRequestAdapter, type MemoryRequest } from './requestMemory';
import { retryMemoryAudit } from './memoryAudit';
import { memoryHash, privateFilename } from './privateMemory';
import type { StageMemoryChange } from './write';
import { updateMemoryTool } from '@/core/tools/definitions/memoryToolSpecs';
import { createRecallTool, readMemoryTool } from '@/core/tools/definitions/recallSpecs';
import { getMemoryDir } from './paths';
import { _resetScanCache, loadMemoryIndex, readMemory, readMemoryFile, scanMemory, scanMemoryFiles, scanMemoryFilesCached } from './scan';
import { findRelevantMemories } from './relevance';
import { publicMemoryFilename } from './findMemory';
import { migrateMemdirIfNeeded, migrateWorkspaceIfNeeded } from './migrate';
import { clearAllMemories, deleteMemory, setMemoryDescription, setMemoryPrivate, snapshotMemories, touchMemory, writeMemory } from './write';
import { MAX_MEMORY_FILES, PRIVATE_MEMORY_DESCRIPTION, PRIVATE_MEMORY_NAME } from './types';

vi.mock('../agent/ports/settingsReader', () => ({
  getSettingsReader: () => ({ getSnapshot: () => ({ safety: { enableContentGuard: true, bypass: [] } }) }),
}));

/** `recall` where there is no past conversation. */
const recallMemories = createRecallTool(async () => [], {
  mayOpen: () => true,
  read: async () => { throw new Error('Unexpected read'); },
  search: async () => ({ hits: [], failed: false }),
});
const context = { workspacePath: '/work/demo' };
const filename = 'note.md';
const note = '---\nname: topic\ncreated: 1\nupdated: 1\n---\nGLOBAL_BODY';
let files: Awaited<ReturnType<typeof memoryFiles>>;
let global: string;
let project: string;

beforeEach(async () => {
  files = await memoryFiles();
  _resetScanCache();
  global = await getMemoryDir(null);
  project = await getMemoryDir(context.workspacePath);
});
afterEach(() => files.dispose());

describe('memory read states', () => {
  it.each(['recall', 'read_memory'])('keeps a server deletion after %s during pairing and daily sync', async tool => {
    files.set(project + '/' + filename, note);
    const root = dirname(global);
    const path = relative(root, project + '/' + filename).replaceAll('\\', '/');
    const from = 'projects/old/memory/' + filename;
    files.set(root + '/' + from, note);
    const watcher = createLibraryWatcher(root);
    const journal = createLibraryTransfers(root);
    const before = watcher.snapshot();
    await journal.record([{ from, path, sha256: memoryHash(note), rename: false }]);
    const result = tool === 'recall' ? await recallMemories.execute({ query: 'topic' }, context)
      : await readMemoryTool.execute({ filename }, context);
    expect(result).toContain('GLOBAL_BODY');
    expect(files.get(project + '/' + filename)).toContain('accessCount: 1');
    const current = watcher.snapshot();
    expect.soft(journal.initial(current).find(item => item.path === path)).toMatchObject({ migrated: true });
    for (const state of [newLibraryState(before), newLibraryState(before.filter(item => item.path !== path))]) {
      const sent: string[] = [];
      const removed: string[] = [];
      const hlc = { time: 200, counter: 1, deviceId: 'other' };
      const sync = createLibrarySync('desktop', () => 999, {
        snapshot: async () => ({ files: current, transfers: journal.since(0) }),
        pull: async () => ({ changes: [{ path, hlc, deleted: true }], cursor: hlc, transfers: [] }),
        push: async changes => { sent.push(...changes.map(item => item.path)); return { ok: true }; },
        apply: async item => { if (item.deleted) removed.push(item.path); },
        upload: async () => 'upload', save: () => {},
      }, state);
      await sync.synchronize();
      expect.soft({ removed, sent }).toEqual({ removed: [path], sent: [] });
    }
  });
  it.each(['invalid', 'directory', 'file'])('stops at a project %s failure for all named operations', async reason => {
    files.set(global + '/note.md', note);
    files.set(project + '/note.md', reason === 'invalid' ? 'plain text' : note.replace('GLOBAL', 'PROJECT'));
    const before = files.snapshot();
    const list = vi.mocked(readDir).getMockImplementation()!;
    const host = vi.mocked(invoke).getMockImplementation()!;
    vi.mocked(readDir).mockImplementation(async dir => {
      if (dir === project && reason === 'directory') throw new Error('EACCES: permission denied');
      return list(dir);
    });
    vi.mocked(invoke).mockImplementation(async (command, args) => {
      if (command === 'memory_read' && reason === 'file' && (args as { filePath: string }).filePath === project + '/note.md') {
        throw new Error('ENOENT: disappeared after listing');
      }
      return host(command, args);
    });
    for (const action of ['read', 'edit', 'delete']) {
      const result = action === 'read' ? await readMemoryTool.execute({ filename }, context)
        : await updateMemoryTool.execute({ action, filename, content: 'changed' }, context);
      const t = getI18n().toolResult;
      expect.soft(result).toBe(action === 'read' ? t.recall.memoryReadFailed : t.memory.updateFailed);
      expect.soft(files.snapshot()).toEqual(before);
    }
  });

  it('checks exact names outside the list limit', async () => {
    for (let i = 0; i < MAX_MEMORY_FILES; i++) files.set(project + '/' + i + '.md', note);
    files.set(project + '/note.md', note.replace('GLOBAL', 'PROJECT'));
    files.set(global + '/note.md', note);
    files.set(project + '/MEMORY.md', note);
    expect(await readMemory(project, filename)).toMatchObject({ status: 'found', content: 'PROJECT_BODY' });
    expect(await readMemoryTool.execute({ filename }, context)).toBe(getI18n().toolResult.recall.memoryReadFailed);
    for (const name of ['Note.md', '../note.md', 'MEMORY.md']) {
      expect(await readMemory(project, name)).toEqual({ status: 'missing' });
    }
  });

  it('reports a failed delete if the file becomes unreadable after lookup', async () => {
    files.set(global + '/note.md', note);
    const host = vi.mocked(invoke).getMockImplementation()!;
    vi.mocked(invoke).mockImplementation(async (command, args) => {
      if (command === 'project_delete') throw new Error('EACCES: denied');
      return host(command, args);
    });
    expect(await updateMemoryTool.execute({ action: 'delete', filename }, { workspacePath: '' })).toBe(getI18n().toolResult.memory.updateFailed);
    expect(files.get(global + '/note.md')).toBe(note);
  });

  it('refuses to read or edit a project link pointing to a valid global memory', async () => {
    files.set(global + '/note.md', note);
    mkdirSync(project, { recursive: true });
    symlinkSync(global + '/note.md', project + '/note.md', 'file');
    expect(await readMemory(project, filename)).toEqual({ status: 'unreadable' });
    expect(await readMemoryTool.execute({ filename }, context)).toBe(getI18n().toolResult.recall.memoryReadFailed);
    await expect(setMemoryDescription(filename, 'changed', context.workspacePath)).rejects.toThrow();
    await expect(setMemoryPrivate(filename, true, context.workspacePath)).rejects.toThrow();
    expect(files.get(global + '/note.md')).toBe(note);
  });

  it('rejects direct reads and keeps the pending audit if a listed file becomes a link', async () => {
    files.set(global + '/note.md', note);
    mkdirSync(project, { recursive: true });
    symlinkSync(global + '/note.md', project + '/note.md', 'file');
    await expect.soft(readMemoryFile(project + '/note.md')).rejects.toThrow();
    const pending = [{ ...context, filenameHash: memoryHash(filename), beforeMigration: false }];
    expect(await retryMemoryAudit(pending)).toEqual({ pending, deferred: pending, flagged: [] });
  });

  it('drops cached names and descriptions after a private rename or a settings edit', async () => {
    files.set(global + '/note.md', note);
    expect((await scanMemoryFilesCached())[0].filename).toBe(filename);
    const saved = await setMemoryPrivate(filename, true);
    expect.soft((await scanMemoryFilesCached())[0]).toMatchObject({ filename: saved, private: true });
    await setMemoryDescription(saved!, 'updated topic');
    expect((await scanMemoryFilesCached())[0].description).toBe('updated topic');
  });

  it.each(['identical', 'different'])('plans one private edit with an %s occupied target', async state => {
    files.set(project + '/' + filename, note);
    const stage = vi.fn<StageMemoryChange>();
    const edit = () => updateMemoryTool.execute({ action: 'edit', filename, content: 'changed', private: true },
      { ...context, stageMemoryChange: stage });
    const target = privateFilename(filename, '1');
    expect(await edit()).toContain(target);
    const replacement = stage.mock.calls[0][1]!;
    files.set(project + '/' + target, state === 'identical' ? replacement : note);
    stage.mockClear();
    const saved = state === 'identical' ? target : privateFilename(filename, '1', memoryHash(note));
    const result = await edit();
    expect(result).toContain(saved);
    expect(result).not.toContain(filename);
    expect(stage.mock.calls).toEqual([
      [project + '/' + saved, replacement, state === 'identical' ? expect.objectContaining({ digest: memoryHash(replacement) }) : null],
      [project + '/' + filename, null, expect.objectContaining({ digest: memoryHash(note) })],
    ]);
  });

  it('stages the new file before a public eviction and includes all 201 entries when clearing', async () => {
    files.set(global + '/private.MD', note.replace('updated: 1', 'private: true\nupdated: 1'));
    for (let i = 1; i < MAX_MEMORY_FILES; i++) {
      files.set(global + '/' + i + '.md', note.replace('updated: 1', 'updated: ' + (i + 1)));
    }
    const stage = vi.fn<StageMemoryChange>();
    await writeMemory({ name: 'new', description: 'topic', type: 'project', content: 'new body' }, stage);
    expect(stage.mock.calls).toEqual([
      [global + '/project_new.md', expect.stringContaining('new body'), null],
      [global + '/1.md', null, expect.objectContaining({ private: false })],
    ]);
    files.set(global + '/project_new.md', stage.mock.calls[0][1]!);
    stage.mockClear();
    expect(await clearAllMemories(null, stage)).toBe(MAX_MEMORY_FILES + 1);
    expect(stage).toHaveBeenCalledTimes(MAX_MEMORY_FILES + 1);
    expect(stage.mock.calls.every(([, content, previous]) => content === null && previous?.digest)).toBe(true);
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
    files.set(global + '/note.md', 'plain text');
    if (reason === 'unreadable') writeFileSync(global + '/note.md', new Uint8Array([0xff]));
    const before = files.snapshot();
    await expect.soft(deleteMemory(filename)).rejects.toThrow();
    await expect.soft(setMemoryPrivate(filename, true)).rejects.toThrow();
    await expect.soft(setMemoryDescription(filename, 'topic')).rejects.toThrow();
    expect(files.snapshot()).toEqual(before);
  });

  it('blocks writes, clearing and both migrations when a directory cannot be listed', async () => {
    files.set(global, 'not a directory');
    files.set(project, 'not a directory');
    await expect.soft(writeMemory({ name: 'one', type: 'user', description: '', content: 'body' })).rejects.toThrow();
    await expect.soft(publicMemoryFilename(null, 'one', 'user', 'user_manual')).rejects.toThrow();
    await expect.soft(clearAllMemories(null)).rejects.toThrow();
    expect(await updateMemoryTool.execute({ action: 'clear' }, context)).toBe(getI18n().toolResult.memory.updateFailed);
    vi.mocked(invoke).mockClear();
    await migrateMemdirIfNeeded();
    await migrateWorkspaceIfNeeded(context.workspacePath);
    expect(vi.mocked(invoke).mock.calls.some(([cmd]) => cmd === 'memory_import')).toBe(false);
    expect(files.keys()).toHaveLength(0);
  });

  it('keeps the continuation of a damaged memory out of the actual request and refuses an incomplete clear', async () => {
    files.set(global + '/bad.md', '---\nname: bad\nprivate: unknown\n---\nsecret');
    files.set(global + '/open.md', '---\nname: open');
    files.set(global + '/locked.md', note);
    files.set(global + '/note.md', note);
    writeFileSync(global + '/locked.md', new Uint8Array([0xff]));
    const text = '- [bad.md](note.md) keep\n- [b](bad.md) hide\nSECRET_CONTINUATION\n- [c](open.md) hide\n- [d](locked.md) hide';
    files.set(global + '/MEMORY.md', text);
    const chat = vi.fn<LLMAdapter['chat']>().mockResolvedValue(undefined);
    const adapter = memoryRequestAdapter({ chat }, null, [{ name: 'memory-index', text, cacheable: true }]);
    await adapter.chat([], { model: 'test', apiKey: '' }, () => {});
    expect(chat.mock.calls[0][1].systemPrompt).toContain('note.md');
    expect(JSON.stringify(chat.mock.calls[0][1])).not.toMatch(/SECRET_CONTINUATION|bad\.md|locked\.md|open\.md/);
    expect((await scanMemory(null)).withheld.sort()).toEqual(['bad.md', 'locked.md', 'open.md']);
    const before = files.snapshot();
    const stage = vi.fn<StageMemoryChange>();
    await expect(clearAllMemories(null, stage)).rejects.toThrow();
    expect(stage).not.toHaveBeenCalled();
    await expect(clearAllMemories(null)).rejects.toThrow();
    expect(files.snapshot()).toEqual(before);
  });

  it('does not migrate cleared global memories again when entries.json is retained', async () => {
    files.set(global + '/entries.json', JSON.stringify([{ category: 'feedback', summary: 'legacy', content: 'legacy body' }]));
    await migrateMemdirIfNeeded();
    expect((await scanMemoryFiles(null)).map(h => h.name)).toEqual(['legacy']);
    expect(await clearAllMemories(null)).toBe(1);
    expect(files.has(global + '/entries.json')).toBe(true);
    await migrateMemdirIfNeeded();
    expect(await scanMemoryFiles(null)).toEqual([]);
  });

  it.each(['relevance', 'recall'])('checks privacy again for %s previews', async mode => {
    files.set(global + '/note.md', note);
    const host = vi.mocked(invoke).getMockImplementation()!;
    vi.mocked(invoke).mockImplementation(async (command, args) => {
      const result = await host(command, args);
      if (command === 'memory_read') files.set(global + '/note.md', note.replace('created:', 'private: YES\ncreated:'));
      return result;
    });
    const result = mode === 'recall' ? await recallMemories.execute({ query: 'topic' }, { workspacePath: '' })
      : await findRelevantMemories('topic', null);
    expect(JSON.stringify(result)).not.toContain('GLOBAL_BODY');
  });

  it('changes only the header when field names and separators occur in the body', async () => {
    const body = '\r\nprivate: false\r\nupdated: 77\r\naccessCount: 8\r\ndescription: test\r\n---\r\n';
    const path = global + '/note.md';
    files.set(path, '---\r\nname: note\r\n---\r\n' + body);
    const saved = (await setMemoryPrivate(filename, true))!;
    await setMemoryDescription(saved, 'price $& $$ $1');
    await touchMemory(global + '/' + saved);
    expect(files.get(global + '/' + saved).endsWith(body)).toBe(true);
    expect(await readMemory(global, saved)).toMatchObject({
      status: 'found', header: { private: true, description: 'price $& $$ $1', accessCount: 1, updated: 1700000000000 },
    });
  });
});

describe('memory field boundaries', () => {
  it.each([
    ['no', 'yes'],
    ['yes', 'no'],
    ['no', '1', 'false'],
  ])('withholds ambiguous writer headers from desktop reads, the index and previews starting with %s (%#)', async (...flags) => {
    const suffix = (flag: string) => `type: user\nsource: user_manual\ncreated: 1\nupdated: 2\naccessCount: 0\nprivate: ${flag}\n---`;
    const raw = '---\nname: topic\ndescription: example\n' + flags.map(suffix).join('\n') + '\n\n73000';
    files.set(global + '/note.md', raw);
    const before = files.snapshot();
    await expect.soft(snapshotMemories()).rejects.toThrow('Invalid or changed memory');
    for (const read of [readMemory, readSidecarMemory]) {
      expect.soft(await read(global, filename)).toEqual({ status: 'invalid' });
    }
    expect.soft(await loadMemoryIndex()).toBe('');
    await expect.soft(findRelevantMemories('topic', null)).rejects.toThrow('Cannot read memory file');
    const result = await recallMemories.execute({ query: 'topic' }, { workspacePath: '' });
    expect.soft(result).toBe(getI18n().toolResult.recall.memoryReadFailed);
    expect(files.snapshot()).toEqual(before);
  });

  it('keeps a private body quoting a public header out of the index, automatic selection and recall', async () => {
    const body = 'text\ntype: user\nsource: user_manual\ncreated: 1\nupdated: 2\naccessCount: 0\nprivate: no\n---\n\n73000';
    const raw = '---\nname: topic\nprivate: yes\n---\n' + body;
    files.set(global + '/note.md', raw);
    expect.soft(await snapshotMemories()).toMatchObject([{ filename, private: true }]);
    expect.soft(await loadMemoryIndex()).toBe('');
    expect.soft(await findRelevantMemories('topic', null)).toEqual([]);
    const result = await recallMemories.execute({ query: 'topic' }, { workspacePath: '' });
    expect.soft(result).not.toContain('73000');
    expect(files.get(global + '/note.md')).toBe(raw);
  });

  const firstLine = '73000' + 'x'.repeat(40);
  const multiline = firstLine + '\n' + 'y'.repeat(100);
  it.each([
    ['missing', '', PRIVATE_MEMORY_DESCRIPTION],
    ['empty', 'description: \n', PRIVATE_MEMORY_DESCRIPTION],
    ['generated', 'description: 73000' + 'x'.repeat(75) + '\n', PRIVATE_MEMORY_DESCRIPTION],
    ['first line', 'description: ' + firstLine + '\n', PRIVATE_MEMORY_DESCRIPTION, multiline],
    ['flattened', 'description: ' + firstLine + ' ' + 'y'.repeat(34) + '\n', PRIVATE_MEMORY_DESCRIPTION, multiline],
    ['explicit', 'description: Pay history\n', 'Pay history'],
  ])('keeps an old generated name out of the model request after a private edit (%s description)', async (_, field, expected, body = '73000' + 'x'.repeat(100)) => {
    files.set(global + '/note.md', '---\nname: ' + body.slice(0, 40) + '\n' + field + 'private: no\n---\n' + body);
    const result = await updateMemoryTool.execute({ action: 'edit', filename, private: true, content: 'new body' }, { workspacePath: '' });
    const [saved] = await scanMemoryFiles();
    expect(result).toContain(saved.filename);
    expect(result).not.toContain('73000');
    expect.soft(saved).toMatchObject({ name: PRIVATE_MEMORY_NAME, description: expected, private: true });
    expect.soft(files.get(saved.filePath)).not.toContain('73000');
    expect.soft(files.get(global + '/MEMORY.md')).not.toContain('73000');
    const chat = vi.fn<LLMAdapter['chat']>().mockResolvedValue(undefined);
    const adapter = memoryRequestAdapter({ chat }, null, [{ name: 'memory-index', text: body, cacheable: true }]);
    await adapter.chat([], { model: 'test', apiKey: '' }, () => {});
    expect(JSON.stringify(chat.mock.calls[0][1])).not.toContain('73000');
    expect(chat.mock.calls[0][1].systemPrompt).toContain(expected);
  });

  it('distinguishes a local conversation read from saved recall results with the same arguments', async () => {
    files.set(global + '/note.md', note);
    const tool = createRecallTool(async () => [], {
      mayOpen: () => true,
      read: async id => 'Conversation ' + id,
      search: async () => ({ hits: [], failed: false }),
    });
    const chat = vi.fn<LLMAdapter['chat']>().mockResolvedValue(undefined);
    const issued = new Map<string, MemoryRequest>();
    const adapter = memoryRequestAdapter({ chat }, null, [],
      { responseId: () => 'reply-' + chat.mock.calls.length, issued });
    const options = { model: 'test', apiKey: '', tools: [tool] };
    await adapter.chat([], options, () => {});
    const input = { conversation_id: 'past', query: 'topic' };
    const result = String(await tool.execute(input, { workspacePath: '', reportMetadata(metadata) {
      if (metadata.readConversationText) issued.get('reply-0')!.conversationReads.add('call');
    } }));
    expect(result).toBe('Conversation past');
    const call = { name: 'recall', id: 'call', input, result };
    const local = { role: 'assistant' as const, content: '', id: 'reply-0', timestamp: 1, toolCalls: [call] };
    const saved = { ...local, id: 'past-run', toolCalls: [{ ...call, result: 'GLOBAL_BODY' }] };
    await setMemoryPrivate(filename, true);
    await adapter.chat([saved, local], options, () => {});
    const [previous, current] = chat.mock.calls[1][0];
    expect(current.toolCalls?.[0].result).toBe('Conversation past');
    expect(previous.toolCalls?.[0].result).not.toContain('GLOBAL_BODY');
  });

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

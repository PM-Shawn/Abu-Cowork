import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { daemonMethods } from '@abu/protocol/worker';
import { testDir, testStore } from '../../testing/fixtures';
import { createLibrary } from '../../daemon/library';
import { createEventLog } from '../../link/events';
import { TransferRegistry } from '../../link/transfers';
import { format, getI18n } from '@/i18n';
import type { RuntimeHost } from '@/core/agent/runtimeHost';
import type { LLMAdapter } from '@/core/llm/adapter';
import { memoryRequestAdapter } from '@/core/memdir/requestMemory';
import { runtimeHostContext } from '../../../../sidecar/src/runtimeHostContext';
import { loadMemoryIndex, scanMemoryFilesAt } from '../../../../sidecar/src/shims/memdirScan';
import { memoryTarget, validMemoryFilename, withMemoryLock, workerMemoryTools } from './workerMemory';

vi.mock('@/core/memdir/paths', () => import('../../../../sidecar/src/shims/memdirPaths'));
vi.mock('@/core/memdir/scan', () => import('../../../../sidecar/src/shims/memdirScan'));

it('rechecks cloud recall previews including saved calls with conversation_id after a private edit', async () => {
  const { store, dispose } = testStore();
  const originalInvoke = vi.mocked(invoke).getMockImplementation()!;
  vi.useFakeTimers({ toFake: ['Date'], now: store.now() });
  try {
    const homeDir = join(store.dataDir, 'home');
    const dir = join(homeDir, '.abu', 'memory');
    const host = { memoryProjectKey: null, directories: { homeDir, appDataDir: store.dataDir } } as RuntimeHost;
    const library = createLibrary(store, new TransferRegistry(store.now), createEventLog(store).publishEvent);
    const filename = 'note.md';
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, filename), '---\nname: topic\ndescription: topic\nprivate: no\ncreated: 1\nupdated: 2\n---\n73000');
    await library.start();
    const tools = workerMemoryTools({ request: async (method: string, params: unknown) => {
      if (method === 'memory.touch') return library.touchMemory(null, daemonMethods['memory.touch'].params.parse(params)) as never;
      if (method === 'memory.commit') return library.commitMemory(null, daemonMethods['memory.commit'].params.parse(params)) as never;
      if (method === 'memory.conversations' || method === 'memory.conversations.search') return [] as never;
      throw new Error('Unexpected request');
    } });
    vi.mocked(invoke).mockImplementation(async cmd => {
      if (cmd === 'memory_epoch') return library.epoch();
      throw new Error('Unexpected request');
    });
    await runtimeHostContext.run(host, async () => {
      const chat = vi.fn<LLMAdapter['chat']>().mockResolvedValue(undefined);
      const adapter = memoryRequestAdapter({ chat }, null, [{ name: 'memory-index', text: 'topic', cacheable: true }],
        { responseId: () => 'reply-' + chat.mock.calls.length, issued: new Map() });
      const options = { model: 'test', apiKey: '', tools };
      await adapter.chat([], options, () => {});
      const input = { query: 'topic' };
      const result = String(await tools.find(t => t.name === 'recall')!.execute(input));
      expect(result).toContain('73000');
      const call = { name: 'recall', id: 'call', input, result };
      const message = { role: 'assistant' as const, content: '', id: 'reply-0', timestamp: store.now(), toolCalls: [call] };
      await adapter.chat([message], options, () => {});
      expect(chat.mock.calls[1][0][0].toolCalls?.[0].result).toContain('73000');
      await tools.find(t => t.name === 'update_memory')!.execute({ action: 'edit', filename, content: '73000', private: true });
      expect(await scanMemoryFilesAt(dir)).toMatchObject([{ private: true }]);
      const legacy = { ...call, id: 'earlier-call', input: { ...input, conversation_id: 'past' } };
      const saved = { ...message, id: 'earlier', toolCalls: [legacy], toolCallsForContext: [legacy] };
      await adapter.chat([saved, message], options, () => {});
      expect(JSON.stringify(chat.mock.calls[2].slice(0, 2))).not.toContain('73000');
      expect(saved.toolCallsForContext[0].result).toContain('73000');
    });
  } finally {
    vi.mocked(invoke).mockImplementation(originalInvoke);
    vi.useRealTimers();
    dispose();
  }
});

it('searches the text of past conversations and reads one a page at a time', async () => {
  const dir = testDir();
  try {
    const host = { memoryProjectKey: null, directories: { homeDir: dir.path, appDataDir: dir.path } } as RuntimeHost;
    const request = vi.fn(async (method: string, _params: unknown): Promise<unknown> => {
      if (method === 'memory.conversations') return ['found', 'titled', 'later'].map(id => ({ id, title: id, updatedAt: 1, messageCount: 2 }));
      if (method === 'memory.conversations.search') return [{ id: 'found', title: '', updatedAt: 1, snippet: 'the \u0002rent\u0003  is due' }];
      if (method === 'memory.conversation.read') {
        const { id, offset } = daemonMethods['memory.conversation.read'].params.parse(_params);
        if (id !== 'found') return null;
        return { title: 'Rent', total: 5, segments: [{ role: 'assistant', text: 'Due on Friday.', part: 0, rest: 0 }].slice(offset - 2) };
      }
      throw new Error('Unexpected request ' + method);
    });
    const recall = workerMemoryTools({ request: request as never }).find(tool => tool.name === 'recall')!;
    const reportMetadata = vi.fn();
    const run = (input: Record<string, unknown>, context: Record<string, unknown> = {}) =>
      runtimeHostContext.run(host, async () => String(await recall.execute(input, { reportMetadata, ...context })));
    const t = getI18n().toolResult.recall;

    const found = await run({ query: 'rent due', limit: 1 });
    expect(request).toHaveBeenCalledWith('memory.conversations.search', { phrases: ['rent due', 'rent', 'due'], limit: 1 });
    expect(request).toHaveBeenCalledWith('memory.conversations', { tokens: ['rent', 'due'], limit: 2 });
    expect(found).toContain('the rent is due');
    expect(found.match(/\[id: \w+\]/g)).toEqual(['[id: found]', '[id: titled]']);
    expect(reportMetadata).not.toHaveBeenCalled();

    const page = await run({ conversation_id: ' found ', offset: 2, query: 7 });
    expect(request).toHaveBeenLastCalledWith('memory.conversation.read', { id: 'found', offset: 2 });
    expect(page).toContain('Due on Friday.');
    expect(page).toContain(format(t.convReadNext, { id: 'found', offset: 3 }));
    expect(reportMetadata).toHaveBeenCalledWith({ readConversationText: true });
    await run({ conversation_id: 'found', offset: 'many' });
    expect(request).toHaveBeenLastCalledWith('memory.conversation.read', { id: 'found', offset: 0 });
    expect(await run({ conversation_id: 'other' })).toBe(format(t.convReadNotFound, { id: 'other' }));

    request.mockClear();
    expect(await run({ conversation_id: 'found' }, { imSenderInAllowlist: false })).toBe(t.convReadNotAllowed);
    expect(await run({ query: 'rent' }, { imSenderInAllowlist: false })).toContain(t.convSearchTitlesOnly);
    expect(request.mock.calls.map(([method]) => method)).toEqual(['memory.conversations']);

    request.mockRejectedValueOnce(new Error('index failed'));
    expect(await run({ query: 'rent' })).toContain(t.convSearchFailed);
  } finally { dir.remove(); }
});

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
      expect(await loadMemoryIndex()).toContain('note.md');
      symlinkSync(join(memory, 'note.md'), join(memory, 'MEMORY.md'));
      expect(await loadMemoryIndex()).toContain('note.md');
    });
    symlinkSync(home, join(data, 'other'));
    expect(await memoryTarget(join(data, 'other'), null, join(data, 'other/.abu/memory/note.md'))).toBe(false);
  } finally { dir.remove(); }
});

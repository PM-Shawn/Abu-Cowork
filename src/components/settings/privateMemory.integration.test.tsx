// @vitest-environment happy-dom
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { existsSync, mkdirSync, mkdtempSync, promises as fs, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDefer } from '@vitest/utils/helpers';
import { invoke } from '@tauri-apps/api/core';
import { homeDir } from '@tauri-apps/api/path';
import { exists, readDir, readTextFile, remove } from '@tauri-apps/plugin-fs';
import { useSettingsStore } from '@/stores/settingsStore';
import { useToastStore } from '@/stores/toastStore';
import { useWorkspaceStore } from '@/stores/workspaceStore';
import { _resetCachedHome } from '@/core/memdir/paths';
import { startProjectMigration } from '@/core/memdir/projectStartup';
import { registerProject } from '@/core/memdir/projectAccess';
import { projectKey } from '@/core/memdir/projectKey';
import { sanitizePath } from '@/core/memdir/legacyProjectKey';
import { clearAllMemories, deleteMemory, setMemoryDescription, setMemoryPrivate, writeMemory } from '@/core/memdir/write';
import { migrateMemdirIfNeeded, migrateWorkspaceIfNeeded } from '@/core/memdir/migrate';
import { toMemoryFilename, type MemoryType } from '@/core/memdir/types';
import { loadMemoryIndex, readMemoryFile, scanMemoryFiles } from '@/core/memdir/scan';
import { memoryIndexSection, memoryRequestAdapter } from '@/core/memdir/requestMemory';
import type { LLMAdapter } from '@/core/llm/adapter';
import { sweepMemorySecrets } from '@/core/memdir/secretSweep';
import { updateMemoryTool } from '@/core/tools/definitions/memoryTools';
import { readMemoryTool } from '@/core/tools/definitions/recallTool';
import { getI18n, initLanguage } from '@/i18n';
import { DesignSystemProvider } from '@/components/ds/provider';
import MemoryViewModal from '@/components/common/MemoryViewModal';
import SensitiveAuditDialog from './SensitiveAuditDialog';
import PersonalMemorySection from './sections/PersonalMemorySection';

const { createProjectHost } = createRequire(import.meta.url)('../../../electron/projectHost.cjs');
const a = '/work/a-b';
const b = '/work/a_b';
const first = 'salary_73000.md';
const second = 'second.md';
const third = 'third.md';
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const safe = 'private_' + digest(first + '\0' + '123').slice(0, 32) + '.md';
const text = (name: string) => '---\nname: ' + name + '\ndescription: Topic\nprivate: false\ncreated: 123\nupdated: 456\n---\nsalary $73000';
let home: string;
let old: string;
let blocked: Set<string>;
let rejectSave = false;
let failDelete = '';
let failIndex = false;
let stopAfterSave = false;
const globalDir = () => join(home, '.abu', 'memory');
const folder = (ws: string) => join(home, '.abu', 'projects', projectKey(ws), 'memory');
const put = (dir: string, name: string, data: string) => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), data);
};
const pending = () => useSettingsStore.getState().pendingMemoryAudit;
const done = () => useSettingsStore.getState().hasRunSensitiveAudit_v015;
const ask = async () => {
  act(() => useSettingsStore.setState({ shouldRunMemoryAudit: true, systemSettingsOpen: true }));
  await waitFor(() => expect(useSettingsStore.getState().shouldRunMemoryAudit).toBe(false));
};
const answer = async (label = '全部设为私密') => {
  fireEvent.click(await screen.findByRole('button', { name: label }));
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
};
const notify = () => vi.spyOn(useToastStore.getState(), 'addToast').mockImplementation(() => {});
const original = useSettingsStore.getState();
async function start(failCopy = false, skipUpdate = false, failedWorkspace?: string) {
  const host = createProjectHost({ home, appDataDir: home, checkpoint(stage: string, file: string) {
    if (stage === 'memorySaved' && stopAfterSave) throw new Error('interrupted');
    if (stage === 'memoryWrite' && rejectSave) throw new Error('ENOSPC');
    if (stage === 'memoryDelete' && failDelete && file.endsWith(failDelete)) throw new Error('EACCES');
    if (stage === 'memoryIndex' && failIndex) {
      failIndex = false;
      throw new Error('ENOSPC');
    }
    if (failCopy && stage === 'copied' && (!failedWorkspace || file.includes(projectKey(failedWorkspace)))) throw new Error('ENOSPC');
  } });
  vi.mocked(invoke).mockImplementation(async <T,>(cmd: string, args?: unknown) => {
    const data = args as { paths: string[]; workspacePath: string; filename: string; path: string; content: string };
    if (cmd === 'project_start') return host.start(data.paths);
    if (cmd === 'project_prepare') return host.prepare(data.workspacePath, data);
    if (cmd === 'project_delete') return host.delete(data);
    if (cmd === 'project_audit') return host.audit(data);
    if (cmd.startsWith('memory_')) return host.memory(cmd, data);
    if (cmd === 'project_private') {
      if (blocked.has(data.filename)) throw new Error('/work/private salary $73000');
      return host.makePrivate(data);
    }
    if (cmd === 'atomic_write_text') {
      if (failIndex && data.path.endsWith('MEMORY.md')) throw new Error('ENOSPC');
      writeFileSync(data.path, data.content);
    }
    return undefined as T;
  });
  if (skipUpdate) await host.start([a, b]);
  else await startProjectMigration();
}

beforeEach(async () => {
  // The page of the desktop shell.
  vi.stubGlobal('__TAURI_INTERNALS__', {});
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(1_700_000_000_000);
  initLanguage('zh-CN');
  home = mkdtempSync(resolve('.agent/private-'));
  old = join(home, '.abu', 'projects', sanitizePath(a), 'memory');
  blocked = new Set();
  rejectSave = false;
  failDelete = '';
  failIndex = false;
  stopAfterSave = false;
  vi.mocked(exists).mockImplementation(async file => existsSync(file));
  vi.mocked(homeDir).mockResolvedValue(home);
  _resetCachedHome();
  vi.mocked(readTextFile).mockImplementation(async file => readFileSync(file, 'utf8'));
  vi.mocked(remove).mockImplementation(async file => {
    if (failDelete && String(file).endsWith(failDelete)) throw new Error('EACCES');
    rmSync(file);
  });
  vi.mocked(readDir).mockImplementation(async dir => readdirSync(dir, { withFileTypes: true }).map(file => ({
    name: file.name, isDirectory: file.isDirectory(), isFile: file.isFile(), isSymlink: file.isSymbolicLink(),
  })));
  useWorkspaceStore.setState({ recentPaths: [] });
  useSettingsStore.setState({ pendingMemoryAudit: [], hasRunSensitiveAudit_v015: false, shouldRunMemoryAudit: false, systemSettingsOpen: true });
  await start();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
  initLanguage('en-US');
  useWorkspaceStore.setState({ recentPaths: [] });
  useSettingsStore.setState(original);
  _resetCachedHome();
  rmSync(home, { recursive: true, force: true });
});

describe('private memory', () => {
  it.each([a, b])('withholds the original index and a tool result after a private rename in %s', async workspacePath => {
    const content = 'Spring forecast';
    const filename = await writeMemory({ name: content, type: 'project', content, description: '', workspacePath });
    const index = (await memoryIndexSection(workspacePath))!;
    expect(index.text).toContain(content);
    expect(index.text).toContain(filename);
    const call = { name: 'read_memory', id: 'call', input: { filename, workspace: workspacePath } };
    const chat = vi.fn<LLMAdapter['chat']>().mockImplementationOnce(async (_messages, _options, emit) => {
      emit({ type: 'tool_use', ...call });
    }).mockResolvedValue(undefined);
    const adapter = memoryRequestAdapter({ chat }, a, [index],
      { responseId: () => 'reply-' + (chat.mock.calls.length + 1), issued: new Map() });
    const options = { model: 'test', apiKey: '' };
    await adapter.chat([], options, () => {});
    const result = await readMemoryTool.execute(call.input, { workspacePath: a });
    expect(result).toContain(content);
    const history = [{ role: 'assistant' as const, id: 'reply-1', timestamp: 1, content: '',
      toolCalls: [{ ...call, result: String(result) }] }];
    await adapter.chat(history, options, () => {});
    expect(chat.mock.calls[1][0][0].toolCalls?.[0].result).toContain(content);
    const renamed = await setMemoryPrivate(filename, true, workspacePath);
    expect(renamed).toMatch(/^private_[a-f0-9]{32}\.md$/);
    await adapter.chat(history, options, () => {});
    const request = JSON.stringify(chat.mock.calls[2].slice(0, 2));
    expect(request).not.toContain(content);
    expect(request).not.toContain(filename);
    expect(history[0].toolCalls[0].result).toContain(content);
  });

  it('shows a read failure when only a single file cannot be opened', async () => {
    put(globalDir(), first, text('Unreadable'));
    const toast = notify();
    const ipc = vi.mocked(invoke).getMockImplementation()!;
    vi.mocked(invoke).mockImplementation(async <T,>(cmd: string, args?: unknown) => {
      if (cmd === 'memory_read') throw new Error('EACCES');
      return ipc(cmd, args as Record<string, unknown>) as Promise<T>;
    });
    render(<PersonalMemorySection />, { wrapper: DesignSystemProvider });
    await waitFor(() => expect(toast).toHaveBeenCalledWith({ type: 'error', title: expect.any(String) }));
    expect(screen.getByText(toast.mock.calls[0][0].title)).toBeTruthy();
  });

  it.each(['private', 'delete', 'rename', 'emoji'])('resumes after publishing an import followed by %s', async action => {
    const summary = action === 'emoji' ? '🌷' : 'One';
    put(globalDir(), 'entries.json', JSON.stringify([{ summary, content: 'First' }, { summary: 'Two', content: 'Second' }]));
    stopAfterSave = true;
    await migrateMemdirIfNeeded();
    stopAfterSave = false;
    const [published] = await scanMemoryFiles();
    expect(published.name).toBe(summary);
    const journal = readFileSync(join(home, '.abu/.memory-imported-v1'), 'utf8');
    expect.soft(journal).toContain(published.filename);
    expect.soft(journal).toContain(digest(JSON.stringify(['project', summary, 'First'])));
    if (action === 'private') await setMemoryPrivate(published.filename, true);
    if (action === 'delete') await deleteMemory(published.filename);
    if (action === 'rename') renameSync(published.filePath, join(globalDir(), 'renamed.md'));
    await start();
    await migrateMemdirIfNeeded();
    const headers = await scanMemoryFiles();
    expect(headers.filter(item => item.name === 'Two')).toHaveLength(1);
    const original = headers.filter(item => item.name === summary);
    expect(original).toHaveLength(action === 'delete' ? 0 : 1);
    if (action === 'private') expect(original[0].private).toBe(true);
    if (action === 'rename') expect(original[0].filename).toBe('renamed.md');
  });

  it.each(['capacity', 'invalid', 'write'])('retries the secret sweep after %s', async problem => {
    const secret = 'API Key:tp-fak3key0fak3key1xyz';
    const marker = join(globalDir(), '.secret-sweep-v1');
    put(globalDir(), 'a.md', text('Key') + '\n' + secret);
    if (problem === 'capacity') {
      for (let i = 0; i < 200; i++) put(globalDir(), 'f' + i + '.md', text('Note'));
    }
    if (problem === 'invalid') put(globalDir(), 'f0.md', 'invalid');
    rejectSave = problem === 'write';
    await sweepMemorySecrets();
    expect.soft(existsSync(marker)).toBe(false);
    rejectSave = false;
    rmSync(join(globalDir(), 'f0.md'), { force: true });
    await start();
    await sweepMemorySecrets();
    expect(existsSync(marker)).toBe(true);
    expect(readFileSync(join(globalDir(), 'a.md'), 'utf8')).not.toContain(secret);
  });

  it('does not read a link substituted during a scan', async () => {
    put(globalDir(), first, text('Public'));
    put(globalDir(), second, text('Other'));
    put(home, 'outside.md', text('Outside'));
    const headers = await scanMemoryFiles(null, false, () => {
      rmSync(join(globalDir(), second));
      symlinkSync(join(home, 'outside.md'), join(globalDir(), second));
    });
    expect(headers.map(h => h.name)).toEqual(['Public']);
  });

  it('preserves the complete character at the edit description boundary', async () => {
    put(globalDir(), first, text('Public'));
    const content = 'a'.repeat(79) + '😀';
    await updateMemoryTool.execute({ action: 'edit', filename: first, content });
    expect((await scanMemoryFiles())[0].description).toBe(content);
  });

  it.each([null, a])('refuses a tool delete if the file is recreated at dispatch in %s', async workspacePath => {
    const toast = notify();
    const dir = workspacePath ? folder(workspacePath) : globalDir();
    if (workspacePath) await registerProject(workspacePath);
    put(dir, first, text('Original'));
    const ipc = vi.mocked(invoke).getMockImplementation()!;
    vi.mocked(invoke).mockImplementation(async <T,>(cmd: string, args?: unknown) => {
      if (cmd === 'project_delete') {
        renameSync(join(dir, first), join(dir, 'previous'));
        put(dir, first, text('Original'));
      }
      return ipc(cmd, args as Record<string, unknown>) as Promise<T>;
    });
    await updateMemoryTool.execute({ action: 'delete', filename: first }, { workspacePath: workspacePath ?? undefined });
    expect(existsSync(join(dir, 'previous'))).toBe(true);
    expect(existsSync(join(dir, first))).toBe(true);
    expect(toast).toHaveBeenCalledExactlyOnceWith({ type: 'error', title: getI18n().memory.deleteFailed });
  });

  it('refuses an edit when the initial public file has since become private', async () => {
    put(globalDir(), safe, text('Public'));
    const hidden = text('Hidden').replace('false', 'true');
    const ipc = vi.mocked(invoke).getMockImplementation()!;
    vi.mocked(invoke).mockImplementation(async <T,>(cmd: string, args?: unknown) => {
      const result = await ipc(cmd, args as Record<string, unknown>);
      if (cmd === 'memory_read') writeFileSync(join(globalDir(), safe), hidden);
      return result as T;
    });
    await updateMemoryTool.execute({ action: 'edit', filename: safe, content: 'new' });
    expect(readFileSync(join(globalDir(), safe), 'utf8')).toBe(hidden);
  });

  it('rejects a link swapped in after listing a memory', async () => {
    put(globalDir(), first, text('Public'));
    const [header] = await scanMemoryFiles();
    rmSync(header.filePath);
    put(home, 'outside.md', text('Outside'));
    symlinkSync(join(home, 'outside.md'), header.filePath);
    await expect(readMemoryFile(header.filePath)).rejects.toThrow();
  });

  it('refuses linked sweep destinations and import sources', async () => {
    const credential = 'API Key:tp-fak3key0fak3key1xyz';
    put(home, 'outside.md', credential);
    put(home, 'external.json', JSON.stringify([{ summary: 'Other', content: 'Linked' }]));
    mkdirSync(globalDir(), { recursive: true });
    symlinkSync(join(home, 'outside.md'), join(globalDir(), 'MEMORY.md'));
    await sweepMemorySecrets();
    expect.soft(readFileSync(join(home, 'outside.md'), 'utf8')).toBe(credential);
    rmSync(join(globalDir(), 'MEMORY.md'));
    symlinkSync(join(home, 'external.json'), join(globalDir(), 'entries.json'));
    await migrateMemdirIfNeeded();
    expect(await scanMemoryFiles()).toEqual([]);
  });

  it('does not import a legacy source replaced by a link after preparation', async () => {
    put(globalDir(), 'entries.json', '[]');
    put(home, 'outside.json', JSON.stringify([{ summary: 'Outside', content: 'Other' }]));
    const ipc = vi.mocked(invoke).getMockImplementation()!;
    let swapped = false;
    vi.mocked(invoke).mockImplementation(async <T,>(cmd: string, args?: unknown) => {
      const result = await ipc(cmd, args as Record<string, unknown>);
      if (cmd === 'memory_import' && !swapped) {
        swapped = true;
        rmSync(join(globalDir(), 'entries.json'));
        symlinkSync(join(home, 'outside.json'), join(globalDir(), 'entries.json'));
      }
      return result as T;
    });
    await migrateMemdirIfNeeded();
    expect(swapped).toBe(true);
    expect(await scanMemoryFiles()).toEqual([]);
  });

  it('keeps an old structured backup retired when its imported copy was made private', async () => {
    put(globalDir(), 'entries.json', JSON.stringify([{ summary: 'Payroll', content: 'salary $73000' }]));
    put(globalDir(), safe, text('Payroll').replace('false', 'true'));
    await start();
    await migrateMemdirIfNeeded();
    expect(await scanMemoryFiles()).toMatchObject([{ private: true }]);
  });

  it('continues an interrupted import after the first successful write', async () => {
    put(globalDir(), 'entries.json', JSON.stringify([{ summary: 'One', content: 'First' }, { summary: 'Two', content: 'Second' }]));
    const ipc = vi.mocked(invoke).getMockImplementation()!;
    let saves = 0;
    vi.mocked(invoke).mockImplementation(async <T,>(cmd: string, args?: unknown) => {
      if (cmd === 'memory_save' && ++saves === 2) throw new Error('ENOSPC');
      return ipc(cmd, args as Record<string, unknown>) as Promise<T>;
    });
    await migrateMemdirIfNeeded();
    expect(await scanMemoryFiles()).toHaveLength(1);
    await setMemoryPrivate('project_one.md', true);
    await start();
    await migrateMemdirIfNeeded();
    expect((await scanMemoryFiles()).map(item => item.name).sort()).toEqual(['One', 'Two']);
    expect((await scanMemoryFiles()).find(item => item.name === 'One')?.private).toBe(true);
  });

  it('stops a pending import when the user clears the directory', async () => {
    put(globalDir(), 'entries.json', JSON.stringify([{ summary: 'One', content: 'First' }, { summary: 'Two', content: 'Second' }]));
    const ipc = vi.mocked(invoke).getMockImplementation()!;
    let saves = 0;
    vi.mocked(invoke).mockImplementation(async <T,>(cmd: string, args?: unknown) => {
      if (cmd === 'memory_save' && ++saves === 2) await clearAllMemories();
      return ipc(cmd, args as Record<string, unknown>) as Promise<T>;
    });
    await migrateMemdirIfNeeded();
    expect(saves).toBe(2);
    await start();
    await migrateMemdirIfNeeded();
    expect(await scanMemoryFiles()).toEqual([]);
  });
  const save = (name: string, content: string, replaces?: string) => writeMemory({
    name, content, description: 'Topic', type: 'user', replaces,
  });

  it('keeps different new memories whose names normalize to the same filename', async () => {
    mkdirSync(globalDir(), { recursive: true });
    const one = await save('a-b', 'first');
    const two = await save('a_b', 'second');
    if (!one || !two) throw new Error('Expected both memories to be saved');
    expect(two).not.toBe(one);
    expect(readFileSync(join(globalDir(), one), 'utf8')).toContain('first');
    expect(readFileSync(join(globalDir(), two), 'utf8')).toContain('second');
  });

  it.each(['../user', '..\\project', 'invalid'])('rejects %s at both write boundaries', async type => {
    mkdirSync(globalDir(), { recursive: true });
    expect.soft(() => toMemoryFilename(type as MemoryType, 'example')).toThrow();
    await expect(writeMemory({ type: type as MemoryType, name: 'example', description: '', content: 'body' })).rejects.toThrow();
    expect(readdirSync(globalDir())).toEqual([]);
  });

  it('rejects path components in all explicit edits', async () => {
    put(join(globalDir(), '..'), first, text('outside'));
    const filename = '../' + first;
    await expect.soft(setMemoryDescription(filename, 'edit')).rejects.toThrow();
    await expect.soft(setMemoryPrivate(filename, false)).rejects.toThrow();
    await expect.soft(writeMemory({ name: 'edit', description: '', type: 'user', content: 'edit', filename })).rejects.toThrow();
    expect(readFileSync(join(globalDir(), '..', first), 'utf8')).toBe(text('outside'));
  });

  it('rejects a blank final name before attempting to replace a valid entry', async () => {
    put(globalDir(), first, text('Keep'));
    await expect(save('   ', ' '.repeat(40) + 'body', first)).rejects.toThrow();
    expect(readdirSync(globalDir())).toEqual([first]);
  });

  it.each([false, true])('keeps all 200 files when saving fails, private oldest=%s', async privateOldest => {
    const earliest = text('Oldest').replace('456', '1').replace('false', String(privateOldest));
    put(globalDir(), first, earliest);
    for (let i = 1; i < 200; i++) put(globalDir(), i + '.md', text('Later'));
    rejectSave = true;
    await expect(save('new', 'body')).rejects.toThrow();
    expect(readdirSync(globalDir())).toHaveLength(200);
    expect(readFileSync(join(globalDir(), first), 'utf8')).toBe(earliest);
  });

  it('cancels a private replacement without evicting a public memory', async () => {
    const earliest = text('Oldest').replace('456', '1').replace('false', 'true');
    put(globalDir(), safe, earliest);
    for (let i = 1; i < 200; i++) put(globalDir(), i + '.md', text('Later'));
    await expect(save('new', 'body', safe)).resolves.toBeUndefined();
    expect(readFileSync(join(globalDir(), safe), 'utf8')).toBe(earliest);
    expect(readdirSync(globalDir()).filter(name => name !== 'MEMORY.md')).toHaveLength(200);
  });

  it('refuses a global directory link for reads, writes and clearing', async () => {
    put(folder(a), first, text('Target'));
    symlinkSync(folder(a), globalDir(), 'junction');
    await expect.soft(scanMemoryFiles(null)).rejects.toThrow();
    await expect.soft(save('new', 'body')).rejects.toThrow();
    await expect.soft(clearAllMemories()).rejects.toThrow();
    expect(readdirSync(folder(a))).toEqual([first]);
  });

  it.each([null, a])('manages mixed Markdown extensions in settings and the memory window for %s', async workspacePath => {
    const dir = workspacePath ? folder(workspacePath) : globalDir();
    const source = workspacePath ? old : dir;
    put(source, 'normal.md', text('Normal'));
    put(source, 'note.MD', text('Other'));
    if (workspacePath) useWorkspaceStore.setState({ recentPaths: [workspacePath] });
    await start();
    const settings = render(<PersonalMemorySection />, { wrapper: DesignSystemProvider });
    expect(await screen.findByText('Other')).toBeTruthy();
    fireEvent.click(screen.getByText('Normal'));
    fireEvent.click(await screen.findByRole('button', { name: '删除' }));
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: '删除' }));
    await waitFor(() => expect(screen.queryByText('Normal')).toBeNull());
    expect(await screen.findByText('Other')).toBeTruthy();
    expect(existsSync(join(dir, 'normal.md'))).toBe(false);
    expect(existsSync(join(source, 'normal.md'))).toBe(false);
    expect(readFileSync(join(dir, 'MEMORY.md'), 'utf8')).toContain('note.MD');
    settings.unmount();
    put(dir, 'later.Md', text('Later'));
    const scope = workspacePath ? { scope: 'project' as const, workspacePath } : { scope: 'personal' as const };
    render(<MemoryViewModal {...scope} open onClose={() => {}} />, { wrapper: DesignSystemProvider });
    fireEvent.click(await screen.findByText('Other'));
    expect(await screen.findByText('salary $73000')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '清空' }));
    const question = await screen.findByRole('alertdialog');
    expect(question.textContent).toContain('2');
    fireEvent.click(within(question).getByRole('button', { name: '确定清空' }));
    await waitFor(() => expect(screen.queryByText('Other')).toBeNull());
    expect(readdirSync(dir)).toEqual(['MEMORY.md']);
    expect(existsSync(join(source, 'note.MD'))).toBe(false);
    expect(readFileSync(join(dir, 'MEMORY.md'), 'utf8')).not.toContain('note.MD');
  });

  it('retries a pending audit for the exact mixed-case filename', async () => {
    const filename = 'audit.mD';
    put(globalDir(), filename, text('Payroll'));
    useSettingsStore.setState({ pendingMemoryAudit: [{ workspacePath: null, filenameHash: digest(filename), beforeMigration: false }] });
    render(<SensitiveAuditDialog />, { wrapper: DesignSystemProvider });
    await ask();
    expect(screen.getByText('Payroll')).toBeTruthy();
    await answer();
    expect(await scanMemoryFiles()).toMatchObject([{ private: true, filename: expect.stringMatching(/^private_[a-f0-9]{32}\.md$/) }]);
  });

  it('counts all 201 files and leaves a later addition in the window', async () => {
    for (let i = 0; i < 201; i++) put(globalDir(), i + '.md', text('Entry ' + i));
    const loaded = createDefer<unknown>();
    const snapshot = createDefer<unknown>();
    const deletion = createDefer<unknown>();
    const ipc = vi.mocked(invoke).getMockImplementation()!;
    let count = 0;
    vi.mocked(invoke).mockImplementation((cmd, args) => {
      const operation = ipc(cmd, args);
      if (cmd === 'memory_read' && ++count === 201) loaded.resolve(operation);
      if (cmd === 'memory_snapshot') snapshot.resolve(operation);
      if (cmd === 'project_delete') deletion.resolve(operation);
      return operation;
    });
    render(<MemoryViewModal scope="personal" open onClose={() => {}} />, { wrapper: DesignSystemProvider });
    await act(async () => { await loaded; });
    const clear = await screen.findByRole('button', { name: '清空' });
    const firstRead = createDefer<void>();
    const resume = createDefer<void>();
    const open = fs.open;
    const reads = vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
      firstRead.resolve();
      await resume;
      return open(...args);
    });
    await act(async () => {
      fireEvent.click(clear);
      await firstRead;
      expect.soft(reads.mock.calls.length).toBeGreaterThan(1);
      expect.soft(reads.mock.calls.length).toBeLessThanOrEqual(8);
      expect.soft(screen.queryByRole('alertdialog')).toBeNull();
      resume.resolve();
      await snapshot;
    });
    reads.mockRestore();
    const question = await screen.findByRole('alertdialog');
    expect.soft(question.textContent).toContain('201');
    put(globalDir(), first, text('Later'));
    await act(async () => {
      fireEvent.click(within(question).getByRole('button', { name: '确定清空' }));
      await deletion;
    });
    await screen.findByText('Later');
    expect(readdirSync(globalDir()).filter(item => item.endsWith('.md')).sort()).toEqual(['MEMORY.md', first]);
  });

  it('clears only confirmed project files and reloads the preserved legacy edit', async () => {
    put(old, first, text('Existing'));
    useWorkspaceStore.setState({ recentPaths: [a] });
    await start();
    render(<MemoryViewModal scope="project" workspacePath={a} open onClose={() => {}} />, { wrapper: DesignSystemProvider });
    fireEvent.click(await screen.findByRole('button', { name: '清空' }));
    const question = await screen.findByRole('alertdialog');
    put(folder(a), second, text('Added later'));
    put(old, first, text('Legacy edit'));
    fireEvent.click(within(question).getByRole('button', { name: '确定清空' }));
    await screen.findByText('Legacy edit');
    expect(screen.getByText('Added later')).toBeTruthy();
    expect(readdirSync(folder(a))).toContain(second);
  });

  it('refuses settings edits above the scan limit', async () => {
    for (let i = 0; i < 201; i++) put(globalDir(), i + '.md', text('Entry ' + i));
    await expect(setMemoryDescription('200.md', 'edited')).rejects.toThrow();
    expect(readFileSync(join(globalDir(), '200.md'), 'utf8')).toBe(text('Entry 200'));
  });

  it.each(['edit', 'replace'])('does not clear a different file after confirmation: %s', async change => {
    const toast = notify();
    put(globalDir(), first, text('Original'));
    render(<MemoryViewModal scope="personal" open onClose={() => {}} />, { wrapper: DesignSystemProvider });
    fireEvent.click(await screen.findByRole('button', { name: '清空' }));
    const question = await screen.findByRole('alertdialog');
    if (change === 'replace') rmSync(join(globalDir(), first));
    const value = text(change === 'edit' ? 'Edited' : 'Original');
    put(globalDir(), first, value);
    fireEvent.click(within(question).getByRole('button', { name: '确定清空' }));
    await waitFor(() => expect(toast).toHaveBeenCalledOnce());
    expect(readFileSync(join(globalDir(), first), 'utf8')).toBe(value);
  });

  it('reports a failed directory listing before asking for confirmation', async () => {
    const toast = notify();
    put(globalDir(), first, text('Original'));
    render(<MemoryViewModal scope="personal" open onClose={() => {}} />, { wrapper: DesignSystemProvider });
    await screen.findByText('Original');
    rmSync(globalDir(), { recursive: true });
    writeFileSync(globalDir(), 'not a directory');
    fireEvent.click(screen.getByRole('button', { name: '清空' }));
    await waitFor(() => expect(toast).toHaveBeenCalledOnce());
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it.each(['remove', 'index'])('reports %s failures and rebuilds the remaining index', async error => {
    put(globalDir(), 'a.md', text('First'));
    put(globalDir(), 'b.md', text('Second'));
    put(globalDir(), 'MEMORY.md', 'stale');
    if (error === 'remove') failDelete = 'b.md';
    else failIndex = true;
    await expect(clearAllMemories()).rejects.toThrow();
    const index = readFileSync(join(globalDir(), 'MEMORY.md'), 'utf8');
    expect(index).not.toMatch(/stale|a\.md/);
    expect(index.includes('b.md')).toBe(error === 'remove');
  });

  it('hides a damaged empty project’s namesake source from settings and the audit', async () => {
    put(old, first, text('Owner only'));
    useWorkspaceStore.setState({ recentPaths: [a] });
    await start();
    await registerProject(b);
    put(join(folder(b), '..'), '.abu-project.json', '{');
    useWorkspaceStore.setState({ recentPaths: [b] });
    await start();
    vi.mocked(readDir).mockClear();
    render(<><PersonalMemorySection /><SensitiveAuditDialog /></>, { wrapper: DesignSystemProvider });
    await ask();
    expect(readDir).not.toHaveBeenCalledWith(old);
    expect(screen.queryByText('Owner only')).toBeNull();
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('privatizes the single copy touched by read_memory and preserves its access metadata', async () => {
    put(old, first, text('Payroll'));
    useWorkspaceStore.setState({ recentPaths: [a] });
    await start();
    expect(await readMemoryTool.execute({ workspace: a, filename: first })).toContain('73000');
    await waitFor(() => expect(readFileSync(join(folder(a), first), 'utf8')).toContain('accessCount: 1'));
    put(old, first, text('Payroll').replace('false', 'true'));
    await start();
    await start();
    expect(readdirSync(folder(a)).sort()).toEqual(['MEMORY.md', safe]);
    const copy = readFileSync(join(folder(a), safe), 'utf8');
    expect(copy).toContain('accessCount: 1');
    expect(copy).toContain('updated: 1700000000000');
    expect(copy).toContain('private: true');
    expect(await loadMemoryIndex(a)).not.toContain('73000');
  });

  it('saves the original failures and notifies when project_audit cannot expand them', async () => {
    const toast = notify();
    mkdirSync(old, { recursive: true });
    useWorkspaceStore.setState({ recentPaths: [a] });
    await start();
    put(old, first, text('Payroll'));
    await start(true);
    render(<SensitiveAuditDialog />, { wrapper: DesignSystemProvider });
    await ask();
    expect(screen.getByText('Payroll')).toBeTruthy();
    const record = readFileSync(join(folder(a), '..', '.abu-project.json'), 'utf8');
    put(join(folder(a), '..'), '.abu-project.json', '{');
    await answer();
    expect(toast).toHaveBeenCalledExactlyOnceWith({ type: 'error', title: expect.stringContaining('1') });
    expect(pending()).toEqual([{ workspacePath: a, filenameHash: digest(first), beforeMigration: true }]);
    expect(done()).toBe(false);
    put(join(folder(a), '..'), '.abu-project.json', record);
    await act(() => start());
    await ask();
    expect(screen.getByText('Payroll')).toBeTruthy();
    await answer();
    expect(done()).toBe(true);
  });

  it('retains an automatic project deletion across restarts without changing the source', async () => {
    put(old, first, text('Replaced'));
    useWorkspaceStore.setState({ recentPaths: [a] });
    await start();
    await deleteMemory(first, a, true);
    await start();
    await start();
    expect(readdirSync(folder(a))).not.toContain(first);
    expect(await loadMemoryIndex(a)).not.toContain(first);
    expect(readFileSync(join(old, first), 'utf8')).toBe(text('Replaced'));
  });

  it('keeps the pending list and permits registration when its project record is damaged', async () => {
    put(old, first, text('Review'));
    useWorkspaceStore.setState({ recentPaths: [a] });
    await start();
    put(join(folder(a), '..'), '.abu-project.json', '{');
    const entries = [{ workspacePath: a, filenameHash: digest(first), beforeMigration: true }];
    useSettingsStore.setState({ pendingMemoryAudit: entries });
    await expect(start()).resolves.toBeUndefined();
    await expect(registerProject(a)).resolves.toBeUndefined();
    expect(pending()).toEqual(entries);
  });

  it('does not ask again about an unchecked migrated sibling when a legacy copy fails', async () => {
    notify();
    mkdirSync(old, { recursive: true });
    useWorkspaceStore.setState({ recentPaths: [a, b] });
    await start();
    put(old, first, text('Shared'));
    await start(true, false, b);
    render(<SensitiveAuditDialog />, { wrapper: DesignSystemProvider });
    await ask();
    const choices = screen.getAllByRole('checkbox');
    expect(choices).toHaveLength(2);
    fireEvent.click(choices[0]);
    await answer();
    expect(pending()).toEqual([{ workspacePath: b, filenameHash: digest(first), beforeMigration: true }]);
    await act(() => start());
    await ask();
    expect(screen.getAllByRole('checkbox')).toHaveLength(1);
    await answer();
    expect((await scanMemoryFiles(a))[0].private).toBe(false);
    expect((await scanMemoryFiles(b))[0].private).toBe(true);
  });

  it('migrates settings without changing a completed audit', async () => {
    expect(await useSettingsStore.persist.getOptions().migrate!({ hasRunSensitiveAudit_v015: true }, 56))
      .toMatchObject({ pendingMemoryAudit: [], hasRunSensitiveAudit_v015: true });
  });

  it('counts files that became invalid while a clear question was open', async () => {
    const toast = notify();
    put(globalDir(), first, text('Payroll'));
    put(globalDir(), second, text('Second'));
    render(<MemoryViewModal scope="personal" open onClose={() => {}} />, { wrapper: DesignSystemProvider });
    await screen.findByText('Payroll');
    fireEvent.click(screen.getByRole('button', { name: '清空' }));
    const question = await screen.findByRole('alertdialog');
    put(globalDir(), first, '---\nname: Broken');
    fireEvent.click(within(question).getByRole('button', { name: '确定清空' }));
    await waitFor(() => expect(toast).toHaveBeenCalledOnce());
    expect(toast.mock.calls[0][0].title).toContain('2');
    expect(screen.queryByText('Payroll')).toBeNull();
    expect(readFileSync(join(globalDir(), first), 'utf8')).toBe('---\nname: Broken');
  });

  it('keeps a renamed row usable in settings and deletes its original project copy', async () => {
    put(old, first, text('Payroll'));
    useWorkspaceStore.setState({ recentPaths: [a] });
    await start();
    render(<PersonalMemorySection />, { wrapper: DesignSystemProvider });
    fireEvent.click(await screen.findByText('Payroll'));
    fireEvent.click(await screen.findByRole('switch'));
    await waitFor(() => expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('true'));
    await waitFor(() => expect(readdirSync(folder(a))).toContain(safe));
    expect(await screen.findByText('salary $73000')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '删除' }));
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: '删除' }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('project_delete', { workspacePath: a, target: 'memory/' + safe,
      confirmed: [{ filename: safe, identity: expect.any(String), digest: expect.any(String) }] }));
    await waitFor(() => expect(readdirSync(folder(a))).not.toContain(safe));
    expect(readdirSync(old)).not.toContain(first);
  });

  it.each(['private: false\n', ''])('sets privacy for a header containing "%s" and preserves body fields', async field => {
    const body = '\n\n---\nprivate: false\n';
    put(globalDir(), first, '---\nname: Name\n' + field + '---' + body);
    const filename = await setMemoryPrivate(first, true);
    expect(filename).toMatch(/^private_[a-f0-9]{32}\.md$/);
    const raw = readFileSync(join(globalDir(), filename!), 'utf8');
    expect(raw).toContain('private: true');
    expect(raw.endsWith(body)).toBe(true);
    expect(readFileSync(join(globalDir(), 'MEMORY.md'), 'utf8')).toContain('🔒');
  });

  it('returns only the new name from update_memory, retains it on publication and removes it on delete', async () => {
    put(globalDir(), first, text('salary $73000'));
    const result = await updateMemoryTool.execute({ action: 'edit', filename: first, private: true, content: 'changed' });
    expect(result).toContain(safe);
    expect(result).not.toContain('73000');
    expect(await loadMemoryIndex()).not.toContain('73000');
    expect(await readMemoryTool.execute({ filename: first })).not.toContain('73000');
    expect(await setMemoryPrivate(safe, false)).toBe(safe);
    expect(await scanMemoryFiles()).toMatchObject([{ filename: safe, private: false }]);
    await deleteMemory(safe);
    expect(await scanMemoryFiles()).toEqual([]);
  });

  it('keeps every failure, reports the count once and accepts dismissal on retry', async () => {
    const toast = notify();
    for (const filename of [first, second]) put(globalDir(), filename, text(filename));
    blocked = new Set([first, second]);
    render(<SensitiveAuditDialog />, { wrapper: DesignSystemProvider });
    await ask();
    await answer();
    expect(toast).toHaveBeenCalledExactlyOnceWith({ type: 'error', title: expect.stringContaining('2') });
    expect(JSON.stringify(toast.mock.calls)).not.toMatch(/73000|work|salary/);
    expect(done()).toBe(false);
    expect(pending()).toHaveLength(2);
    expect(JSON.stringify(useSettingsStore.persist.getOptions().partialize!(useSettingsStore.getState()))).not.toMatch(/73000|second\.md/);
    await ask();
    expect(screen.getAllByRole('checkbox')).toHaveLength(2);
    await answer('稍后处理');
    expect(done()).toBe(true);
    expect(pending()).toEqual([]);
  });

  it('retries only the failed item outside recent paths, after its file and directory recover', async () => {
    const toast = notify();
    useWorkspaceStore.setState({ recentPaths: [a] });
    await start();
    for (const filename of [first, second, third]) put(folder(a), filename, text(filename));
    blocked.add(second);
    render(<SensitiveAuditDialog />, { wrapper: DesignSystemProvider });
    await ask();
    fireEvent.click(screen.getByRole('checkbox', { name: /third/ }));
    await answer();
    expect(toast).toHaveBeenCalledExactlyOnceWith({ type: 'error', title: expect.stringContaining('1') });
    expect(pending()).toEqual([{ workspacePath: a, filenameHash: digest(second), beforeMigration: false }]);
    act(() => useWorkspaceStore.setState({ recentPaths: [] }));
    vi.mocked(readDir).mockRejectedValueOnce(new Error('EACCES'));
    await ask();
    expect(done()).toBe(false);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    put(folder(a), second, '---\nname: missing end');
    await ask();
    expect(done()).toBe(false);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    put(folder(a), second, text('Recovered'));
    blocked.clear();
    await ask();
    expect(screen.getAllByRole('checkbox')).toHaveLength(1);
    expect(screen.getByText('Recovered')).toBeTruthy();
    await answer();
    expect(done()).toBe(true);
    expect((await scanMemoryFiles(a)).filter(item => item.private)).toHaveLength(2);
  });

  it.each(['gone', 'private', 'safe', 'renamed'])('retires a %s item without asking again', async state => {
    put(globalDir(), first, text('Payroll'));
    blocked.add(first);
    notify();
    render(<SensitiveAuditDialog />, { wrapper: DesignSystemProvider });
    await ask();
    await answer();
    expect(done()).toBe(false);
    if (state === 'gone') rmSync(join(globalDir(), first));
    if (state === 'safe') put(globalDir(), first, memoryWithoutSecrets);
    if (state === 'private' || state === 'renamed') put(globalDir(), first, text('Payroll').replace('false', 'true'));
    if (state === 'renamed') {
      await act(() => start());
      put(globalDir(), first, text('Different'));
    }
    if (!done()) await ask();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(done()).toBe(true);
    expect(pending()).toEqual([]);
  });

  it('maps only selected files across a failed migration, a conflicting name, two copies and a restart', async () => {
    notify();
    mkdirSync(old, { recursive: true });
    useWorkspaceStore.setState({ recentPaths: [a, b] });
    await start();
    for (const filename of [first, second, third]) put(old, filename, text('Old ' + filename));
    put(folder(a), first, text('Unrelated'));
    put(globalDir(), 'global.md', text('Global'));
    blocked.add('global.md');
    await start(true);
    useWorkspaceStore.setState({ recentPaths: [a] });
    render(<SensitiveAuditDialog />, { wrapper: DesignSystemProvider });
    await ask();
    fireEvent.click(screen.getByRole('checkbox', { name: /third/ }));
    await answer();
    expect(pending().filter(item => item.beforeMigration)).toHaveLength(4);
    blocked.clear();
    await ask();
    expect(screen.getAllByRole('checkbox')).toHaveLength(1);
    await answer();
    expect(done()).toBe(false);
    await ask();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    await start(false, true);
    await act(() => start());
    const saved = pending();
    expect(saved).toHaveLength(4);
    expect(saved.some(item => item.beforeMigration)).toBe(false);
    await act(() => start());
    expect(pending()).toEqual(saved);
    await ask();
    expect(screen.getAllByRole('checkbox')).toHaveLength(4);
    expect(screen.queryByText('Unrelated')).toBeNull();
    expect(screen.getAllByText('Old ' + first)).toHaveLength(2);
    await answer();
    for (const ws of [a, b]) expect((await scanMemoryFiles(ws)).filter(item => item.private)).toHaveLength(2);
    expect(done()).toBe(true);
  });

  it('updates pending items after a later registration, dropping missing legacy files', async () => {
    put(old, second, text('Saved'));
    useSettingsStore.setState({ pendingMemoryAudit: [first, second].map(filename => ({
      workspacePath: a, filenameHash: digest(filename), beforeMigration: true,
    })) });
    await start();
    await registerProject(a);
    expect(pending()).toEqual([{ workspacePath: a, filenameHash: digest(second), beforeMigration: false }]);
  });

  it('waits for startup, asks once about a shared legacy file and records both copies', async () => {
    mkdirSync(old, { recursive: true });
    useWorkspaceStore.setState({ recentPaths: [a, b] });
    await start();
    put(old, first, text('Payroll'));
    notify();
    const startup = start(true);
    render(<SensitiveAuditDialog />, { wrapper: DesignSystemProvider });
    await ask();
    await startup;
    expect(screen.getAllByRole('checkbox')).toHaveLength(1);
    await answer();
    expect(pending().map(item => item.workspacePath).sort()).toEqual([a, b]);
  });

  it('preserves a retry on a read error, then retires it after a manual privacy change', async () => {
    put(globalDir(), first, text('Payroll'));
    useSettingsStore.setState({ pendingMemoryAudit: [{ workspacePath: null, filenameHash: digest(first), beforeMigration: false }] });
    const ipc = vi.mocked(invoke).getMockImplementation()!;
    let denied = true;
    vi.mocked(invoke).mockImplementation(async <T,>(cmd: string, args?: unknown) => {
      if (cmd === 'memory_read' && denied) {
        denied = false;
        throw new Error('EACCES');
      }
      return ipc(cmd, args as Record<string, unknown>) as Promise<T>;
    });
    render(<SensitiveAuditDialog />, { wrapper: DesignSystemProvider });
    await ask();
    expect(done()).toBe(false);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    await act(async () => { await setMemoryPrivate(first, true); });
    put(globalDir(), first, text('Someone else'));
    expect(pending()).toEqual([]);
    expect(done()).toBe(true);
  });
  it.each([a, null])('does not reimport cleared entries after restart in %s', async ws => {
    const workspace = ws ? join(home, 'workspace') : null;
    const source = join(workspace ?? home, '.abu', 'memory');
    put(source, 'entries.json', JSON.stringify([{ category: 'feedback', summary: 'Legacy', content: 'Imported' }]));
    if (workspace) await registerProject(workspace);
    const dir = workspace ? folder(workspace) : globalDir();
    mkdirSync(dir, { recursive: true });
    if (workspace) await migrateWorkspaceIfNeeded(workspace);
    else await migrateMemdirIfNeeded();
    expect(await scanMemoryFiles(workspace)).toHaveLength(1);
    await clearAllMemories(workspace);
    await start();
    if (workspace) await migrateWorkspaceIfNeeded(workspace);
    else {
      vi.resetModules();
      await (await import('@/core/memdir/migrate')).migrateMemdirIfNeeded();
    }
    expect(await scanMemoryFiles(workspace)).toHaveLength(0);
  });
});

const memoryWithoutSecrets = '---\nname: Other\n---\nNo secrets';

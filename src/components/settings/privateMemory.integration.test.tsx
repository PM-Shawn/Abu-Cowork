// @vitest-environment happy-dom
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { homeDir } from '@tauri-apps/api/path';
import { readDir, readTextFile, remove } from '@tauri-apps/plugin-fs';
import { useSettingsStore } from '@/stores/settingsStore';
import { useToastStore } from '@/stores/toastStore';
import { useWorkspaceStore } from '@/stores/workspaceStore';
import { _resetCachedHome } from '@/core/memdir/paths';
import { startProjectMigration } from '@/core/memdir/projectStartup';
import { registerProject } from '@/core/memdir/projectAccess';
import { projectKey } from '@/core/memdir/projectKey';
import { sanitizePath } from '@/core/memdir/legacyProjectKey';
import { deleteMemory, setMemoryPrivate } from '@/core/memdir/write';
import { loadMemoryIndex, scanMemoryFiles } from '@/core/memdir/scan';
import { updateMemoryTool } from '@/core/tools/definitions/memoryTools';
import { readMemoryTool } from '@/core/tools/definitions/recallTool';
import { initLanguage } from '@/i18n';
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
    if (failCopy && stage === 'copied' && (!failedWorkspace || file.includes(projectKey(failedWorkspace)))) throw new Error('ENOSPC');
  } });
  vi.mocked(invoke).mockImplementation(async <T,>(cmd: string, args?: unknown) => {
    const data = args as { paths: string[]; workspacePath: string; filename: string; path: string; content: string };
    if (cmd === 'project_start') return host.start(data.paths);
    if (cmd === 'project_prepare') return host.prepare(data.workspacePath, data);
    if (cmd === 'project_delete') return host.delete(data);
    if (cmd === 'project_audit') return host.audit(data);
    if (cmd === 'project_private') {
      if (blocked.has(data.filename)) throw new Error('/work/private salary $73000');
      return host.makePrivate(data);
    }
    if (cmd === 'atomic_write_text') writeFileSync(data.path, data.content);
    return undefined as T;
  });
  if (skipUpdate) await host.start([a, b]);
  else await startProjectMigration();
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(1_700_000_000_000);
  initLanguage('zh-CN');
  home = mkdtempSync(resolve('.agent/private-'));
  old = join(home, '.abu', 'projects', sanitizePath(a), 'memory');
  blocked = new Set();
  vi.mocked(homeDir).mockResolvedValue(home);
  _resetCachedHome();
  vi.mocked(readTextFile).mockImplementation(async file => readFileSync(file, 'utf8'));
  vi.mocked(remove).mockImplementation(async file => rmSync(file));
  vi.mocked(readDir).mockImplementation(async dir => readdirSync(dir, { withFileTypes: true }).map(file => ({
    name: file.name, isDirectory: file.isDirectory(), isFile: file.isFile(), isSymlink: file.isSymbolicLink(),
  })));
  useWorkspaceStore.setState({ recentPaths: [] });
  useSettingsStore.setState({ pendingMemoryAudit: [], hasRunSensitiveAudit_v015: false, shouldRunMemoryAudit: false, systemSettingsOpen: true });
  await start();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
  initLanguage('en-US');
  useWorkspaceStore.setState({ recentPaths: [] });
  useSettingsStore.setState(original);
  _resetCachedHome();
  rmSync(home, { recursive: true, force: true });
});

describe('private memory', () => {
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
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('project_delete', { workspacePath: a, target: 'memory/' + safe }));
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
    vi.mocked(readTextFile).mockRejectedValueOnce(new Error('EACCES'));
    render(<SensitiveAuditDialog />, { wrapper: DesignSystemProvider });
    await ask();
    expect(done()).toBe(false);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    await act(async () => { await setMemoryPrivate(first, true); });
    put(globalDir(), first, text('Someone else'));
    expect(pending()).toEqual([]);
    expect(done()).toBe(true);
  });
});

const memoryWithoutSecrets = '---\nname: Other\n---\nNo secrets';

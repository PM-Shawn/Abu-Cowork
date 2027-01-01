import { describe, expect, it, vi } from 'vitest';
import { keepResultFile, replyFiles, resultFilesOf, workspaceRelativePath, writtenBackPath, type CloudResultFile } from './resultFiles';
import type { CloudTaskDeps } from './uploadPlan';

const SHA = (digit: string) => digit.repeat(64);
const file = (path: string, extra: Partial<CloudResultFile> = {}): CloudResultFile => ({ path, size: 3, sha256: SHA('a'), executable: false, ...extra });

describe('resultFilesOf', () => {
  it('lists what the task created or changed, without links, deletions and attachments', () => {
    expect(resultFilesOf([
      { kind: 'created', path: 'report.md', size: 3, executable: false, newSha256: SHA('a') },
      { kind: 'modified', path: 'run.sh', size: 4, executable: true, newSha256: SHA('b'), baseSha256: SHA('c') },
      { kind: 'deleted', path: 'old.md', size: 1, executable: false, baseSha256: SHA('d') },
      { kind: 'created', path: 'latest', size: 9, executable: false, newSha256: SHA('e'), linkTarget: 'report.md' },
      { kind: 'created', path: '.abu-attachments/photo.png', size: 5, executable: false, newSha256: SHA('f') },
    ])).toEqual([file('report.md'), { path: 'run.sh', size: 4, sha256: SHA('b'), executable: true }]);
  });
});

describe('where a presented file is', () => {
  it('names only paths inside the task folder', () => {
    expect(workspaceRelativePath('/workspace/out/chart.png')).toBe('out/chart.png');
    expect(workspaceRelativePath('/workspace')).toBeNull();
    expect(workspaceRelativePath('/workspace-old/chart.png')).toBeNull();
    expect(workspaceRelativePath('/root/chart.png')).toBeNull();
  });

  it('is under the folder on this computer, by the name the cloud version was saved under', () => {
    expect(writtenBackPath('/workspace/out/chart.png', '/Users/me/Reports/', {})).toBe('/Users/me/Reports/out/chart.png');
    expect(writtenBackPath('/workspace/out/chart.png', 'D:\\Reports', { 'out/chart.png': 'out/chart（云端）.png' })).toBe('D:\\Reports/out/chart（云端）.png');
    expect(writtenBackPath('/root/chart.png', '/Users/me/Reports', {})).toBeNull();
  });
});

describe('replyFiles', () => {
  const files = [file('a.md'), file('b.png'), file('notes.txt')];

  it('shows the presented files the server still holds, in the order they were presented', () => {
    expect(replyFiles([{ path: '/workspace/b.png', description: 'Chart' }, { path: '/workspace/gone.md' }, { path: '/workspace/a.md' }], files, null))
      .toEqual([{ ...file('b.png'), description: 'Chart' }, file('a.md')]);
  });

  it('adds the files no reply presented to the last reply', () => {
    expect(replyFiles([{ path: '/workspace/b.png' }], files, [{ path: '/workspace/a.md' }, { path: '/workspace/b.png' }]).map((entry) => entry.path))
      .toEqual(['b.png', 'notes.txt']);
  });

  it('leaves out other material of a cloud folder', () => {
    const held = files.map((entry) => ({ ...entry, folderId: 'folder-1' }));
    expect(replyFiles([{ path: '/workspace/a.md' }], held, [{ path: '/workspace/a.md' }]).map((entry) => entry.path)).toEqual(['a.md']);
  });
});

describe('keepResultFile', () => {
  function deps(kept: string | null, offers: Record<string, unknown>) {
    const host = vi.fn(async (_action: string, request?: Record<string, unknown>) => (request?.header ? `/kept/${String(request.sha256)}` : kept));
    const call = vi.fn(async (method: string) => offers[method]);
    return { host, call, deps: { serverId: 'server-1', host, call } as unknown as CloudTaskDeps };
  }

  it('reads a copy this computer has without asking the server', async () => {
    const { deps: used, call } = deps('/kept/report.md', {});
    await expect(keepResultFile(used, 'cloud-1', 'local-1', file('out/report.md'), () => false)).resolves.toBe('/kept/report.md');
    expect(call).not.toHaveBeenCalled();
  });

  it('answers null for a file this computer has no copy of while the server is out of reach', async () => {
    const { deps: used, call } = deps(null, {});
    await expect(keepResultFile(used, 'cloud-1', 'local-1', file('out/report.md'), () => false)).resolves.toBeNull();
    expect(call).not.toHaveBeenCalled();
  });

  it('keeps the version the server offers now', async () => {
    const header = { transferId: 't', kind: 'download', offset: 0 };
    const { deps: used, host } = deps(null, { 'results.get': { ...header, revision: 2, size: 4, sha256: SHA('b') } });
    await expect(keepResultFile(used, 'cloud-1', 'local-1', file('out/report.md'), () => true)).resolves.toBe(`/kept/${SHA('b')}`);
    expect(host).toHaveBeenLastCalledWith('file.keep', { serverId: 'server-1', localConversationId: 'local-1', name: 'report.md', sha256: SHA('b'), header });
  });

  it('reads a file of a cloud folder from that folder', async () => {
    const header = { transferId: 't', kind: 'download', offset: 0 };
    const { deps: used, call } = deps(null, { 'cloudFolders.files.get': header });
    await expect(keepResultFile(used, 'cloud-1', 'local-1', file('out/report.md', { folderId: 'folder-1' }), () => true)).resolves.toBe(`/kept/${SHA('a')}`);
    expect(call).toHaveBeenCalledExactlyOnceWith('cloudFolders.files.get', { folderId: 'folder-1', path: 'out/report.md' });
  });
});

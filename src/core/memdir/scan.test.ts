import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { invoke } from '@tauri-apps/api/core';
import * as sidecar from '../../../sidecar/src/shims/memdirScan';
import { runtimeHostContext } from '../../../sidecar/src/runtimeHostContext';
import type { RuntimeHost } from '@/core/agent/runtimeHost';
import { projectKey } from './projectKey';
import { memoryHash } from './privateMemory';
import { readTextFile, readDir } from '@tauri-apps/plugin-fs';
import { scanMemoryFiles, readMemoryFile, loadMemoryIndex, formatMemoryManifest } from './scan';
import { _resetCachedHome } from './paths';

const mockReadTextFile = vi.mocked(readTextFile);
const mockReadDir = vi.mocked(readDir);
const { createProjectHost } = createRequire(import.meta.url)('../../../electron/projectHost.cjs');

function routeSidecarReads(home: string) {
  const host = createProjectHost({ home, appDataDir: home });
  const other = vi.mocked(invoke).getMockImplementation()!;
  vi.mocked(invoke).mockImplementation(async <T>(cmd: string, args?: Record<string, unknown>) => {
    if (cmd === 'memory_read' && String(args?.filePath).startsWith(home.replaceAll('\\', '/'))) {
      return host.memory(cmd, args);
    }
    return other(cmd, args) as Promise<T>;
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(invoke).mockReset();
  _resetCachedHome();
});

const VALID_FRONTMATTER = `---
name: Test memory
description: A test memory entry
type: feedback
source: agent_explicit
created: 1700000000000
updated: 1700000000000
accessCount: 3
---

This is the content body.`;

const MINIMAL_FRONTMATTER = `---
name: Minimal
type: user
---

Content here.`;

describe('scanMemoryFiles', () => {
  it('limits a worker to its assigned project and verifies mixed-case files without desktop IPC', async () => {
    mkdirSync(resolve('.agent'), { recursive: true });
    const home = mkdtempSync(resolve('.agent/worker-memory-'));
    const key = projectKey('/work/assigned');
    const host = { memoryProjectKey: key, directories: { homeDir: home } } as RuntimeHost;
    try {
      const dir = join(home, '.abu', 'projects', key, 'memory');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'note.MD'), VALID_FRONTMATTER);
      writeFileSync(join(dir, 'broken.md'), new Uint8Array([0xff]));
      writeFileSync(join(dir, 'MEMORY.md'), 'stale\nprivate continuation');
      symlinkSync(join(dir, 'note.MD'), join(dir, 'linked.md'), 'file');
      await runtimeHostContext.run(host, async () => {
        const scan = await sidecar.scanMemory('/work/assigned');
        expect(scan.headers).toMatchObject([{ filename: 'note.MD', sha256: memoryHash(VALID_FRONTMATTER) }]);
        expect(scan.withheld.sort()).toEqual(['broken.md', 'linked.md']);
        expect(await sidecar.readMemory(dir, 'linked.md')).toEqual({ status: 'unreadable' });
        expect(await sidecar.loadMemoryIndex('/work/assigned')).not.toContain('private continuation');
        expect(await sidecar.scanMemoryFilesCached('/mounted')).toHaveLength(1);
        const other = { ...host, memoryProjectKey: projectKey('/work/other') };
        await runtimeHostContext.run(other, async () => {
          expect(await sidecar.scanMemoryFilesCached('/mounted')).toEqual([]);
        });
        await expect(sidecar.readMemory(join(home, '.abu', 'projects', projectKey('/work/other'), 'memory'), 'note.MD'))
          .rejects.toThrow('Invalid memory directory');
      });
      expect(invoke).not.toHaveBeenCalled();
    } finally {
      sidecar._resetScanCache();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('rejects a file replaced by a symlink while the sidecar is scanning', async () => {
    const home = mkdtempSync(resolve('.agent/scan-'));
    vi.stubEnv('ABU_HOME_DIR', home);
    routeSidecarReads(home);
    try {
      const dir = join(home, '.abu/memory');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'note.md'), VALID_FRONTMATTER);
      writeFileSync(join(home, 'outside.md'), VALID_FRONTMATTER);
      const headers = await sidecar.scanMemoryFiles(null, false, () => {
        rmSync(join(dir, 'note.md'));
        symlinkSync(join(home, 'outside.md'), join(dir, 'note.md'));
      });
      expect(headers).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  });
  it('never joins a backslash-containing directory entry to the memory path', async () => {
    mockReadDir.mockResolvedValueOnce([{ name: '..\\outside.md', isFile: true, isDirectory: false, isSymlink: false }]);
    mockReadTextFile.mockResolvedValue(VALID_FRONTMATTER);
    await expect(scanMemoryFiles()).rejects.toThrow();
    expect(mockReadTextFile).not.toHaveBeenCalled();
  });
  it.each([
    '---\nname: topic\nprivate: yes\n---\ntext\ntype: user\nsource: user_manual\ncreated: 1\nupdated: 2\naccessCount: 0\nprivate: no\n---\n\n73000',
    VALID_FRONTMATTER.replace('accessCount: 3', 'extra: value\n'.repeat(32) + 'private: YES'),
    VALID_FRONTMATTER.replace('type: feedback', '---\ncontinued\ntype: feedback')
      .replace('accessCount: 3', 'accessCount: 3\nprivate: yes'),
    ...['type: project', 'private: no'].map(field => VALID_FRONTMATTER
      .replace('type: feedback', field + '\n---\nmore\ntype: feedback')
      .replace('accessCount: 3', 'accessCount: 3\nprivate: yes')),
  ])('uses the same full header in the renderer and the sidecar for scans and single reads %#', async raw => {
    const parent = resolve('.agent');
    mkdirSync(parent, { recursive: true });
    const home = mkdtempSync(join(parent, 'memory-flags-'));
    vi.stubEnv('ABU_HOME_DIR', home);
    routeSidecarReads(home);
    try {
      const folder = join(home, '.abu', 'memory');
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, 'note.md'), raw);
      writeFileSync(join(folder, 'MEMORY.md'), '[note.md](note.md)');
      expect.soft(await sidecar.loadMemoryIndex(null)).not.toContain('note.md');
      mockReadDir.mockResolvedValueOnce([{ name: 'note.md', isFile: true, isDirectory: false, isSymlink: false }]);
      mockReadTextFile.mockResolvedValue(raw);
      for (const reader of [{ scanMemoryFiles, readMemoryFile }, sidecar]) {
        const count = vi.fn();
        const headers = await reader.scanMemoryFiles(null, false, count);
        expect(count).toHaveBeenCalledExactlyOnceWith(1);
        expect(headers).toHaveLength(1);
        expect.soft(headers[0].private).toBe(true);
        expect.soft((await reader.readMemoryFile(headers[0].filePath))?.header.private).toBe(true);
      }
    } finally {
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('skips linked files during inspection and rejects invalid private fields on every read', async () => {
    mockReadDir.mockResolvedValueOnce([
      { name: 'linked.md', isDirectory: false, isFile: false, isSymlink: true },
      { name: 'invalid.md', isDirectory: false, isFile: true, isSymlink: false },
    ]);
    mockReadTextFile.mockResolvedValue('---\nname: Invalid\nprivate: maybe\n---\ntext');
    expect(await scanMemoryFiles('/work', true)).toEqual([]);
    expect(mockReadTextFile).toHaveBeenCalledTimes(1);
    expect(await readMemoryFile('/invalid.md')).toBeNull();
  });

  it('returns empty array when directory does not exist', async () => {
    mockReadDir.mockRejectedValueOnce(new Error('ENOENT: no such directory'));
    const result = await scanMemoryFiles(null);
    expect(result).toEqual([]);
  });

  it('reports a denied directory even on the first scan', async () => {
    mockReadDir.mockRejectedValueOnce(new Error('EACCES'));
    await expect(scanMemoryFiles(null)).rejects.toThrow('Cannot read memory directory');
  });

  it('skips MEMORY.md and non-md files', async () => {
    mockReadDir.mockResolvedValueOnce([
      { name: 'MEMORY.md', isDirectory: false, isFile: true, isSymlink: false },
      { name: 'notes.txt', isDirectory: false, isFile: true, isSymlink: false },
      { name: 'feedback_test.md', isDirectory: false, isFile: true, isSymlink: false },
    ] as Awaited<ReturnType<typeof readDir>>);
    mockReadTextFile.mockResolvedValueOnce(VALID_FRONTMATTER);

    const result = await scanMemoryFiles(null);
    expect(result).toHaveLength(1);
    expect(result[0].filename).toBe('feedback_test.md');
  });

  it('parses frontmatter correctly', async () => {
    mockReadDir.mockResolvedValueOnce([
      { name: 'feedback_test.md', isDirectory: false, isFile: true, isSymlink: false },
    ] as Awaited<ReturnType<typeof readDir>>);
    mockReadTextFile.mockResolvedValueOnce(VALID_FRONTMATTER);

    const result = await scanMemoryFiles(null);
    expect(result).toHaveLength(1);
    expect(result[0].name).toBe('Test memory');
    expect(result[0].description).toBe('A test memory entry');
    expect(result[0].type).toBe('feedback');
    expect(result[0].source).toBe('agent_explicit');
    expect(result[0].created).toBe(1700000000000);
    expect(result[0].accessCount).toBe(3);
  });

  it('defaults missing fields', async () => {
    mockReadDir.mockResolvedValueOnce([
      { name: 'user_minimal.md', isDirectory: false, isFile: true, isSymlink: false },
    ] as Awaited<ReturnType<typeof readDir>>);
    mockReadTextFile.mockResolvedValueOnce(MINIMAL_FRONTMATTER);

    const result = await scanMemoryFiles(null);
    expect(result).toHaveLength(1);
    expect(result[0].source).toBe('user_manual'); // default
    expect(result[0].description).toBe('Minimal'); // falls back to name
  });

  it('skips files without name in frontmatter', async () => {
    mockReadDir.mockResolvedValueOnce([
      { name: 'bad.md', isDirectory: false, isFile: true, isSymlink: false },
    ] as Awaited<ReturnType<typeof readDir>>);
    mockReadTextFile.mockResolvedValueOnce('---\ntype: user\n---\nno name');

    const result = await scanMemoryFiles(null);
    expect(result).toHaveLength(0);
  });

  it('sorts by updated time descending', async () => {
    mockReadDir.mockResolvedValueOnce([
      { name: 'old.md', isDirectory: false, isFile: true, isSymlink: false },
      { name: 'new.md', isDirectory: false, isFile: true, isSymlink: false },
    ] as Awaited<ReturnType<typeof readDir>>);
    mockReadTextFile
      .mockResolvedValueOnce('---\nname: Old\nupdated: 1000\n---\nold')
      .mockResolvedValueOnce('---\nname: New\nupdated: 2000\n---\nnew');

    const result = await scanMemoryFiles(null);
    expect(result[0].name).toBe('New');
    expect(result[1].name).toBe('Old');
  });
});

describe('readMemoryFile', () => {
  it('returns header and body content', async () => {
    mockReadTextFile.mockResolvedValueOnce(VALID_FRONTMATTER);
    const result = await readMemoryFile('/mock/feedback_test.md');
    expect(result).not.toBeNull();
    expect(result!.header.name).toBe('Test memory');
    expect(result!.content).toBe('This is the content body.');
  });

  it('returns null for files without frontmatter name', async () => {
    mockReadTextFile.mockResolvedValueOnce('just plain text');
    const result = await readMemoryFile('/mock/bad.md');
    expect(result).toBeNull();
  });

  it('returns null when file is unreadable', async () => {
    mockReadTextFile.mockRejectedValueOnce(new Error('EACCES: permission denied'));
    const result = await readMemoryFile('/mock/missing.md');
    expect(result).toBeNull();
  });
});

describe('loadMemoryIndex', () => {
  it('uses only readable current entries even when the index has a stale private filename', async () => {
    mockReadDir.mockResolvedValueOnce(['test.md', 'salary_73000.md', 'bad.md'].map(name => ({
      name, isFile: true, isDirectory: false, isSymlink: false,
    })));
    mockReadTextFile.mockImplementation(async path => {
      if (String(path).endsWith('MEMORY.md')) return '# Memory Index\n- [bad](bad.md)\nsecret continuation\n- salary_73000.md';
      if (String(path).endsWith('test.md')) return VALID_FRONTMATTER;
      if (String(path).endsWith('bad.md')) return '---\nname: Missing';
      return VALID_FRONTMATTER.replace('accessCount: 3', 'private: true');
    });
    const result = await loadMemoryIndex(null);
    expect(result).toContain('test.md');
    expect(result).not.toMatch(/73000|bad.md|secret continuation/);
  });

  it('returns empty string when file does not exist', async () => {
    mockReadDir.mockResolvedValueOnce([]);
    const result = await loadMemoryIndex(null);
    expect(result).toBe('');
  });
});

describe('formatMemoryManifest', () => {
  it('formats headers as manifest lines', () => {
    const headers = [
      {
        filename: 'feedback_test.md', filePath: '/mock/feedback_test.md',
        name: 'Test', description: 'A test', type: 'feedback' as const,
        source: 'agent_explicit' as const, created: 1700000000000, updated: 1700000000000,
        accessCount: 0, private: false,
      },
    ];
    const result = formatMemoryManifest(headers);
    expect(result).toContain('[feedback]');
    expect(result).toContain('feedback_test.md');
    expect(result).toContain('A test');
  });
});

describe('private field parsing', () => {
  it('parses private: true', async () => {
    mockReadDir.mockResolvedValueOnce([
      { name: 'private_test.md', isDirectory: false, isFile: true, isSymlink: false },
    ] as Awaited<ReturnType<typeof readDir>>);
    mockReadTextFile.mockResolvedValueOnce(`---
name: Secret
type: reference
private: true
---
secret content`);

    const result = await scanMemoryFiles(null);
    expect(result).toHaveLength(1);
    expect(result[0].private).toBe(true);
  });

  it('defaults private to false when missing', async () => {
    mockReadDir.mockResolvedValueOnce([
      { name: 'plain.md', isDirectory: false, isFile: true, isSymlink: false },
    ] as Awaited<ReturnType<typeof readDir>>);
    mockReadTextFile.mockResolvedValueOnce(MINIMAL_FRONTMATTER);

    const result = await scanMemoryFiles(null);
    expect(result[0].private).toBe(false);
  });

  it('treats private: false as false', async () => {
    mockReadDir.mockResolvedValueOnce([
      { name: 'plain.md', isDirectory: false, isFile: true, isSymlink: false },
    ] as Awaited<ReturnType<typeof readDir>>);
    mockReadTextFile.mockResolvedValueOnce(`---
name: Plain
type: user
private: false
---
content`);

    const result = await scanMemoryFiles(null);
    expect(result[0].private).toBe(false);
  });
});

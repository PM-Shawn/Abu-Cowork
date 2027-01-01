import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { getMemoryDir, getMemoryEntrypoint, isMemoryPath, _resetCachedHome } from './paths';
import { sanitizePath } from './legacyProjectKey';
import { projectKey } from './projectKey';
import { getMemoryDir as sidecarMemoryDir } from '../../../sidecar/src/shims/memdirPaths';
import { invoke } from '@tauri-apps/api/core';

describe('projectKey', () => {
  afterEach(() => vi.unstubAllEnvs());
  it('separates folders with the same legacy name', () => {
    expect(projectKey('/work/合同')).not.toBe(projectKey('/work/工资'));
    expect(projectKey('/work/a-b')).not.toBe(projectKey('/work/a_b'));
    expect(projectKey('/work/A')).not.toBe(projectKey('/work/a'));
    expect(projectKey('/work/' + 'a'.repeat(40))).toMatch(/^p2_a{32}_[a-f0-9]{64}$/);
  });

  it('normalizes separators, NFC, drive letters and UNC paths', () => {
    expect(projectKey('/a//é/')).toBe(projectKey('/a/e\u0301'));
    expect(projectKey('C:\\Work\\A')).toBe(projectKey('c:/work/a/'));
    expect(projectKey('\\\\Server\\Share')).toBe(projectKey('//server/share/'));
    expect(projectKey('//server/share')).not.toBe(projectKey('/server/share'));
    expect(projectKey('C:/')).toBe(projectKey('c:\\'));
    expect(projectKey('/')).not.toBe(projectKey(''));
  });

  it('prepares the same project in both processes', async () => {
    vi.stubEnv('ABU_HOME_DIR', '/Users/testuser');
    const ws = '/work/合同';
    for (const resolve of [getMemoryDir, sidecarMemoryDir]) {
      expect(await resolve(ws)).toContain(`/projects/${projectKey(ws)}/memory`);
      expect(invoke).toHaveBeenLastCalledWith('project_prepare', { workspacePath: ws });
    }
  });
});

beforeEach(() => {
  _resetCachedHome();
});

describe('sanitizePath', () => {
  it('replaces non-alphanumeric chars with hyphens', () => {
    expect(sanitizePath('/Users/didi/Documents/my-project')).toBe('-Users-didi-Documents-my-project');
  });

  it('handles Windows-style paths', () => {
    expect(sanitizePath('C:\\Users\\test\\project')).toBe('C--Users-test-project');
  });

  it('truncates long paths and appends hash', () => {
    const longPath = '/a'.repeat(300);
    const result = sanitizePath(longPath);
    expect(result.length).toBeLessThan(220);
    expect(result).toContain('-'); // hash suffix
  });

  it('returns short paths unchanged (except sanitization)', () => {
    expect(sanitizePath('simple')).toBe('simple');
  });
});

describe('getMemoryDir', () => {
  it('returns global memory dir when no workspace', async () => {
    const dir = await getMemoryDir(null);
    expect(dir).toBe('/Users/testuser/.abu/memory');
  });

  it('returns global memory dir when undefined', async () => {
    const dir = await getMemoryDir(undefined);
    expect(dir).toBe('/Users/testuser/.abu/memory');
  });

  it('returns project memory dir with sanitized workspace path', async () => {
    const dir = await getMemoryDir('/Users/didi/Desktop/Test');
    expect(dir).toContain('/.abu/projects/');
    expect(dir).toContain('/memory');
    expect(dir).not.toContain(' '); // should be sanitized
  });

  it('uses a supplied project key for memory paths even when the workspace is mounted elsewhere', async () => {
    const root = '/Users/testuser/.abu/projects/cloud-folder-42/memory';
    expect(await getMemoryDir('/mnt/task', 'cloud-folder-42')).toBe(root);
    expect(await getMemoryEntrypoint(null, 'cloud-folder-42')).toBe(`${root}/MEMORY.md`);
  });

  it.each(['', '..', '../other', 'project\\other'])('rejects invalid project key %j', async (key) => {
    await expect(getMemoryDir(null, key)).rejects.toThrow('Invalid project key');
  });
});

describe('getMemoryEntrypoint', () => {
  it('returns MEMORY.md path in global dir', async () => {
    const path = await getMemoryEntrypoint(null);
    expect(path).toBe('/Users/testuser/.abu/memory/MEMORY.md');
  });

  it('returns MEMORY.md path in workspace dir', async () => {
    const path = await getMemoryEntrypoint('/workspace');
    expect(path).toContain('/MEMORY.md');
    expect(path).toContain('/projects/');
  });
});

describe('isMemoryPath', () => {
  it('matches global memory dir', async () => {
    expect(await isMemoryPath('/Users/testuser/.abu/memory/test.md')).toBe(true);
  });

  it('matches global memory dir root', async () => {
    expect(await isMemoryPath('/Users/testuser/.abu/memory')).toBe(true);
  });

  it('matches project memory dir', async () => {
    expect(await isMemoryPath('/Users/testuser/.abu/projects/some-key/memory/test.md')).toBe(true);
  });

  it('rejects non-memory paths under .abu', async () => {
    expect(await isMemoryPath('/Users/testuser/.abu/agents/abu/memory.md')).toBe(false);
  });

  it('rejects paths outside .abu', async () => {
    expect(await isMemoryPath('/Users/testuser/Documents/memory/test.md')).toBe(false);
  });

  it('rejects project path without memory segment', async () => {
    expect(await isMemoryPath('/Users/testuser/.abu/projects/some-key/skills/test.md')).toBe(false);
  });
});

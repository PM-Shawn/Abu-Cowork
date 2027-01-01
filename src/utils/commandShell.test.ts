import { describe, it, expect, afterEach, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { getCommandShell, initCommandShell } from './commandShell';
import { setPlatformForTest } from '../test/helpers';

describe('commandShell', () => {
  let cleanup: () => void;
  afterEach(() => cleanup?.());

  it('is the base name of SHELL, read through the command host', async () => {
    cleanup = setPlatformForTest('macos');
    vi.mocked(invoke).mockResolvedValueOnce({ SHELL: '/opt/homebrew/bin/fish' });
    await initCommandShell();
    expect(vi.mocked(invoke)).toHaveBeenLastCalledWith('get_env_vars', { names: ['SHELL'] });
    expect(getCommandShell()).toBe('fish');
  });

  it('is zsh when SHELL is not set, as the command host falls back to /bin/zsh', async () => {
    cleanup = setPlatformForTest('macos');
    vi.mocked(invoke).mockResolvedValueOnce({});
    await initCommandShell();
    expect(getCommandShell()).toBe('zsh');
  });

  it('stays unread (null) when the command host cannot be asked, as before it is read', async () => {
    vi.resetModules();
    const { invoke: hostInvoke } = await import('@tauri-apps/api/core');
    const fresh = await import('./commandShell');
    vi.mocked(hostInvoke).mockRejectedValueOnce(new Error('command host unavailable'));
    expect(fresh.getCommandShell()).toBeNull();
    await expect(fresh.initCommandShell()).rejects.toThrow('command host unavailable');
    expect(fresh.getCommandShell()).toBeNull();
  });

  it('reads nothing on Windows, where commands run in PowerShell', async () => {
    cleanup = setPlatformForTest('windows');
    vi.mocked(invoke).mockClear();
    await initCommandShell();
    expect(vi.mocked(invoke)).not.toHaveBeenCalled();
  });
});

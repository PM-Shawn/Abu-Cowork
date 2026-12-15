import { afterEach, expect, it, vi } from 'vitest';
import { runMaintenance } from './maintenance';

afterEach(() => { vi.restoreAllMocks(); });

it('names each failed step, reports every failure of the round and runs the other steps', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const swept = vi.fn();
  const backup = new Error('disk write failed');
  const expiry = new Error('undo point unreadable');
  const error = await runMaintenance({
    pairingSweep: swept,
    autoBackup: async () => { throw backup; },
    undoExpiry: () => { throw expiry; },
  });
  expect(swept).toHaveBeenCalledOnce();
  expect(error).toBe('autoBackup: Error: disk write failed; undoExpiry: Error: undo point unreadable');
  expect(warn.mock.calls).toEqual([['[daemon] autoBackup failed:', backup], ['[daemon] undoExpiry failed:', expiry]]);
});

it('reports no failure for a round whose steps all succeed', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  expect(await runMaintenance({ pairingSweep: async () => {}, undoExpiry: () => {} })).toBeNull();
  expect(warn).not.toHaveBeenCalled();
});

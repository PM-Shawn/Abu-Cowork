import { describe, expect, it, vi } from 'vitest';
import type { CloudSnapshot } from './connection';
import { watchInterruptions, type InterruptionPromptDeps } from './interruptionPrompts';

function fakeConnection(status: CloudSnapshot['status']) {
  const listeners = new Set<() => void>();
  let snapshot: CloudSnapshot = { status, server: null, revision: 0 };
  return {
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    getSnapshot: () => snapshot,
    set(next: CloudSnapshot['status']) {
      snapshot = { ...snapshot, status: next };
      for (const listener of listeners) listener();
    },
  };
}

function setup(status: CloudSnapshot['status'], recorded: string[], titles: Record<string, string>, movable: Set<string>) {
  const connection = fakeConnection(status);
  let interrupted = [...recorded];
  let wake: (() => void) | undefined;
  const deps = {
    connection,
    list: vi.fn(async () => [...interrupted]),
    dismiss: vi.fn(async (id: string) => { interrupted = interrupted.filter(item => item !== id); }),
    onWake: (listener: () => void) => { wake = listener; return () => { wake = undefined; }; },
    entry: async (id: string) => (titles[id] === undefined ? undefined : { title: titles[id] }),
    canHandOff: (id: string, entry: { title: string }) => movable.has(id) && entry.title === titles[id],
    prompt: vi.fn(),
  } satisfies InterruptionPromptDeps;
  return { deps, connection, wake: () => wake?.(), interrupt: (id: string) => { interrupted.push(id); }, remaining: () => interrupted };
}

describe('watchInterruptions', () => {
  it('prompts 交给云端继续 for each interrupted conversation that can move, once, and clears the record of every one', async () => {
    const { deps, remaining } = setup('connected', ['notes', 'in-cloud', 'deleted'], { notes: 'Weekly report', 'in-cloud': 'Draft' }, new Set(['notes']));
    const stop = watchInterruptions(deps);
    await vi.waitFor(() => expect(remaining()).toEqual([]));
    expect(deps.prompt).toHaveBeenCalledExactlyOnceWith('notes', 'Weekly report');
    stop();
  });

  it('waits for the server to be connected before it prompts', async () => {
    const { deps, connection, remaining } = setup('offline', ['notes'], { notes: 'Weekly report' }, new Set(['notes']));
    const stop = watchInterruptions(deps);
    await Promise.resolve();
    expect(deps.list).not.toHaveBeenCalled();
    connection.set('connecting');
    expect(deps.list).not.toHaveBeenCalled();
    connection.set('connected');
    await vi.waitFor(() => expect(deps.prompt).toHaveBeenCalledExactlyOnceWith('notes', 'Weekly report'));
    expect(remaining()).toEqual([]);
    stop();
  });

  it('clears the records without a prompt when no server is paired', async () => {
    const { deps, remaining } = setup('unpaired', ['notes'], { notes: 'Weekly report' }, new Set(['notes']));
    const stop = watchInterruptions(deps);
    await vi.waitFor(() => expect(remaining()).toEqual([]));
    expect(deps.prompt).not.toHaveBeenCalled();
    stop();
  });

  it('prompts again when the computer wakes up after a sleep interrupted another conversation', async () => {
    const { deps, wake, interrupt } = setup('connected', [], { notes: 'Weekly report' }, new Set(['notes']));
    const stop = watchInterruptions(deps);
    await vi.waitFor(() => expect(deps.list).toHaveBeenCalledTimes(1));
    interrupt('notes');
    wake();
    wake();
    await vi.waitFor(() => expect(deps.list).toHaveBeenCalledTimes(3));
    expect(deps.prompt).toHaveBeenCalledExactlyOnceWith('notes', 'Weekly report');
    stop();
  });

  it('stops listening once it is stopped', async () => {
    const { deps, connection, wake } = setup('offline', ['notes'], { notes: 'Weekly report' }, new Set(['notes']));
    const stop = watchInterruptions(deps);
    stop();
    connection.set('connected');
    wake();
    await Promise.resolve();
    expect(deps.list).not.toHaveBeenCalled();
  });
});

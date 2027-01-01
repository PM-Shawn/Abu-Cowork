import { describe, expect, it, vi } from 'vitest';
import { watchCloudTasks } from './writeBack';

function connection() {
  const listeners = new Set<() => void>();
  let snapshot = { status: 'offline', revision: 0, server: { serverId: 's' } as unknown };
  return {
    subscribe: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); },
    getSnapshot: () => snapshot,
    connect: vi.fn(async () => {}),
    set(patch: Partial<typeof snapshot>) {
      snapshot = { ...snapshot, ...patch };
      for (const listener of listeners) listener();
    },
  };
}

describe('resuming cloud work after sleep and reconnection', () => {
  it('connects at once when the computer wakes up and resumes each new connection once', async () => {
    const link = connection();
    let wake: () => void = () => {};
    let finish: () => void = () => {};
    const resume = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    const stop = watchCloudTasks({ connection: link, onPowerResume: (listener) => { wake = listener; return () => {}; }, resume });
    expect(resume).not.toHaveBeenCalled();

    wake();
    expect(link.connect).toHaveBeenCalledTimes(1);
    link.set({ status: 'connected', revision: 1 });
    link.set({ status: 'connected', revision: 1 });
    expect(resume).toHaveBeenCalledTimes(1);

    // A new connection while the last resume still runs resumes again once it ends.
    link.set({ status: 'connected', revision: 2 });
    expect(resume).toHaveBeenCalledTimes(1);
    finish();
    await vi.waitFor(() => expect(resume).toHaveBeenCalledTimes(2));
    finish();

    stop();
    link.set({ status: 'connected', revision: 3 });
    expect(resume).toHaveBeenCalledTimes(2);
  });

  it('does not connect on waking when no server is paired', () => {
    const link = connection();
    link.set({ server: null });
    let wake: () => void = () => {};
    watchCloudTasks({ connection: link, onPowerResume: (listener) => { wake = listener; return () => {}; }, resume: vi.fn(async () => {}) });
    wake();
    expect(link.connect).not.toHaveBeenCalled();
  });
});

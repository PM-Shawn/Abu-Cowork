// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';

describe('run location of a new conversation', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.resetModules();
  });

  it('is 「这台电脑」 the first time', async () => {
    const { useRunLocationStore } = await import('./runLocationStore');
    expect(useRunLocationStore.getState().lastRunLocation).toBe('local');
  });

  it('remembers the last choice after the app starts again', async () => {
    const first = await import('./runLocationStore');
    first.useRunLocationStore.getState().setLastRunLocation('cloud');
    expect(JSON.parse(localStorage.getItem('abu-run-location')!)).toEqual({ state: { lastRunLocation: 'cloud' }, version: 1 });

    vi.resetModules();
    const second = await import('./runLocationStore');
    await second.useRunLocationStore.persist.rehydrate();
    expect(second.useRunLocationStore.getState().lastRunLocation).toBe('cloud');
  });
});

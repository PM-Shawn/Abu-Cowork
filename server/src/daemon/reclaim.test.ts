import { describe, expect, it } from 'vitest';
import { reclaimForStart, type PausedEnvironment } from './reclaim';

const GIB = 2 ** 30;

function paused(conversationId: string, pausedAt: number, bytes: number, reclaimed: string[]): PausedEnvironment {
  return {
    conversationId, pausedAt,
    memoryCurrent: async () => bytes,
    reclaim: async () => { reclaimed.push(conversationId); },
  };
}

describe('reclaimForStart', () => {
  it('defers a three GiB environment while a waiting browser occupies one GiB', async () => {
    expect(await reclaimForStart({ running: 0, totalMemoryBytes: 4 * GIB, residentBytes: GIB, paused: [] }))
      .toMatchObject({ fits: false });
  });
  it('counts live browser pages without reclaiming their environments', async () => {
    const reclaimed: string[] = [];
    const limits = { running: 0, totalMemoryBytes: 4 * GIB, residentBytes: 0.4 * GIB,
      paused: [paused('paused', 1, 0.3 * GIB, reclaimed)] };
    expect(await reclaimForStart(limits)).toEqual({ reclaimed: ['paused'], fits: true });
  });
  it('on 2 cores 4 GB stops the environment paused longest before the next run starts', async () => {
    const reclaimed: string[] = [];
    // (0 + 1) × 3 GiB + 0.4 + 0.3 GiB > 4 − 0.5 GiB: the older one goes, then it fits.
    const result = await reclaimForStart({
      running: 0, totalMemoryBytes: 4 * GIB,
      paused: [paused('newer', 200, 0.3 * GIB, reclaimed), paused('older', 100, 0.4 * GIB, reclaimed)],
    });
    expect(result).toEqual({ reclaimed: ['older'], fits: true });
    expect(reclaimed).toEqual(['older']);
  });

  it('stops nothing while the total fits', async () => {
    const reclaimed: string[] = [];
    const result = await reclaimForStart({ running: 0, totalMemoryBytes: 4 * GIB, paused: [paused('a', 1, 0.2 * GIB, reclaimed)] });
    expect(result).toEqual({ reclaimed: [], fits: true });
    expect(reclaimed).toEqual([]);
  });

  it('excludes a conversation deleted after its measurement while other measurements finish', async () => {
    const reclaimed: string[] = [];
    let deleted = false;
    const recent = { ...paused('recent', 200, GIB, reclaimed), isPaused: () => !deleted };
    const older = { ...paused('older', 100, 0, reclaimed), memoryCurrent: async () => {
      await Promise.resolve();
      deleted = true;
      return GIB / 4;
    } };
    const result = await reclaimForStart({ running: 0, totalMemoryBytes: 4 * GIB, paused: [older, recent] });
    expect(result).toEqual({ reclaimed: [], fits: true });
    expect(reclaimed).toEqual([]);
  });

  it('defers the run when reclaiming every paused environment is insufficient', async () => {
    const reclaimed: string[] = [];
    // A second running run on 4 GB: 2 × 3 GiB already exceeds 3.5 GiB, so no paused environment is stopped.
    const result = await reclaimForStart({
      running: 1, totalMemoryBytes: 4 * GIB,
      paused: [paused('a', 1, GIB, reclaimed), paused('b', 2, GIB, reclaimed)],
    });
    expect(result).toEqual({ reclaimed: [], fits: false });
    expect(reclaimed).toEqual([]);
  });

  it('keeps every paused environment while a waiting page leaves no room for the next run', async () => {
    const reclaimed: string[] = [];
    // A 1 GiB waiting page and a 3 GiB environment exceed 3.5 GiB with nothing paused.
    const result = await reclaimForStart({ running: 0, totalMemoryBytes: 4 * GIB, residentBytes: GIB,
      paused: [paused('report-with-background-command', 1, 0.2 * GIB, reclaimed), paused('another-conversation', 2, 0.1 * GIB, reclaimed)] });
    expect(result).toEqual({ reclaimed: [], fits: false });
    expect(reclaimed).toEqual([]);
  });

  it('counts running connector environments at 1 GiB each when reclaiming paused task environments', async () => {
    const reclaimed: string[] = [];
    // At 6 GiB the task, connector and waiting page fit, with no room for the paused task.
    const result = await reclaimForStart({
      running: 0, totalMemoryBytes: 6 * GIB, paused: [paused('a', 1, 0.2 * GIB, reclaimed)],
      connectors: 1, residentBytes: 0.5 * GIB,
    });
    expect(result).toEqual({ reclaimed: ['a'], fits: true });
    expect(reclaimed).toEqual(['a']);
  });

  it('accounts for a connector on a 4 GiB server and starts once nothing paused remains', async () => {
    const reclaimed: string[] = [];
    const result = await reclaimForStart({
      running: 0, totalMemoryBytes: 4 * GIB, paused: [paused('a', 1, 0.2 * GIB, reclaimed)], connectors: 1,
    });
    expect(result).toEqual({ reclaimed: ['a'], fits: true });
    expect(reclaimed).toEqual(['a']);
  });

  it('leaves paused tasks alone when a waiting page blocks admission even with a connector', async () => {
    const reclaimed: string[] = [];
    const result = await reclaimForStart({
      running: 0, totalMemoryBytes: 4 * GIB, paused: [paused('a', 1, 0.2 * GIB, reclaimed)],
      connectors: 1, residentBytes: GIB,
    });
    expect(result).toEqual({ reclaimed: [], fits: false });
    expect(reclaimed).toEqual([]);
  });
});

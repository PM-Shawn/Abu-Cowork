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
  it('counts live browser pages without reclaiming their environments', async () => {
    const reclaimed: string[] = [];
    const limits = { running: 0, totalMemoryBytes: 4 * GIB, residentBytes: 0.4 * GIB,
      paused: [paused('paused', 1, 0.3 * GIB, reclaimed)] };
    expect(await reclaimForStart(limits)).toEqual(['paused']);
  });
  it('on 2 cores 4 GB stops the environment paused longest before the next run starts', async () => {
    const reclaimed: string[] = [];
    // (0 + 1) × 3 GiB + 0.4 + 0.3 GiB > 4 − 0.5 GiB: the older one goes, then it fits.
    const result = await reclaimForStart({
      running: 0, totalMemoryBytes: 4 * GIB,
      paused: [paused('newer', 200, 0.3 * GIB, reclaimed), paused('older', 100, 0.4 * GIB, reclaimed)],
    });
    expect(result).toEqual(['older']);
    expect(reclaimed).toEqual(['older']);
  });

  it('stops nothing while the total fits', async () => {
    const reclaimed: string[] = [];
    const result = await reclaimForStart({ running: 0, totalMemoryBytes: 4 * GIB, paused: [paused('a', 1, 0.2 * GIB, reclaimed)] });
    expect(result).toEqual([]);
    expect(reclaimed).toEqual([]);
  });

  it('stops every paused environment and lets the run start when even that does not fit', async () => {
    const reclaimed: string[] = [];
    // A second running run on 4 GB: 2 × 3 GiB already exceeds 3.5 GiB.
    const result = await reclaimForStart({
      running: 1, totalMemoryBytes: 4 * GIB,
      paused: [paused('a', 1, GIB, reclaimed), paused('b', 2, GIB, reclaimed)],
    });
    expect(result).toEqual(['a', 'b']);
  });
});

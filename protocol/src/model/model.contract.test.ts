import { readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CASES } from './cases.ts';
import { runSequence } from './runner.ts';
import { cloudTaskRunning } from './scenarios.ts';
import { shardFiles } from './search/searches.ts';
import { emptyWorld, explore } from './world.ts';

const groups = [...new Set(CASES.map((c) => c.group))];

describe('the cloud conversation model, named cases', () => {
  for (const group of groups) {
    describe(group, () => {
      for (const named of CASES.filter((c) => c.group === group)) {
        it(named.name, () => {
          expect(runSequence(named).length).toBeGreaterThan(0);
        });
      }
    });
  }

  it('has a case for each of C1–C35, the sixteen findings, the counterexamples of the sixth and eighth reviews, the phase A search, both UX reviews, the second round of the eighth review, the freeze cases, the copy rule, the fifth review, the sixth review, the seventh review and running a conversation again', () => {
    const names = CASES.map((c) => c.name);
    const prefixes = [
      ...Array.from({ length: 35 }, (_, n) => `C${n + 1}:`),
      ...Array.from({ length: 16 }, (_, n) => `${n + 1}:`),
      ...[1, 2, 3, 4, 5, 6, 7, 8, 11, 12].map((n) => `R6-${n}:`),
      'PA-1:',
      'PA-2:',
      'UX-1:',
      'UX-2:',
      ...Array.from({ length: 16 }, (_, n) => `R8-${n + 1}:`),
      'R8M-1:',
      'R8M-2:',
      ...Array.from({ length: 4 }, (_, n) => `UX2-${n + 1}:`),
      ...Array.from({ length: 10 }, (_, n) => `R82-${n + 1}:`),
      ...Array.from({ length: 23 }, (_, n) => `FZ-${n + 1}:`),
      ...Array.from({ length: 12 }, (_, n) => `CP-${n + 1}:`),
      ...Array.from({ length: 7 }, (_, n) => `R5-${n + 1}:`),
      ...Array.from({ length: 5 }, (_, n) => `RV6-${n + 1}:`),
      ...Array.from({ length: 7 }, (_, n) => `RV7-${n + 1}:`),
      ...Array.from({ length: 8 }, (_, n) => `RR-${n + 1}:`),
    ];
    for (const prefix of prefixes) expect(names.some((name) => name.startsWith(prefix)), prefix).toBe(true);
  });

  it('keeps every sequence plain data that another runner can read', () => {
    expect(JSON.parse(JSON.stringify(CASES))).toEqual(CASES);
  });

  it('has a file in `npm run check:cloud-model` for every shard of every search', () => {
    const files = readdirSync(new URL('./search/', import.meta.url)).filter((f) => f.endsWith('.contract.test.ts'));
    expect(files.sort()).toEqual(shardFiles().sort());
  });

  // A synchronous search, all CPU time: the body took 3.4 s alone and 6.1 s under v8 coverage.
  it('covers the exact same set of reached states across shards as an unsharded search', { timeout: 60_000 }, () => {
    const starts = [emptyWorld(), cloudTaskRunning()];
    const base = { maxInFlight: 2, lines: true, settleDepth: 2, collectReached: true };
    const full = explore(starts, 3, base);
    expect(full.failures).toEqual([]);
    expect(full.reached!.size).toBeGreaterThan(100);
    for (const splitAt of [1, 2] as const) {
      const union = new Set<number>();
      const count = 3;
      for (let index = 0; index < count; index += 1) {
        const part = explore(starts, 3, { ...base, shard: { index, count, splitAt } });
        expect(part.failures).toEqual([]);
        for (const h of part.reached!) union.add(h);
      }
      expect(union).toEqual(full.reached);
    }
  });
});

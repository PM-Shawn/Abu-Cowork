import { readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CASES } from './cases.ts';
import { runSequence } from './runner.ts';
import { shardFiles } from './search/searches.ts';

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

  it('has a case for each of C1–C35, the sixteen findings, the counterexamples of the sixth and eighth reviews, the phase A search, both UX reviews and the second round of the eighth review', () => {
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
});

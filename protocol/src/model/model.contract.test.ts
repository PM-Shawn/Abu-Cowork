import { describe, expect, it } from 'vitest';
import { CASES, runCase } from './cases.ts';

const groups = [...new Set(CASES.map((c) => c.group))];

describe('the cloud conversation model, named cases', () => {
  for (const group of groups) {
    describe(group, () => {
      for (const named of CASES.filter((c) => c.group === group)) {
        it(named.name, () => {
          expect(runCase(named).length).toBeGreaterThan(0);
        });
      }
    });
  }

  it('has a case for each of C1–C35 and for each of the sixteen findings', () => {
    const names = CASES.map((c) => c.name);
    for (let n = 1; n <= 35; n += 1) expect(names.some((name) => name.startsWith(`C${n}:`))).toBe(true);
    for (let n = 1; n <= 16; n += 1) expect(names.some((name) => name.startsWith(`${n}:`))).toBe(true);
  });
});

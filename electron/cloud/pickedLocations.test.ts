import * as fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createPickedLocations } from './pickedLocations.cjs';

const scratch = path.join(process.cwd(), '.agent', 'picked-locations-tests');

describe('picked locations', () => {
  let dir: string;

  beforeEach(async () => {
    await fs.mkdir(scratch, { recursive: true });
    dir = await fs.mkdtemp(path.join(scratch, 'picks-'));
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('keeps what was picked for every holder of the folder, the latest pick last, each location once', () => {
    const picks = createPickedLocations(path.join(dir, 'cloud'));
    expect(picks.list()).toEqual([]);
    picks.remember(['/Users/Shared/a', '/Users/Shared/b/../c']);
    picks.remember(['/Users/Shared/a']);
    expect(createPickedLocations(path.join(dir, 'cloud')).list()).toEqual([path.resolve('/Users/Shared/c'), path.resolve('/Users/Shared/a')]);
  });

  it('keeps the latest 2000 picks', () => {
    const picks = createPickedLocations(dir);
    picks.remember(Array.from({ length: 2001 }, (_, index) => `/Volumes/Disk/${index}`));
    const kept = picks.list();
    expect(kept).toHaveLength(2000);
    expect(kept[0]).toBe(path.resolve('/Volumes/Disk/1'));
    expect(kept.at(-1)).toBe(path.resolve('/Volumes/Disk/2000'));
  });
});

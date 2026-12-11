import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { openStore, type Store } from '../store/store';

export interface ManualClock {
  (): number;
  advance(ms: number): void;
}

export const T0 = 1_796_860_800_000;

export function manualClock(start = T0): ManualClock {
  let current = start;
  const clock = (() => current) as ManualClock;
  clock.advance = (ms) => { current += ms; };
  return clock;
}

// Test data lives in the repository's ignored `.agent/` directory, kept short because
// Unix socket paths are limited to about 100 bytes.
const TEST_ROOT = resolve(import.meta.dirname, '../../../.agent/srv');

export interface TestDir {
  path: string;
  remove(): void;
}

export function testDir(): TestDir {
  mkdirSync(TEST_ROOT, { recursive: true });
  const path = mkdtempSync(join(TEST_ROOT, 't'));
  return { path, remove: () => rmSync(path, { recursive: true }) };
}

/**
 * True on Linux when this process runs as a user other than root and holds the capabilities
 * abu.service gives the daemon (CAP_DAC_OVERRIDE and CAP_DAC_READ_SEARCH, mask 0x6).
 */
export function hasServiceCapabilities(): boolean {
  if (process.platform !== 'linux' || process.getuid!() === 0) return false;
  const effective = /^CapEff:\s*([0-9a-f]+)$/mu.exec(readFileSync('/proc/self/status', 'utf8'))![1];
  return (BigInt('0x' + effective) & 6n) === 6n;
}

export function testStore(clock: ManualClock = manualClock()): { store: Store; dir: TestDir; clock: ManualClock; dispose(): void } {
  const dir = testDir();
  const store = openStore(join(dir.path, 'abu.db'), clock);
  return { store, dir, clock, dispose: () => { store.close(); dir.remove(); } };
}

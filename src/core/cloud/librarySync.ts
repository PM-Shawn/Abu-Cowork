import type { methods } from '@abu/protocol';
import type { z } from 'zod';
import { compareHlc, createHlc, type Hlc } from './hlc';

type Changes = z.output<typeof methods['library.push']['params']>['changes'];
type Change = Changes[number];
type PullResult = z.output<typeof methods['library.pull']['result']>;
type PushResult = z.output<typeof methods['library.push']['result']>;
export type LibraryFile = Pick<Extract<Change, { deleted: false }>, 'path' | 'sha256' | 'size'>;
type Pending = Omit<Extract<Change, { deleted: false }>, 'transferId'> | Extract<Change, { deleted: true }>;

interface LibraryState {
  files: LibraryFile[];
  pending: Pending[];
  cursor: Hlc | null;
  correction: number;
  clock?: Hlc;
  dataEpoch?: string;
  memoryIndexes?: string[];
}

interface LibraryPorts {
  snapshot(): Promise<LibraryFile[]>;
  apply(change: Change, transfer?: PullResult['transfers'][number], expectedSha256?: string | null): Promise<void | boolean>;
  rebuildMemoryIndex?(path: string): Promise<void>;
  upload(file: LibraryFile): Promise<string>;
  pull(since: Hlc | null): Promise<PullResult>;
  push(changes: Changes): Promise<PushResult>;
  save(state: LibraryState): void;
}

function memoryDirectory(path: string): string | undefined {
  const parts = path.split('/');
  if (parts[0] === 'memory') return parts[0];
  if (parts[0] === 'projects' && parts[2] === 'memory') return parts.slice(0, 3).join('/');
}

export function createLibrarySync(deviceId: string, now: () => number, ports: LibraryPorts, initial: LibraryState) {
  const files = new Map(initial.files.map(file => [file.path, file]));
  const pending = new Map(initial.pending.map(change => [change.path, change]));
  const clock = createHlc(deviceId, now, initial.clock, initial.correction);
  let cursor = initial.cursor;
  let correction = initial.correction;
  let dataEpoch = initial.dataEpoch;
  const rebuild = new Set(initial.memoryIndexes);

  const save = () => ports.save({
    files: [...files.values()], pending: [...pending.values()], cursor, correction,
    clock: clock.latest(), dataEpoch, memoryIndexes: [...rebuild],
  });

  async function capture() {
    const current = new Map((await ports.snapshot()).map(file => [file.path, file]));
    for (const file of current.values()) {
      if (file.sha256 !== files.get(file.path)?.sha256) {
        pending.set(file.path, { ...file, deleted: false, hlc: clock.tick() });
      }
    }
    for (const path of files.keys()) {
      if (!current.has(path)) pending.set(path, { path, deleted: true, hlc: clock.tick() });
    }
    files.clear();
    for (const file of current.values()) files.set(file.path, file);
    save();
  }

  async function synchronize(serverTime?: number, epoch?: string, pullRequested = true) {
    if (serverTime !== undefined) correction = clock.calibrate(serverTime);
    if (epoch !== undefined && epoch !== dataEpoch) {
      cursor = null;
      dataEpoch = epoch;
    }
    await capture();
    if (!pullRequested && pending.size === 0 && rebuild.size === 0) return;
    const { changes, cursor: nextCursor, transfers } = await ports.pull(cursor);
    for (const change of changes) {
      clock.observe(change.hlc);
      const localEdit = pending.get(change.path);
      if (localEdit && compareHlc(localEdit.hlc, change.hlc) > 0) continue;
      const transfer = change.deleted ? undefined : transfers.find(item => item.transferId === change.transferId);
      const current = files.get(change.path);
      if (change.deleted ? current !== undefined : current?.sha256 !== change.sha256) {
        const applied = await ports.apply(change, transfer, current?.sha256 ?? null);
        if (applied === false) return;
        const directory = memoryDirectory(change.path);
        if (directory) rebuild.add(directory);
      }
      if (change.deleted) files.delete(change.path);
      else files.set(change.path, { path: change.path, sha256: change.sha256, size: change.size });
      pending.delete(change.path);
      save();
    }
    for (const directory of rebuild) {
      await ports.rebuildMemoryIndex?.(directory);
      rebuild.delete(directory);
      save();
    }
    cursor = nextCursor;
    save();

    const outgoing = [...pending.values()].sort((a, b) => compareHlc(a.hlc, b.hlc));
    for (const change of outgoing) {
      const wire = change.deleted ? change : { ...change, transferId: await ports.upload(change) };
      const result = await ports.push([wire]);
      if (result.failed?.length) throw new Error(`Library update rejected: ${result.failed[0].reason}`);
      pending.delete(change.path);
      save();
    }
  }

  return { capture, synchronize };
}

export function newLibraryState(files: LibraryFile[]): LibraryState {
  return { files, pending: [], cursor: null, correction: 0 };
}

import type { methods } from '@abu/protocol';
import type { z } from 'zod';
import { compareHlc, createHlc, type Hlc } from './hlc';

type Changes = z.output<typeof methods['library.push']['params']>['changes'];
type Change = Changes[number];
type PullResult = z.output<typeof methods['library.pull']['result']>;
type PushResult = z.output<typeof methods['library.push']['result']>;
export type LibraryFile = Pick<Extract<Change, { deleted: false }>, 'path' | 'sha256' | 'size'>;
type Pending = (Omit<Extract<Change, { deleted: false }>, 'transferId'> | Extract<Change, { deleted: true }>) & {
  editedAt?: number;
  clockOffset?: number;
  observed?: Hlc;
};

interface LibraryState {
  files: LibraryFile[];
  pending: Pending[];
  cursor: Hlc | null;
  correction: number;
  clock?: Hlc;
  observed?: Hlc;
  dataEpoch?: string;
  memoryIndexes?: string[];
}

interface LibraryPorts {
  snapshot(): Promise<LibraryFile[]>;
  apply(change: Change, transfer?: PullResult['transfers'][number], expectedSha256?: string | null): Promise<void | boolean>;
  rebuildMemoryIndex?(path: string): Promise<void>;
  upload(file: LibraryFile): Promise<string>;
  finishUpload?(path: string): void;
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
  let clock = createHlc(deviceId, now, initial.clock, initial.correction);
  let observed = initial.observed;
  let cursor = initial.cursor;
  let correction = initial.correction;
  let dataEpoch = initial.dataEpoch;
  const rebuild = new Set(initial.memoryIndexes);

  const save = () => ports.save({
    files: [...files.values()], pending: [...pending.values()], cursor, correction,
    clock: clock.latest(), observed, dataEpoch, memoryIndexes: [...rebuild],
  });

  function stamp() {
    const editedAt = now();
    return { editedAt, clockOffset: -correction, observed, hlc: clock.tick(editedAt) };
  }

  async function capture() {
    const current = new Map((await ports.snapshot()).map(file => [file.path, file]));
    for (const file of current.values()) {
      if (file.sha256 !== files.get(file.path)?.sha256) {
        pending.set(file.path, { ...file, deleted: false, ...stamp() });
      }
    }
    for (const path of files.keys()) {
      if (!current.has(path)) pending.set(path, { path, deleted: true, ...stamp() });
    }
    files.clear();
    for (const file of current.values()) files.set(file.path, file);
    save();
  }

  async function synchronize(serverTime?: number, epoch?: string, pullRequested = true) {
    if (serverTime !== undefined) {
      const next = clock.calibrate(serverTime);
      if (next !== correction) {
        clock = createHlc(deviceId, now, undefined, next);
        for (const edit of [...pending.values()].sort((a, b) => compareHlc(a.hlc, b.hlc))) {
          if (edit.observed) clock.observe(edit.observed);
          if (edit.clockOffset !== -next) {
            edit.editedAt ??= edit.hlc.time + (edit.clockOffset ?? -correction);
            edit.hlc = clock.tick(edit.editedAt);
            edit.clockOffset = -next;
          }
          clock.observe(edit.hlc);
        }
        if (observed) clock.observe(observed);
        correction = next;
      }
    }
    const restored = epoch !== undefined && epoch !== dataEpoch;
    await capture();
    if (!restored && !pullRequested && pending.size === 0 && rebuild.size === 0) return;
    const { changes, cursor: nextCursor, transfers } = await ports.pull(restored ? null : cursor);
    if (restored && dataEpoch !== undefined) {
      const listed = new Set(changes.map(change => change.path));
      for (const { path } of files.values()) {
        if (!listed.has(path) && !pending.has(path)) {
          changes.push({ path, deleted: true, hlc: { time: 0, counter: 0, deviceId: 'server' } });
        }
      }
    }
    for (const change of changes) {
      clock.observe(change.hlc);
      if (!observed || compareHlc(change.hlc, observed) > 0) observed = change.hlc;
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
    if (epoch !== undefined) dataEpoch = epoch;
    save();

    const outgoing = [...pending.values()].sort((a, b) => compareHlc(a.hlc, b.hlc));
    for (const { editedAt: _editedAt, clockOffset: _clockOffset, observed: _observed, ...change } of outgoing) {
      const wire = change.deleted ? change : { ...change, transferId: await ports.upload(change) };
      const result = await ports.push([wire]);
      if (result.failed?.length) throw new Error(`Library update rejected: ${result.failed[0].reason}`);
      ports.finishUpload?.(change.path);
      if (!observed || compareHlc(change.hlc, observed) > 0) observed = change.hlc;
      pending.delete(change.path);
      save();
    }
  }

  return { capture, synchronize };
}

export function newLibraryState(files: LibraryFile[]): LibraryState {
  return { files, pending: [], cursor: null, correction: 0 };
}

import type { methods } from '@abu/protocol';
import type { z } from 'zod';
import { compareHlc, createHlc, type Hlc } from './hlc';
import { readMemoryEntry } from '@/core/memdir/memoryEntry';
import { isMemoryFilename } from '@/core/memdir/types';
import { memoryHash, privateContent, privateFilename, isPrivateFilename } from '@/core/memdir/privateMemory';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';

type Changes = z.output<typeof methods['library.push']['params']>['changes'];
type PullResult = z.output<typeof methods['library.pull']['result']>;
type Change = PullResult['changes'][number];
type PushResult = z.output<typeof methods['library.push']['result']>;
type Claims = NonNullable<PushResult['confirmed']>;
type Projects = NonNullable<PullResult['projects']>;
type Version = { sha256: string; hlc: Hlc; syncHash?: string };
type Retirement = { path: string; sha256: string; at: number; copy: string; origin: Claims[number]['origin'] };
export type LibraryFile = Pick<Extract<Change, { deleted: false }>, 'path' | 'sha256' | 'size' | 'origin'> & { syncHash?: string };
export type LibraryTransfer = { expected?: Version; observedSyncHash?: string } & (
  | (Omit<LibraryFile, 'size'> & { from: string; fromSha256?: string; rename: boolean; edit?: boolean; editedAt?: number; deleted?: false })
  | { path: string; deleted: true; at: number; sha256?: string }
);
type DetachedProject = { detached: true; key: string };
export interface LibrarySnapshot { files: LibraryFile[]; transfers: (LibraryTransfer | DetachedProject)[]; projects?: Projects }
type Pending = (Omit<Extract<Change, { deleted: false }>, 'transferId'> | Extract<Changes[number], { deleted: true }>) & {
  editedAt?: number;
  clockOffset?: number;
  observed?: Hlc;
  inherited?: boolean;
  syncHash?: string;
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
  transferred?: number;
  revisions?: [string, Hlc][];
  synced?: [string, Version][];
  origins?: Claims;
  retirements?: Retirement[];
  assignments?: Projects;
}

interface LibraryPorts {
  snapshot(offset: number): Promise<LibraryFile[] | LibrarySnapshot>;
  download?(change: Extract<Change, { deleted: false }>, transfer?: PullResult['transfers'][number]): Promise<Uint8Array>;
  apply(change: Change, transfer?: PullResult['transfers'][number], expectedSha256?: string | null, bytes?: Uint8Array): Promise<void | boolean>;
  rebuildMemoryIndex?(path: string): Promise<void>;
  upload(file: LibraryFile): Promise<string>;
  finishUpload?(path: string): void;
  pull(since: Hlc | null): Promise<PullResult>;
  push(changes: Changes): Promise<PushResult>;
  exchange?(projects: Projects, origins: Claims): Promise<{ projects: Projects; confirmed: Claims }>;
  assignments?(projects: Projects, folders: string[]): Promise<void>;
  remember?(versions: [string, Version][]): Promise<void>;
  save(state: LibraryState): void;
}

export function projectFilter(local: Projects, remote: Projects) {
  const saved = new Map(remote.map(item => [item.key, item]));
  const excluded = new Set<string>();
  for (const item of local) {
    const accepted = saved.get(item.key);
    if (!accepted || accepted.folder !== item.folder || accepted.owns !== item.owns) excluded.add(item.key);
  }
  return (path: string) => !path.startsWith('projects/') || !excluded.has(path.split('/')[1]);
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
  let transferred = initial.transferred ?? 0;
  const revisions = new Map(initial.revisions);
  const synced = new Map(initial.synced);
  const retirements = new Map(initial.retirements?.map(item => [item.path, item]));
  const claims = new Map(initial.origins?.map(item => [item.path, item.origin]));
  let projects: Projects = [];
  let assignments = initial.assignments ?? [];
  for (const [path, file] of files) {
    const hlc = revisions.get(path);
    if (!initial.synced && hlc && !pending.has(path)) synced.set(path, { sha256: file.sha256, hlc, syncHash: file.syncHash });
  }

  const save = () => ports.save({
    files: [...files.values()], pending: [...pending.values()], cursor, correction,
    clock: clock.latest(), observed, dataEpoch, memoryIndexes: [...rebuild],
    transferred, revisions: [...revisions], synced: [...synced], retirements: [...retirements.values()],
    origins: [...claims].map(([path, origin]) => ({ path, origin })), assignments,
  });

  function stamp(editedAt = now()) {
    return { editedAt, clockOffset: -correction, observed, hlc: clock.tick(editedAt) };
  }

  async function capture() {
    const snapshot = await ports.snapshot(transferred);
    projects = Array.isArray(snapshot) ? [] : snapshot.projects ?? [];
    const entries = Array.isArray(snapshot) ? snapshot : snapshot.files;
    const transfers = Array.isArray(snapshot) ? [] : snapshot.transfers;
    const current = new Map(entries.map(file => [file.path, file]));
    // Process renames before their copies. All descendants inherit the same edit.
    type Origin = Pick<Pending, 'hlc' | 'observed' | 'editedAt' | 'clockOffset' | 'inherited'>;
    const origins = new Map<string, Origin>();
    const copies = new Map<string, Pick<Retirement, 'copy' | 'origin' | 'sha256'>>();
    const detached = new Set<string>();
    function version(path: string, digest: string | undefined, transfer: LibraryTransfer) {
      const saved = synced.get(path);
      const file = files.get(path);
      if (!digest || !saved || !file) return;
      const receipt = transfer.expected;
      if (receipt && (receipt.sha256 !== saved.sha256 || compareHlc(receipt.hlc, saved.hlc) !== 0)) return;
      const verified = file.sha256 === digest ? file.syncHash : receipt && transfer.observedSyncHash;
      if (saved.sha256 !== digest && !(saved.syncHash && verified === saved.syncHash)) return;
      return { sha256: saved.sha256, hlc: saved.hlc };
    }
    function verifyOnPull(path: string, sha256: string | undefined, at: number) {
      const proof = copies.get(path);
      if (!proof || proof.sha256 !== sha256) return;
      retirements.set(path, { ...proof, path, at });
      cursor = null;
    }
    for (const transfer of transfers) {
      if ('detached' in transfer) {
        // Keep receipts until later user actions in this batch have been checked.
        detached.add(transfer.key);
        const prefix = 'projects/' + transfer.key + '/';
        for (const path of claims.keys()) if (path.startsWith(prefix)) claims.delete(path);
        for (const [path, proof] of retirements) if (proof.copy.startsWith(prefix)) retirements.delete(path);
        for (const [path, proof] of copies) if (proof.copy.startsWith(prefix)) copies.delete(path);
        for (const [path, file] of files) if (path.startsWith(prefix)) delete file.origin;
        for (const [path, item] of pending) {
          if (!path.startsWith(prefix)) continue;
          if (!current.has(path)) pending.delete(path);
          else if (!item.deleted) delete item.origin;
        }
        cursor = null;
        continue;
      }
      if (transfer.deleted) {
        const expected = version(transfer.path, transfer.sha256, transfer);
        if (!current.has(transfer.path) && expected) {
          pending.set(transfer.path, { path: transfer.path, expected, deleted: true, ...stamp(transfer.at) });
        } else if (!current.has(transfer.path) && !transfer.expected) {
          verifyOnPull(transfer.path, transfer.sha256, transfer.at);
        }
        claims.delete(transfer.path);
        continue;
      }
      const { path, from, sha256, rename } = transfer;
      const prior = pending.get(from);
      const original = current.get(from);
      const known = version(from, rename ? transfer.fromSha256 : sha256, transfer);
      const origin: Origin = transfer.edit ? stamp(transfer.editedAt) : origins.get(from) ??
        (prior && !prior.deleted && (rename || prior.sha256 === sha256) ? { hlc: prior.hlc, editedAt: prior.editedAt, clockOffset: prior.clockOffset,
          observed: prior.observed, inherited: prior.inherited } : {
          hlc: { time: known?.hlc.time ?? 0, counter: known?.hlc.counter ?? 0, deviceId }, inherited: true });
      origins.set(path, origin);
      const source = /^projects\/([A-Za-z0-9-]+)\/memory\/([^/]+)$/.exec(from);
      if (!rename && source && /^projects\/p2_[A-Za-z0-9-]{0,32}_[a-f0-9]{64}\/memory\/[^/]+$/.test(path)) {
        const proof = { copy: path, sha256, origin: { folder: source[1], filenameHash: memoryHash(source[2]), sha256 } };
        copies.set(path, proof);
        copies.set(from, proof);
      }
      const matches = (file?: LibraryFile) => !!file && (file.sha256 === sha256 ||
        (!!transfer.syncHash && transfer.syncHash === file.syncHash));
      if (!rename && original && matches(original) && !files.has(from) && !pending.has(from)) {
        pending.set(from, { ...original, ...origin, deleted: false });
        cursor = null;
      }
      const file = current.get(path);
      if (file && transfer.origin) {
        file.origin = transfer.origin;
        claims.set(path, transfer.origin);
      }
      if (file && matches(file) && !matches(files.get(path))) {
        pending.set(path, { ...file, ...origin, deleted: false });
        // The cursor may already be past a remote edit or tombstone for this copy.
        cursor = null;
      }
      if (rename && !current.has(from) && !known && !transfer.expected && transfer.edit) {
        verifyOnPull(from, transfer.fromSha256, transfer.editedAt ?? now());
      }
      if (rename && !current.has(from) && known) {
        const hlc = { ...origin.hlc, counter: origin.hlc.counter + 1 };
        const previous = pending.get(from);
        if (!previous?.deleted || compareHlc(previous.hlc, hlc) < 0) {
          pending.set(from, { path: from, deleted: true, ...origin, hlc, expected: known });
          clock.observe(hlc);
        }
      }
    }
    transferred += transfers.length;
    for (const file of current.values()) {
      const origin = files.get(file.path)?.origin;
      if (origin && !file.origin) file.origin = origin;
      const prior = files.get(file.path);
      if (file.syncHash && prior?.syncHash === file.syncHash) {
        const upload = pending.get(file.path);
        if (upload && !upload.deleted) Object.assign(upload, file);
        continue;
      }
      const queued = pending.get(file.path);
      if (file.sha256 !== files.get(file.path)?.sha256 && (queued?.deleted || queued?.sha256 !== file.sha256)) {
        pending.set(file.path, { ...file, deleted: false, ...stamp() });
      }
    }
    for (const path of files.keys()) {
      if (current.has(path) || pending.get(path)?.deleted) continue;
      // Eviction can remove a local memory without a user deletion.
      const expected = synced.get(path);
      const released = path.startsWith('projects/') && detached.has(path.split('/')[1]);
      if (memoryDirectory(path) || released || !expected) {
        pending.delete(path);
        synced.delete(path);
        if (released) revisions.delete(path);
      }
      else pending.set(path, { path, deleted: true, expected, ...stamp() });
    }
    files.clear();
    for (const file of current.values()) files.set(file.path, file);
    save();
  }

  async function applyAssignments(decisions: Projects, folders: string[]) {
    const accepted = projectFilter(projects, decisions);
    const changed = projects.some(item => !accepted('projects/' + item.key + '/'));
    await ports.assignments?.(decisions, folders);
    assignments = decisions;
    if (changed && ports.assignments) await capture();
    save();
  }

  async function synchronize(serverTime?: number, epoch?: string, pullRequested = true) {
    if (serverTime !== undefined) {
      const next = clock.calibrate(serverTime);
      if (next !== correction) {
        clock = createHlc(deviceId, now, undefined, next);
        const adjusted = new Map<string, Hlc>();
        for (const edit of [...pending.values()].sort((a, b) => compareHlc(a.hlc, b.hlc))) {
          if (edit.observed) clock.observe(edit.observed);
          if (!edit.inherited && edit.clockOffset !== -next) {
            edit.editedAt ??= edit.hlc.time + (edit.clockOffset ?? -correction);
            const key = JSON.stringify(edit.hlc);
            edit.hlc = adjusted.get(key) ?? clock.tick(edit.editedAt);
            adjusted.set(key, edit.hlc);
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
    const knownKeys = new Set(assignments.map(item => item.key));
    if (ports.exchange && projects.some(item => restored || !knownKeys.has(item.key))) {
      const accepted = await ports.exchange(projects, []);
      await applyAssignments(accepted.projects, []);
    }
    if (!restored && !pullRequested && !pending.size && !rebuild.size && !claims.size && !retirements.size) return;
    const { changes, cursor: nextCursor, transfers, projects: decisions } = await ports.pull(restored ? null : cursor);
    const folders = new Set<string>();
    for (const change of changes) {
      const folder = /^projects\/([a-zA-Z0-9-]+)\//.exec(change.path);
      if (folder && !change.deleted) folders.add(folder[1]);
    }
    if (decisions?.length || folders.size) await applyAssignments(decisions ?? assignments, [...folders]);
    const allowed = projectFilter(projects, assignments);
    if (restored && dataEpoch !== undefined) {
      revisions.clear();
      synced.clear();
      retirements.clear();
      const listed = new Set(changes.map(change => change.path));
      for (const { path } of files.values()) {
        if (!listed.has(path) && !pending.has(path)) {
          changes.push({ path, deleted: true, hlc: { time: 0, counter: 0, deviceId: 'server' } });
        }
      }
    }
    // Before first pairing, only an unchanged server migration with a verified source can be retired.
    for (const { path, copy, origin, sha256, at } of retirements.values()) {
      if (!allowed(copy)) continue;
      const target = changes.find(change => change.path === path);
      const proof = changes.find(change => change.path === copy);
      if (!target || target.deleted || target.sha256 !== sha256 || target.hlc.time || target.hlc.counter
        || !proof || proof.deleted || proof.origin?.folder !== origin.folder || proof.origin.filenameHash !== origin.filenameHash
        || proof.origin.sha256 !== origin.sha256 || files.has(path)) continue;
      pending.set(path, { path, deleted: true, expected: { sha256, hlc: target.hlc }, ...stamp(at) });
    }
    retirements.clear();
    // Apply canonical edits and tombstones before comparing incoming legacy names.
    const legacy = (change: Change) => {
      const directory = memoryDirectory(change.path);
      if (change.deleted || !directory) return false;
      const name = change.path.slice(directory.length + 1);
      return isMemoryFilename(name) && !isPrivateFilename(name);
    };
    for (const change of changes.sort((a, b) => Number(legacy(a)) - Number(legacy(b)))) {
      if (!allowed(change.path)) continue;
      clock.observe(change.hlc);
      if (!observed || compareHlc(change.hlc, observed) > 0) observed = change.hlc;
      const transferId = change.deleted ? undefined : change.transferId;
      const transfer = transfers.find(item => item.transferId === transferId);
      let bytes: Uint8Array | undefined;
      const localEdit = pending.get(change.path);
      if (localEdit?.deleted) {
        if (!change.deleted && localEdit.expected?.sha256 === change.sha256 &&
          compareHlc(localEdit.expected.hlc, change.hlc) === 0 && compareHlc(localEdit.hlc, change.hlc) > 0) continue;
      } else if (localEdit && compareHlc(localEdit.hlc, change.hlc) > 0) continue;
      const directory = memoryDirectory(change.path);
      if (!change.deleted && directory && ports.download) {
        const name = change.path.slice(directory.length + 1);
        if (isMemoryFilename(name) && !isPrivateFilename(name)) {
          bytes = await ports.download(change, transfer);
          if (bytes.length !== change.size || bytesToHex(sha256(bytes)) !== change.sha256) throw new Error('Library download digest mismatch');
          const entry = await readMemoryEntry(async () => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
          if (entry.status !== 'present') console.warn('[memory] Skipped private rename', entry.status);
          if (entry.status === 'present' && entry.isPrivate) {
            const path = directory + '/' + privateFilename(name, entry.fields.created);
            const existing = pending.get(path)?.hlc ?? revisions.get(path);
            if (!existing || compareHlc(existing, change.hlc) < 0) {
              const content = privateContent(entry);
              const data = new TextEncoder().encode(content);
              const file = { path, sha256: memoryHash(content), size: data.length };
              const current = files.get(path);
              if (current?.sha256 !== file.sha256 &&
                await ports.apply({ ...change, ...file }, transfer, current?.sha256 ?? null, data) === false) return;
              files.set(path, file);
              pending.set(path, { ...file, hlc: { ...change.hlc, deviceId }, deleted: false, inherited: true });
              rebuild.add(directory);
              save();
            }
            const retired = { path: change.path, deleted: true as const, expected: { sha256: change.sha256, hlc: change.hlc },
              hlc: { ...change.hlc, counter: change.hlc.counter + 1, deviceId } };
            const old = files.get(change.path);
            if (old && await ports.apply(retired, undefined, old.sha256) === false) return;
            files.delete(change.path);
            pending.set(change.path, { ...retired, inherited: true });
            clock.observe(retired.hlc);
            rebuild.add(directory);
            save();
            continue;
          }
        }
      }
      const current = files.get(change.path);
      if (change.deleted ? current !== undefined : current?.sha256 !== change.sha256) {
        const applied = await ports.apply(change, transfer, current?.sha256 ?? null, bytes);
        if (applied === false) return;
        if (directory) rebuild.add(directory);
      }
      if (change.deleted) {
        files.delete(change.path);
        synced.delete(change.path);
        claims.delete(change.path);
      } else {
        synced.set(change.path, { sha256: change.sha256, hlc: change.hlc, syncHash: change.syncHash });
        files.set(change.path, { path: change.path, sha256: change.sha256, size: change.size, origin: change.origin ?? current?.origin,
          syncHash: change.syncHash ?? (current?.sha256 === change.sha256 ? current.syncHash : undefined) });
      }
      pending.delete(change.path);
      if (directory) revisions.set(change.path, change.hlc);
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

    const outgoing = [...pending.values()].filter(item => allowed(item.path)).sort((a, b) => compareHlc(a.hlc, b.hlc));
    for (const { editedAt: _editedAt, clockOffset: _clockOffset, observed: _observed, inherited: _inherited,
      syncHash: _syncHash, ...change } of outgoing) {
      if (change.deleted && !change.expected) {
        pending.delete(change.path);
        save();
        continue;
      }
      const wire = change.deleted ? change : { ...change, transferId: await ports.upload(change) };
      const result = await ports.push([wire]);
      if (result.failed?.length) throw new Error(`Library update rejected: ${result.failed[0].reason}`);
      ports.finishUpload?.(change.path);
      if (!observed || compareHlc(change.hlc, observed) > 0) observed = change.hlc;
      pending.delete(change.path);
      if (change.deleted) synced.delete(change.path);
      else {
        const accepted = result.versions?.find(item => item.path === change.path && item.sha256 === change.sha256);
        if (accepted) synced.set(change.path, { sha256: accepted.sha256, hlc: accepted.hlc, syncHash: accepted.syncHash });
        else {
          synced.delete(change.path);
          cursor = null;
        }
      }
      if (memoryDirectory(change.path)) revisions.set(change.path, change.hlc);
      save();
    }
    if (claims.size && ports.exchange) {
      const result = await ports.exchange([], [...claims].filter(([path]) => allowed(path)).map(([path, origin]) => ({ path, origin })));
      for (const { path, origin } of result.confirmed) {
        const candidate = claims.get(path);
        if (candidate?.folder === origin.folder && candidate.filenameHash === origin.filenameHash) claims.delete(path);
      }
      save();
    }
    if (synced.size || initial.synced?.length) await ports.remember?.([...synced]);
  }

  return { capture, synchronize };
}

export function newLibraryState(files: LibraryFile[]): LibraryState {
  return { files, pending: [], cursor: null, correction: 0 };
}

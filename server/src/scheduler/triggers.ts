import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, realpathSync, watch, type BigIntStats, type FSWatcher } from 'node:fs';
import { join } from 'node:path';
import { RpcErrorCode } from '@abu/protocol';
import { matchGlob } from '@/core/trigger/eventFilter';
import type { FileSource, Trigger } from '@/types/trigger';
import { RpcFailure } from '../link/rpcFailure';
import { grantTaskFolder, hasTaskFolderGrant } from '../env/taskFolders';
import type { Store } from '../store/store';
import type { SqliteTriggers } from './stores';

type Dispatch = (id: string, data: unknown) => void;
/** Why a file trigger stopped watching; the desktop words each reason. */
export type SourceFailure = 'watchPermissionDenied' | 'watchLimitReached' | 'watchTooLarge';
type Fail = (id: string, reason: SourceFailure) => void;
type FileEvent = FileSource['events'][number];
type Inventory = Map<string, string>;

const MAX_TIMER_DELAY = 2_147_483_647;
const MIN_CRON_SECONDS = 10;
const folderIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9-]{0,127}$/u;
/**
 * Folders one file trigger watches. Each takes an operating-system watch, and Linux gives a
 * user 8192 inotify watches by default on older kernels, which every trigger shares.
 */
export const MAX_WATCHED_DIRECTORIES = 1_000;
/** Files and folders one file trigger compares; a scan reads the metadata of each, on every tick and change. */
export const MAX_WATCHED_ENTRIES = 10_000;

interface Reader {
  add(relative: string, metadata: string): void;
  watch(path: string, relative: string, stat: BigIntStats): void;
}

/** A watched path that holds more than a trigger may watch. */
class SourceTooLarge extends Error {}

/** envctl could not give the server access to the cloud folder. */
class AccessNotGranted extends Error {}

const permissionDenied = (error: unknown) => error instanceof Error && 'code' in error && (error.code === 'EACCES' || error.code === 'EPERM');

/**
 * The failures that stop one trigger's watching and leave the rest of the server running: the
 * server may not read the folder, or the system has no watch or descriptor left for it.
 */
function sourceFailure(error: unknown): SourceFailure | undefined {
  if (error instanceof SourceTooLarge) return 'watchTooLarge';
  if (error instanceof AccessNotGranted || permissionDenied(error)) return 'watchPermissionDenied';
  const code = error instanceof Error && 'code' in error ? error.code : undefined;
  if (code === 'ENOSPC' || code === 'EMFILE') return 'watchLimitReached';
  return undefined;
}

function countedReader(onWatch: Reader['watch'] = () => {}): { reader: Reader; entries: Inventory } {
  const entries: Inventory = new Map();
  let directories = 0;
  return {
    entries,
    reader: {
      add(relative, metadata) {
        if (entries.size >= MAX_WATCHED_ENTRIES) {
          throw new SourceTooLarge(`The watched path holds more than ${MAX_WATCHED_ENTRIES} files and folders`);
        }
        entries.set(relative, metadata);
      },
      watch(path, relative, stat) {
        if (++directories > MAX_WATCHED_DIRECTORIES) throw new SourceTooLarge(`The watched path holds more than ${MAX_WATCHED_DIRECTORIES} folders`);
        onWatch(path, relative, stat);
      },
    },
  };
}

interface SourceWatcher {
  stop(): void;
  scan?(): void;
}

function pathComponents(path: string): string[] | undefined {
  if (path === '.') return [];
  if (/^[a-z]:|[\\\0]/iu.test(path)) return undefined;
  const components = path.split('/');
  return components.every(part => part && part !== '.' && part !== '..') ? components : undefined;
}

function replacedPath(error: unknown): boolean {
  return error instanceof Error && 'code' in error &&
    (error.code === 'ENOENT' || error.code === 'ELOOP' || error.code === 'ENOTDIR');
}

function withDirectory(path: string, stat: BigIntStats, visit: (stablePath: string, stat: BigIntStats) => void): void {
  if (process.platform !== 'linux') {
    if (realpathSync.native(path) === path) visit(path, stat);
    return;
  }

  // Each Linux path component is opened from its parent's descriptor without following links.
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    visit(`/proc/self/fd/${fd}`, fstatSync(fd, { bigint: true }));
  } finally {
    closeSync(fd);
  }
}

function identity(stat: BigIntStats): string {
  return `${stat.dev}:${stat.ino}`;
}

function inspect(path: string, relative: string, remaining: readonly string[], reader: Reader, explicit = true): void {
  try {
    const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (!stat) return;
    if (stat.isDirectory()) {
      withDirectory(path, stat, (stablePath, opened) => {
        if (remaining.length === 0 || (process.platform === 'linux' && remaining.length === 1)) {
          reader.watch(stablePath, relative, opened);
        }
        if (remaining.length > 0) {
          const [child, ...rest] = remaining;
          inspect(join(stablePath, child), relative ? `${relative}/${child}` : child, rest, reader);
          return;
        }
        if (relative) reader.add(relative, `dir:${identity(opened)}`);
        for (const name of readdirSync(stablePath).sort()) {
          inspect(join(stablePath, name), relative ? `${relative}/${name}` : name, [], reader, false);
        }
      });
    } else if (remaining.length === 0 && stat.isFile() && relative !== '') {
      // A file is modified when its content may have changed: its size, modification time or inode.
      // Owner, group and mode changes, which a grant makes, are no change to the file.
      reader.add(relative, `file:${identity(stat)}:${stat.size}:${stat.mtimeNs}`);
      if (explicit && process.platform !== 'linux' && realpathSync.native(path) === path) reader.watch(path, relative, stat);
    }
  } catch (error) {
    // A directory may be removed or replaced between enumeration and opening it.
    if (!replacedPath(error)) throw error;
  }
}

function changedPaths(previous: Inventory, next: Inventory): Record<FileEvent, string[]> {
  const result: Record<FileEvent, string[]> = { create: [], modify: [], delete: [] };
  for (const [path, metadata] of next) {
    const prior = previous.get(path);
    if (prior === undefined) result.create.push(path);
    else if (prior !== metadata) result.modify.push(path);
  }
  for (const path of previous.keys()) if (!next.has(path)) result.delete.push(path);
  return result;
}

class FileWatcher implements SourceWatcher {
  private inventory?: Inventory;
  private readonly watchers = new Map<string, { inode: string; handle: FSWatcher }>();
  private queued?: NodeJS.Immediate;
  private readonly base: string;
  private readonly components: readonly string[];
  private readonly available: () => boolean;
  private readonly source: FileSource;
  private readonly dispatch: (data: unknown) => void;
  private readonly fail: (error: unknown) => void;
  /** With runsc, envctl gives the server what tasks have in the folder before it is read. */
  private readonly grant?: () => Promise<void>;
  private granted: boolean;
  private granting = false;
  /** The last access envctl gave has not been followed by a read that succeeded yet. */
  private regranted = false;
  private ended = false;

  constructor(base: string, components: readonly string[], available: () => boolean, source: FileSource,
    dispatch: (data: unknown) => void, fail: (error: unknown) => void, grant?: () => Promise<void>) {
    this.base = base;
    this.components = components;
    this.available = available;
    this.source = source;
    this.dispatch = dispatch;
    this.fail = fail;
    this.grant = grant;
    this.granted = !grant;
  }

  scan(): void {
    clearImmediate(this.queued);
    this.queued = undefined;
    if (this.ended || this.granting) return;
    if (!this.available()) return this.release();
    // Watching starts once envctl opened the folder; a task may close a folder in it later, and
    // gets it opened once more before the trigger stops.
    if (!this.granted) return this.requestAccess();
    try {
      this.read();
      this.regranted = false;
    } catch (error) {
      if (this.grant && !this.regranted && permissionDenied(error)) return this.requestAccess();
      this.fail(error);
    }
  }

  private requestAccess(): void {
    this.granting = true;
    this.grant!().then(() => {
      this.granting = false;
      this.granted = true;
      this.regranted = true;
      this.scan();
    }, (error: unknown) => {
      this.granting = false;
      if (!this.ended) this.fail(new AccessNotGranted('Access to the watched folder was not granted', { cause: error }));
    });
  }

  private read(): void {
    const seen = new Set<string>();
    const folderName = this.components[0];
    const { reader, entries } = countedReader((path, relative, stat) => {
      seen.add(relative);
      this.watch(path, relative, stat);
    });
    inspect(this.base, '', this.components, reader);
    for (const [path, watcher] of this.watchers) {
      if (!seen.has(path)) {
        watcher.handle.close();
        this.watchers.delete(path);
      }
    }

    const previous = this.inventory;
    this.inventory = entries;
    if (!previous) return;
    const changes = changedPaths(previous, entries);
    const { events, pattern, path: watchPath } = this.source;
    for (const event of new Set(events)) {
      const paths = changes[event]
        .filter(path => path !== folderName && (!pattern || matchGlob(path.split('/').at(-1)!, pattern)))
        .map(path => path.slice(folderName.length + 1));
      if (paths.length > 0) this.dispatch({ event, paths, watchPath });
    }
  }

  /** The trigger no longer watches; an access request still under way ends with nothing. */
  stop(): void {
    this.ended = true;
    this.release();
  }

  /** Lets go of the folder while it is not registered; a later scan watches it again. */
  private release(): void {
    clearImmediate(this.queued);
    this.queued = undefined;
    for (const { handle } of this.watchers.values()) handle.close();
    this.watchers.clear();
    this.inventory = undefined;
    this.granted = !this.grant;
  }

  private watch(path: string, relative: string, stat: BigIntStats): void {
    const inode = identity(stat);
    const existing = this.watchers.get(relative);
    if (existing?.inode === inode) return;
    if (existing) {
      existing.handle.close();
      this.watchers.delete(relative);
    }
    const handle = watch(path, () => {
      if (this.watchers.get(relative)?.handle !== handle) return;
      this.queued ??= setImmediate(() => this.scan());
    });
    this.watchers.set(relative, { inode, handle });
    handle.on('error', error => {
      if (!replacedPath(error)) return this.fail(error);
      if (this.watchers.get(relative)?.handle !== handle) return;
      this.watchers.delete(relative);
      handle.close();
      this.queued ??= setImmediate(() => this.scan());
    });
  }
}

export class TriggerSources {
  private readonly active = new Map<string, { key: string; watcher: SourceWatcher }>();
  private readonly store: Store;
  private readonly triggers: SqliteTriggers;
  private readonly dispatch: Dispatch;
  private readonly fail: Fail;
  private readonly folderRoot: string;
  /** The source of each trigger whose watching failed; it is tried again once it changes or the trigger is paused. */
  private readonly failures = new Map<string, string>();

  constructor(store: Store, triggers: SqliteTriggers, dispatch: Dispatch, fail: Fail) {
    this.store = store;
    this.triggers = triggers;
    this.dispatch = dispatch;
    this.fail = fail;
    this.folderRoot = join(realpathSync.native(store.dataDir), 'cloud-folders');
  }

  refresh(): void {
    const retain = new Set<string>();
    for (const trigger of this.triggers.list()) {
      const { id, location, status, source } = trigger;
      if (location !== 'cloud' || status !== 'active' || (source.type !== 'file' && source.type !== 'cron')) continue;
      retain.add(id);
      const key = JSON.stringify(source);
      if (this.failures.get(id) === key) continue;
      this.failures.delete(id);
      let active = this.active.get(id);
      if (active?.key !== key) {
        this.remove(id);
        const watcher = this.start(id, key, source);
        if (!watcher) continue;
        active = { key, watcher };
        this.active.set(id, active);
      }
      active.watcher.scan?.();
    }
    for (const id of this.active.keys()) if (!retain.has(id)) this.remove(id);
    for (const id of this.failures.keys()) if (!retain.has(id)) this.failures.delete(id);
  }

  /**
   * Reads a file source once as its watcher would, after the same grant; one the server could not
   * watch is refused, and a grant that fails refuses the save with its own error.
   */
  async check(source: FileSource): Promise<void> {
    const components = pathComponents(source.path);
    if (!source.cloudFolderId || !components) return;
    if (hasTaskFolderGrant() && folderIdPattern.test(source.cloudFolderId)) {
      await grantTaskFolder(this.store.dataDir, 'cloud-folders', source.cloudFolderId);
    }
    try {
      inspect(this.folderRoot, '', [source.cloudFolderId, ...components], countedReader().reader);
    } catch (error) {
      if (!sourceFailure(error)) throw error;
      throw new RpcFailure(RpcErrorCode.invalidParams, (error as Error).message);
    }
  }

  /** One trigger stops watching and is reported; the server and the other triggers go on. */
  private failed(id: string, key: string, watcher: SourceWatcher, error: unknown): void {
    const reason = sourceFailure(error);
    if (!reason) throw error;
    if (this.active.get(id)?.watcher !== watcher) return;
    this.remove(id);
    this.failures.set(id, key);
    this.fail(id, reason);
  }

  stop(): void {
    for (const id of this.active.keys()) this.remove(id);
  }

  private remove(id: string): void {
    this.active.get(id)?.watcher.stop();
    this.active.delete(id);
  }

  private start(id: string, key: string, source: Extract<Trigger['source'], { type: 'cron' | 'file' }>): SourceWatcher | undefined {
    if (source.type === 'cron') {
      if (source.intervalSeconds < MIN_CRON_SECONDS) return undefined;
      const interval = source.intervalSeconds * 1000;
      let count = 0;
      let timer: NodeJS.Timeout;
      const arm = (remaining: number): void => {
        const wait = Math.min(remaining, MAX_TIMER_DELAY);
        timer = setTimeout(() => {
          if (remaining > wait) return arm(remaining - wait);
          arm(interval);
          this.dispatch(id, { event: 'cron', run: ++count, timestamp: this.store.now() });
        }, wait).unref();
      };
      arm(interval);
      return { stop: () => clearTimeout(timer) };
    }

    const folderId = source.cloudFolderId;
    const components = pathComponents(source.path);
    if (!folderId || !folderIdPattern.test(folderId) || !components) return undefined;
    const registered = this.store.db.prepare('SELECT 1 FROM cloud_folders WHERE id=? AND deleted_at IS NULL');
    const grant = hasTaskFolderGrant() ? () => grantTaskFolder(this.store.dataDir, 'cloud-folders', folderId) : undefined;
    const watcher: FileWatcher = new FileWatcher(this.folderRoot, [folderId, ...components], () => registered.get(folderId) !== undefined,
      source, data => this.dispatch(id, data), error => this.failed(id, key, watcher, error), grant);
    return watcher;
  }
}

import type { Duplex, Readable, Writable } from 'node:stream';
import { chmod, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';

export interface Workspace { kind: 'upload' | 'cloudFolder' | 'empty'; id: string }
/** Tasks run in the task image, connector probes in the connector image of the same version. */
export type ImageKind = 'task' | 'connector';
export interface Limits { cpus: 2; memoryBytes: number; pids: 1024; upperBytes: number }
export interface ExecSession {
  stdin?: Writable;
  stdout: Readable;
  stderr: Readable;
  exit: Promise<number>;
  terminate(): Promise<void>;
}
export interface EnvPath { root: 'workspace' | 'home' | 'skills'; path: string }
export interface DirEntry { name: string; kind: 'file' | 'directory' | 'symlink' | 'other' }
export interface EnvHandle {
  exec(cmd: string[], opts: { cwd: string; env: Record<string, string>; stdin?: boolean }): ExecSession;
  file: {
    read(path: EnvPath): Promise<Uint8Array>;
    write(path: EnvPath, bytes: Uint8Array): Promise<void>;
    list(path: EnvPath): Promise<DirEntry[]>;
    mkdir(path: EnvPath): Promise<void>;
    /** Moves a file within its own root: `to` is a path in `from.root`. */
    rename(from: EnvPath, to: string): Promise<void>;
    remove(path: EnvPath): Promise<void>;
    digest(path: EnvPath): Promise<string>;
  };
  cdp(): Duplex;
  pause(): Promise<void>;
  resume(): Promise<void>;
  reclaim(): Promise<void>;
  memoryCurrent(): Promise<number>;
  destroy(): Promise<void>;
}
export interface EnvironmentOptions { workspace: Workspace; imageVersion: string; imageKind: ImageKind; limits: Limits }
export type EnvironmentStatus = 'running' | 'paused' | 'reclaimed' | 'missing' | 'foreign';
export interface EnvironmentDirectory {
  id: string;
  usesLegacyName(id: string): boolean;
  releaseLegacyName(id: string): void;
}
export const occupiedContainerName = 'Docker container name is in use by another environment';
export interface EnvDriver {
  bindDataDirectory?(directory: EnvironmentDirectory): void;
  create(envId: string, opts: EnvironmentOptions): Promise<EnvHandle>;
  open(envId: string): Promise<EnvHandle>;
  /** Inspect an externally managed environment without opening its agent connection. */
  status?(envId: string, expected?: EnvironmentOptions): Promise<EnvironmentStatus>;
  /** Remove the writable layer even when there is no running agent. */
  remove?(envId: string, expected?: EnvironmentOptions): Promise<void>;
}

export async function withProbeDirectory<T>(base: string, id: string, run: (path: string) => Promise<T>) {
  const path = join(base, environmentId(id));
  await mkdir(base, { recursive: true, mode: 0o770 });
  await mkdir(path, { mode: 0o770 });
  try {
    await chmod(path, 0o770);
    return await run(path);
  } finally {
    await rm(path, { recursive: true });
  }
}

const lifecycleQueue = new Map<string, Promise<void>>();
const currentOwner = new Map<string, symbol>();

async function serialize<T>(key: string, action: () => Promise<T>): Promise<T> {
  const previous = lifecycleQueue.get(key);
  const { promise, resolve } = Promise.withResolvers<void>();
  lifecycleQueue.set(key, promise);
  try {
    await previous;
    return await action();
  } finally {
    if (lifecycleQueue.get(key) === promise) lifecycleQueue.delete(key);
    resolve();
  }
}

/** An external stop or removal invalidates the old handle under the same lock as its operations. */
export function inspectEnvironment<T>(key: string, inspect: (expire: () => void) => Promise<T>): Promise<T> {
  return serialize(key, () => inspect(() => { currentOwner.delete(key); }));
}

// Recreating a reclaimed environment can reuse its runtime identifier.
// A lifecycle operation belongs to the handle that acquired that instance.
export function acquireEnvironment(key: string, acquire: () => Promise<EnvHandle>): Promise<EnvHandle> {
  return serialize(key, async () => {
    const handle = await acquire();
    const owner = Symbol(key);
    currentOwner.set(key, owner);
    let reclaimed = false;
    const runOwned = <T>(action: () => Promise<T>, allowReclaimed = false) => serialize(key, async () => {
      if (currentOwner.get(key) !== owner || (reclaimed && !allowReclaimed)) throw new Error('Environment handle expired');
      return await action();
    });
    return {
      exec: handle.exec,
      file: handle.file,
      cdp: handle.cdp,
      pause: () => runOwned(handle.pause),
      resume: () => runOwned(handle.resume),
      memoryCurrent: () => runOwned(handle.memoryCurrent),
      reclaim: () => runOwned(async () => { await handle.reclaim(); reclaimed = true; }),
      destroy: () => runOwned(async () => { await handle.destroy(); currentOwner.delete(key); }, true),
    };
  });
}

const gib = 2 ** 30;
export function environmentLimits(totalBytes: number): Limits {
  if (!Number.isSafeInteger(totalBytes) || totalBytes <= gib) throw new RangeError('Insufficient host memory');
  return { cpus: 2, pids: 1024, memoryBytes: Math.min(4 * gib, totalBytes - gib), upperBytes: 20 * gib };
}

export function environmentId(value: string): string {
  if (!value.length || value.length > 128 || value.startsWith('-') || /[^a-zA-Z0-9-]/u.test(value)) throw new Error('Invalid environment identifier');
  return value;
}

export function validateLimits(limits: Limits, totalBytes: number) {
  const expected = environmentLimits(totalBytes);
  if (limits.cpus !== expected.cpus || limits.pids !== expected.pids || limits.memoryBytes !== expected.memoryBytes ||
      !Number.isSafeInteger(limits.upperBytes) || limits.upperBytes < 64 * 2 ** 20 || limits.upperBytes > expected.upperBytes) {
    throw new RangeError('Invalid environment limits');
  }
}

const proxy = 'http://127.0.0.1:3128';
const local = 'localhost,127.0.0.1,::1';
export const proxyEnvironment = Object.freeze({
  HTTP_PROXY: proxy, HTTPS_PROXY: proxy, ALL_PROXY: proxy, NO_PROXY: local,
  http_proxy: proxy, https_proxy: proxy, all_proxy: proxy, no_proxy: local, NODE_USE_ENV_PROXY: '1',
});

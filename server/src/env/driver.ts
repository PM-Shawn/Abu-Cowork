import type { Duplex, Readable, Writable } from 'node:stream';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import type { SkillSources } from './skills';
import { shareEntry } from './taskAccess';

export interface Workspace { kind: 'upload' | 'cloudFolder' | 'empty'; id: string }
/** Tasks run in the task image, connector probes in the connector image of the same version. */
export type ImageKind = 'task' | 'connector';
export interface Limits { cpus: 1 | 2; memoryBytes: number; pids: 1024; upperBytes: number }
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
  refreshSkills(sources: SkillSources): Promise<void>;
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
export const environmentBindingSchema = z.strictObject({
  workspace: z.strictObject({ kind: z.enum(['empty', 'upload', 'cloudFolder']), id: z.string().min(1) }),
  imageKind: z.enum(['task', 'connector']),
  imageVersion: z.string().min(1),
});
export type EnvironmentBinding = z.output<typeof environmentBindingSchema>;
export function environmentParameters({ workspace, imageKind, imageVersion }: EnvironmentBinding): EnvironmentBinding {
  return { workspace, imageKind, imageVersion };
}
export interface EnvironmentOptions extends EnvironmentBinding { limits: Limits }
export type CreateOptions = EnvironmentOptions & { layer?: 'existing' };
export class MissingEnvironmentLayer extends Error {
  override readonly name = 'MissingEnvironmentLayer';
  constructor() { super('Environment is missing'); }
}
export type EnvironmentStatus = 'running' | 'paused' | 'reclaimed' | 'missing' | 'foreign'
  | { status: 'changed'; recorded: EnvironmentBinding };
export interface EnvironmentDirectory {
  id: string;
  usesLegacyName(id: string): boolean;
  releaseLegacyName(id: string): void;
}
export const occupiedContainerName = 'Docker container name is in use by another environment';
export interface EnvDriver {
  bindDataDirectory?(directory: EnvironmentDirectory): void;
  create(envId: string, opts: CreateOptions): Promise<EnvHandle>;
  open(envId: string): Promise<EnvHandle>;
  /** Removes a running or reclaimed environment. A repeated deletion succeeds. */
  destroy(envId: string, expected?: EnvironmentBinding): Promise<void>;
  /** Release a directory retained between runs once the conversation is deleted. */
  removeConversationDirectory?(envId: string): void;
  /** Inspect an externally managed environment without opening its agent connection. */
  status(envId: string, expected: EnvironmentBinding): Promise<EnvironmentStatus>;
  /** Check the saved mount before opening, resuming or recreating a task environment. */
  verifySkills(envId: string, runId: string): void;
  remove?(envId: string, expected?: EnvironmentBinding): Promise<void>;
}
/**
 * The driver of a runtime. Its environments are sized against `totalMemoryBytes`, the memory
 * that runtime has: Docker's `MemTotal`, which is a virtual machine's under Docker Desktop, or
 * the host's for envctl.
 */
export interface RuntimeEnvDriver extends EnvDriver {
  readonly totalMemoryBytes: number;
}

export async function removeProbeDirectory(base: string, id: string, beforeRemove?: () => Promise<void>): Promise<void> {
  const path = join(base, environmentId(id));
  await beforeRemove?.();
  await rm(path, { recursive: true });
}

export function cancelledBy(signal: AbortSignal, error: unknown): boolean {
  return signal.aborted && (error === signal.reason || (error instanceof Error && error.cause === signal.reason));
}

/** Keep failures from nested directories and independently owned environments. */
export function throwFailures(results: readonly PromiseSettledResult<unknown>[]): void {
  const errors = results.flatMap(result => result.status === 'fulfilled' ? []
    : result.reason instanceof AggregateError ? result.reason.errors : [result.reason]);
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, 'Multiple connector operations failed');
}

export async function withCleanup<T>(run: () => Promise<T>, cleanup: () => Promise<void>): Promise<T> {
  const [work] = await Promise.allSettled([Promise.resolve().then(run)]);
  const [removed] = await Promise.allSettled([Promise.resolve().then(cleanup)]);
  if (work.status === 'rejected') {
    if (removed.status === 'rejected') throwFailures([work, removed]);
    throw work.reason;
  }
  if (removed.status === 'rejected') throw removed.reason;
  return work.value;
}

/**
 * A folder that lives as long as `run`. Like every task folder the daemon makes, it is setgid so
 * entries created inside keep the daemon's group. `beforeRemove` runs before removal whether `run`
 * succeeded or threw.
 */
export async function withProbeDirectory<T>(base: string, id: string, run: (path: string) => Promise<T>, beforeRemove?: () => Promise<void>) {
  const path = join(base, environmentId(id));
  await mkdir(base, { recursive: true, mode: 0o770 });
  await mkdir(path, { mode: 0o770 });
  return withCleanup(async () => {
    shareEntry(path);
    return await run(path);
  }, () => removeProbeDirectory(base, id, beforeRemove));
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

export function destroyEnvironment(key: string, remove: () => Promise<void>): Promise<void> {
  return serialize(key, async () => {
    await remove();
    currentOwner.delete(key);
  });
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
      refreshSkills: sources => runOwned(() => handle.refreshSkills(sources)),
      pause: () => runOwned(handle.pause),
      resume: () => runOwned(handle.resume),
      memoryCurrent: () => runOwned(handle.memoryCurrent),
      reclaim: () => runOwned(async () => { await handle.reclaim(); reclaimed = true; }),
      destroy: () => runOwned(async () => { await handle.destroy(); currentOwner.delete(key); }, true),
    };
  });
}

const gib = 2 ** 30;
export const CONNECTOR_MEMORY_BYTES = gib;
export const CONNECTOR_CPUS = 1 as const;

export function environmentLimits(totalBytes: number): Limits {
  if (!Number.isSafeInteger(totalBytes) || totalBytes <= gib) throw new RangeError('Insufficient host memory');
  return { cpus: 2, pids: 1024, memoryBytes: Math.min(4 * gib, totalBytes - gib), upperBytes: 20 * gib };
}

/** Fixed resource cap for a connector environment: 1 CPU and 1 GiB memory. */
export function connectorEnvironmentLimits(): Limits {
  return { cpus: CONNECTOR_CPUS, pids: 1024, memoryBytes: CONNECTOR_MEMORY_BYTES, upperBytes: 20 * gib };
}

/** Every connector environment's id starts with it, in a probe and in a run. */
export const CONNECTOR_ENVIRONMENT_PREFIX = 'connector-';

/** True when an id collides with the connector environment namespace. */
export function isConnectorEnvironmentId(id: string): boolean {
  return id.toLowerCase().startsWith(CONNECTOR_ENVIRONMENT_PREFIX);
}

/** The id of the environment of a sign-in browser that belongs to no task starts with it. */
export const BROWSER_LOGIN_ENVIRONMENT_PREFIX = 'browser-login-';

/** True when an id is in a namespace of environments that belong to no conversation. */
export function isReservedEnvironmentId(id: string): boolean {
  return isConnectorEnvironmentId(id) || id.toLowerCase().startsWith(BROWSER_LOGIN_ENVIRONMENT_PREFIX);
}

export function environmentId(value: string): string {
  if (!value.length || value.length > 128 || value.startsWith('-') || /[^a-zA-Z0-9-]/u.test(value)) throw new Error('Invalid environment identifier');
  return value;
}

export function validateLimits(limits: Limits, totalBytes: number, imageKind: ImageKind = 'task') {
  const host = environmentLimits(totalBytes);
  const expected = imageKind === 'connector' ? connectorEnvironmentLimits() : host;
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

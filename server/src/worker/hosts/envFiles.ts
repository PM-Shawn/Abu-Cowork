import path from 'node:path';
import type { RuntimeHost } from '@/core/agent/runtimeHost';
import { FileOperationDenied } from '@/core/tools/fileOperation';
import { WORKER_ERROR_CODES } from '@abu/protocol/worker';
import { isDaemonError, type DaemonChannel, type DaemonParams, type DaemonResult } from '../daemonChannel';
import { decodeSkillFile } from '../skillMount';

/** Paths inside the task environment, as the model and the commands see them. */
export const ENV_WORKSPACE = '/workspace';
export const ENV_HOME = '/home/abu';
export const ENV_SKILLS_DIR = '/opt/abu-skills';
const roots = [[ENV_WORKSPACE, 'workspace'], [ENV_HOME, 'home'], [ENV_SKILLS_DIR, 'skills']] as const;

type EnvPath = DaemonParams<'env.file'>['path'];
export type EnvEntryKind = 'file' | 'directory' | 'symlink' | 'other';

/** A path the environment does not hold. */
export class EnvPathNotFound extends Error {
  readonly code = 'ENOENT';
  constructor(target: string, options?: ErrorOptions) {
    super(`No such file or directory: ${target}`, options);
    this.name = 'EnvPathNotFound';
  }
}

export function toEnvPath(target: string): EnvPath {
  if (typeof target !== 'string' || !path.posix.isAbsolute(target) || target.includes('\0')) {
    throw new FileOperationDenied(`Error: a path in the task environment must be absolute: ${String(target)}`);
  }
  const normalized = path.posix.normalize(target).replace(/\/+$/, '') || '/';
  for (const [prefix, root] of roots) {
    if (normalized === prefix) return { root, path: '' };
    if (normalized.startsWith(prefix + '/')) return { root, path: normalized.slice(prefix.length + 1) };
  }
  throw new FileOperationDenied(`Error: ${target} is outside the task environment`);
}

/** The environment's own form of a path a tool may write. */
export function writablePath(target: string): EnvPath {
  const resolved = toEnvPath(target);
  if (resolved.root === 'skills') throw new FileOperationDenied('Skills are read-only');
  return resolved;
}

export function isEnvPath(target: unknown): target is string {
  if (typeof target !== 'string' || !path.posix.isAbsolute(target)) return false;
  const normalized = path.posix.normalize(target);
  return roots.some(([prefix]) => normalized === prefix || normalized.startsWith(prefix + '/'));
}

export interface EnvExecResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  truncated: boolean;
}

export interface EnvFiles {
  read(target: string): Promise<Uint8Array>;
  write(target: string, bytes: Uint8Array): Promise<void>;
  list(target: string): Promise<Array<{ name: string; kind: EnvEntryKind }>>;
  rename(from: string, to: string): Promise<void>;
  remove(target: string): Promise<void>;
  digest(target: string): Promise<string>;
  /** The entry kind at a path, or null when nothing is there. */
  kind(target: string): Promise<EnvEntryKind | null>;
  makeDirectories(target: string): Promise<void>;
  /** Runs a command and gives its result. An abort of `signal` ends the command. */
  exec(cmd: string[], options: {
    toolUseId: string; cwd: string; timeoutMs: number; maxOutputBytes: number; stdin?: string; signal?: AbortSignal;
  }): Promise<EnvExecResult>;
}

export function withEnvSkillFiles(nodeFiles: RuntimeHost['resourceFiles'], env: EnvFiles): RuntimeHost['resourceFiles'] {
  function inEnvironment(target: string) {
    return target === ENV_WORKSPACE || target.startsWith(ENV_WORKSPACE + '/')
      || target === ENV_SKILLS_DIR || target.startsWith(ENV_SKILLS_DIR + '/');
  }
  async function stat(target: string) {
    const kind = await env.kind(target);
    if (!kind) throw new EnvPathNotFound(target);
    return { isFile: kind === 'file', isDirectory: kind === 'directory', isSymlink: kind === 'symlink',
      size: kind === 'file' ? (await env.read(target)).length : 0, mtime: null };
  }
  return {
    exists: target => inEnvironment(target) ? env.kind(target).then(kind => kind !== null) : nodeFiles.exists(target),
    readTextFile: target => inEnvironment(target) ? env.read(target).then(decodeSkillFile) : nodeFiles.readTextFile(target),
    // The bytes of a skill folder that is installed from the task folder.
    readFile: async target => {
      if (!inEnvironment(target)) throw new Error(`Only files of the task environment are read here: ${target}`);
      return env.read(target);
    },
    readDir: async target => inEnvironment(target) ? (await env.list(target)).map(entry => ({ name: entry.name,
      isFile: entry.kind === 'file', isDirectory: entry.kind === 'directory', isSymlink: entry.kind === 'symlink' })) : nodeFiles.readDir(target),
    stat: target => inEnvironment(target) ? stat(target) : nodeFiles.stat(target),
    lstat: target => {
      if (inEnvironment(target)) return stat(target);
      if (!nodeFiles.lstat) throw new Error('Resource reader requires lstat');
      return nodeFiles.lstat(target);
    },
  };
}

/** File and command access to the task environment through the daemon. */
export function createEnvFiles(daemon: Pick<DaemonChannel, 'request'>): EnvFiles {
  async function file<T extends DaemonParams<'env.file'>>(params: T, target: string): Promise<DaemonResult<'env.file'>> {
    return daemon.request('env.file', params).then(undefined, (error: unknown) => {
      if (isDaemonError(error, WORKER_ERROR_CODES.notFound)) throw new EnvPathNotFound(target, { cause: error });
      throw error;
    });
  }
  async function list(target: string) {
    const result = await file({ op: 'list', path: toEnvPath(target) }, target);
    if (!('entries' in result)) throw new Error('env.file list returned no entries');
    return result.entries;
  }
  const files: EnvFiles = {
    async read(target) {
      const result = await file({ op: 'read', path: toEnvPath(target) }, target);
      if (!('data' in result)) throw new Error('env.file read returned no data');
      return new Uint8Array(Buffer.from(result.data, 'base64'));
    },
    async write(target, bytes) {
      await file({ op: 'write', path: writablePath(target), data: Buffer.from(bytes).toString('base64') }, target);
    },
    list,
    async rename(from, to) {
      await file({ op: 'rename', path: writablePath(from), to: writablePath(to) }, from);
    },
    async remove(target) {
      await file({ op: 'remove', path: writablePath(target) }, target);
    },
    async digest(target) {
      const result = await file({ op: 'digest', path: toEnvPath(target) }, target);
      if (!('sha256' in result)) throw new Error('env.file digest returned no digest');
      return result.sha256;
    },
    async kind(target) {
      const normalized = path.posix.normalize(target).replace(/\/+$/, '');
      if (roots.some(([prefix]) => prefix === normalized)) return 'directory';
      toEnvPath(normalized);
      const parent = path.posix.dirname(normalized);
      const name = path.posix.basename(normalized);
      const entries = await list(parent).then(undefined, (error: unknown) => {
        if (error instanceof EnvPathNotFound) return [];
        throw error;
      });
      return entries.find(entry => entry.name === name)?.kind ?? null;
    },
    async makeDirectories(target) {
      await file({ op: 'mkdir', path: writablePath(target) }, target);
    },
    async exec(cmd, { toolUseId, cwd, timeoutMs, maxOutputBytes, stdin, signal }) {
      toEnvPath(cwd);
      const command = daemon.request('env.exec', { toolUseId, cmd, cwd, env: {}, timeoutMs, maxOutputBytes,
        ...(stdin === undefined ? {} : { stdin: Buffer.from(stdin, 'utf8').toString('base64') }) });
      if (!signal) return command;
      const stopping = Promise.withResolvers<unknown>();
      const stop = () => stopping.resolve(daemon.request('env.exec.stop', { toolUseId }));
      if (signal.aborted) stop();
      else signal.addEventListener('abort', stop, { once: true });
      const [result] = await Promise.all([command.finally(() => {
        signal.removeEventListener('abort', stop);
        stopping.resolve(undefined);
      }), stopping.promise]);
      return result;
    },
  };
  return files;
}

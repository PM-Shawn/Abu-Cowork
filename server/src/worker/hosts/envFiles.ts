import path from 'node:path';
import { FileOperationDenied } from '@/core/tools/fileOperation';
import { WORKER_ERROR_CODES } from '@abu/protocol/worker';
import { isDaemonError, type DaemonChannel, type DaemonParams, type DaemonResult } from '../daemonChannel';

/** Paths inside the task environment, as the model and the commands see them. */
export const ENV_WORKSPACE = '/workspace';
export const ENV_HOME = '/home/abu';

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
  for (const [prefix, root] of [[ENV_WORKSPACE, 'workspace'], [ENV_HOME, 'home']] as const) {
    if (normalized === prefix) return { root, path: '' };
    if (normalized.startsWith(prefix + '/')) return { root, path: normalized.slice(prefix.length + 1) };
  }
  throw new FileOperationDenied(`Error: ${target} is outside the task environment (${ENV_WORKSPACE}, ${ENV_HOME})`);
}

export function isEnvPath(target: unknown): target is string {
  if (typeof target !== 'string' || !path.posix.isAbsolute(target)) return false;
  const normalized = path.posix.normalize(target);
  return [ENV_WORKSPACE, ENV_HOME].some(prefix => normalized === prefix || normalized.startsWith(prefix + '/'));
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
  exec(cmd: string[], options: { cwd: string; timeoutMs: number; maxOutputBytes: number; stdin?: string }): Promise<EnvExecResult>;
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
      await file({ op: 'write', path: toEnvPath(target), data: Buffer.from(bytes).toString('base64') }, target);
    },
    list,
    async rename(from, to) {
      await file({ op: 'rename', path: toEnvPath(from), to: toEnvPath(to) }, from);
    },
    async remove(target) {
      await file({ op: 'remove', path: toEnvPath(target) }, target);
    },
    async digest(target) {
      const result = await file({ op: 'digest', path: toEnvPath(target) }, target);
      if (!('sha256' in result)) throw new Error('env.file digest returned no digest');
      return result.sha256;
    },
    async kind(target) {
      const normalized = path.posix.normalize(target).replace(/\/+$/, '');
      if (normalized === ENV_WORKSPACE || normalized === ENV_HOME) return 'directory';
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
      toEnvPath(target);
      const result = await files.exec(['mkdir', '-p', '--', target], { cwd: ENV_WORKSPACE, timeoutMs: 30_000, maxOutputBytes: 64 * 1024 });
      if (result.exitCode !== 0) throw new Error(`Could not create ${target}: ${result.stderr.trim() || `exit code ${String(result.exitCode)}`}`);
    },
    async exec(cmd, options) {
      toEnvPath(options.cwd);
      return daemon.request('env.exec', { cmd, cwd: options.cwd, env: {}, timeoutMs: options.timeoutMs, maxOutputBytes: options.maxOutputBytes,
        ...(options.stdin === undefined ? {} : { stdin: Buffer.from(options.stdin, 'utf8').toString('base64') }) });
    },
  };
  return files;
}

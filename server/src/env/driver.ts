import type { Duplex, Readable, Writable } from 'node:stream';

export interface Workspace { kind: 'upload' | 'cloudFolder' | 'empty'; id: string }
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
    rename(from: EnvPath, to: EnvPath): Promise<void>;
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
export interface EnvDriver {
  create(envId: string, opts: { workspace: Workspace; imageVersion: string; limits: Limits }): Promise<EnvHandle>;
  open(envId: string): Promise<EnvHandle>;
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

const proxy = 'http://127.0.0.1:3128';
const local = 'localhost,127.0.0.1,::1';
export const proxyEnvironment = Object.freeze({
  HTTP_PROXY: proxy, HTTPS_PROXY: proxy, ALL_PROXY: proxy, NO_PROXY: local,
  http_proxy: proxy, https_proxy: proxy, all_proxy: proxy, no_proxy: local, NODE_USE_ENV_PROXY: '1',
});

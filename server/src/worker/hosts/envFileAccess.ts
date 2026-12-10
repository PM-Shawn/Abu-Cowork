import path from 'node:path';
import type { FsDirEntry, FsStat } from '@/core/tools/fsBridge';
import { FileOperationDenied, type ToolFileAccess } from '@/core/tools/fileOperation';
import { ENV_WORKSPACE, EnvPathNotFound, toEnvPath, type EnvFiles } from './envFiles';

const MAX_READ_BYTES = 64 * 1024 * 1024;
const MAX_WALK_ENTRIES = 10_000;
const PROCESSOR_TIMEOUT_MS = 120_000;
const PROCESSOR_OUTPUT_BYTES = 8 * 1024 * 1024;

function unavailable(capability: string): never {
  throw new FileOperationDenied(`The task environment does not provide ${capability}`);
}

/**
 * File access for one tool call, served by the task environment. Every path
 * stays inside `/workspace` or `/home/abu`; the environment itself is the
 * isolation boundary, so writes inside it need no further grant.
 */
export function createEnvFileAccess(env: EnvFiles, input: Readonly<Record<string, unknown>>, signal: AbortSignal): ToolFileAccess {
  let closed = false;

  function assertActive(): void {
    if (closed) throw new FileOperationDenied('File operation is closed');
    signal.throwIfAborted();
  }
  function checked(target: string): string {
    assertActive();
    toEnvPath(target);
    return path.posix.normalize(target);
  }

  async function stat(target: string): Promise<FsStat> {
    const normalized = checked(target);
    const kind = await env.kind(normalized);
    if (!kind) throw new EnvPathNotFound(normalized);
    const size = kind === 'file' ? (await env.read(normalized)).byteLength : 0;
    return { isFile: kind === 'file', isDirectory: kind === 'directory', isSymlink: kind === 'symlink', size, mtime: null };
  }

  async function readFile(target: string): Promise<Uint8Array> {
    const bytes = await env.read(checked(target));
    if (bytes.byteLength > MAX_READ_BYTES) throw new FileOperationDenied('File exceeds the read size limit');
    return bytes;
  }

  async function readDir(target: string): Promise<FsDirEntry[]> {
    const entries = await env.list(checked(target));
    return entries.map(entry => ({
      name: entry.name, isFile: entry.kind === 'file', isDirectory: entry.kind === 'directory', isSymlink: entry.kind === 'symlink',
    }));
  }

  const files: ToolFileAccess = {
    executionInput: Object.freeze({ ...input }),
    originalPath: target => target,
    originalPathIfKnown: target => target,
    prepare: async () => { assertActive(); },
    assertCurrent: async () => { assertActive(); },
    assertActive,
    resultGuard: () => ({ assertActive: () => signal.throwIfAborted(), assertCurrent: async () => { signal.throwIfAborted(); } }),
    stat,
    exists: async target => (await env.kind(checked(target))) !== null,
    readTextFile: async target => new TextDecoder().decode(await readFile(target)),
    readFile,
    writeTextFile: async (target, text) => { await env.write(checked(target), new TextEncoder().encode(text)); },
    writeFile: async (target, bytes) => {
      if (bytes.byteLength > MAX_READ_BYTES) throw new FileOperationDenied('File exceeds the write size limit');
      await env.write(checked(target), Uint8Array.from(bytes));
    },
    ensureParentDir: async target => {
      const parent = path.posix.dirname(checked(target));
      if ((await env.kind(parent)) !== 'directory') await env.makeDirectories(parent);
    },
    readDir,
    walkFiles: async function* (target, options) {
      const pending = [{ directory: checked(target), depth: 0 }];
      let visited = 0;
      while (pending.length > 0) {
        const next = pending.pop()!;
        for (const entry of await readDir(next.directory)) {
          if (++visited > MAX_WALK_ENTRIES) throw new FileOperationDenied('Directory contains too many entries; select a narrower directory');
          if (entry.isSymlink || options?.excludeNames?.includes(entry.name)) continue;
          const child = path.posix.join(next.directory, entry.name);
          if (entry.isDirectory) {
            if (options?.skipHiddenDirectories && entry.name.startsWith('.')) continue;
            if (next.depth >= (options?.maxDepth ?? 32)) throw new FileOperationDenied('Directory exceeds the search depth limit');
            pending.push({ directory: child, depth: next.depth + 1 });
          } else if (entry.isFile) {
            yield { path: child, name: entry.name };
          }
        }
      }
    },
    searchLines: async (target, pattern, maxResults) => {
      const normalized = checked(target);
      const bytes = await readFile(normalized);
      if (bytes.includes(0)) return { searchable: false, matches: [], bytesRead: bytes.byteLength };
      // `grep` inside the environment applies the expression under the environment's time limit.
      const result = await env.exec(['grep', '-n', '-E', '-m', String(maxResults), '-e', pattern, '--', normalized],
        { cwd: ENV_WORKSPACE, timeoutMs: 30_000, maxOutputBytes: PROCESSOR_OUTPUT_BYTES });
      if (result.timedOut) throw new FileOperationDenied('File search exceeded the time limit');
      if (result.exitCode === 1) return { searchable: true, matches: [], bytesRead: bytes.byteLength };
      if (result.exitCode !== 0) throw new FileOperationDenied(`File search failed: ${result.stderr.trim()}`);
      const matches = result.stdout.split('\n').filter(Boolean).map(line => {
        const separator = line.indexOf(':');
        return { lineNumber: Number(line.slice(0, separator)), line: line.slice(separator + 1) };
      });
      return { searchable: true, matches, bytesRead: bytes.byteLength };
    },
    runProcessor: async (target, program, args) => {
      const normalized = checked(target);
      const result = await env.exec([program, ...args.map(arg => arg ?? normalized)],
        { cwd: path.posix.dirname(normalized), timeoutMs: PROCESSOR_TIMEOUT_MS, maxOutputBytes: PROCESSOR_OUTPUT_BYTES });
      if (result.timedOut) throw new FileOperationDenied(`${program} exceeded the time limit`);
      return { stdout: result.stdout, stderr: result.stderr, code: result.exitCode ?? -1 };
    },
    processImage: async () => unavailable('image processing'),
    openDocument: async () => unavailable('open-document detection'),
    prepareDelete: async () => unavailable('deletion to the trash'),
    moveToTrash: async () => unavailable('deletion to the trash'),
    dispose: async () => { closed = true; },
  };
  return files;
}

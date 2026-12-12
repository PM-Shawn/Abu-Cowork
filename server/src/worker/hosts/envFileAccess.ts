import path from 'node:path';
import { Script } from 'node:vm';
import type { FsDirEntry, FsStat } from '@/core/tools/fsBridge';
import { FileOperationDenied, type ToolFileAccess } from '@/core/tools/fileOperation';
import { EnvPathNotFound, toEnvPath, type EnvFiles } from './envFiles';
import { extractEnvDocument } from './envFileDocument';
import { fitImageToWidth } from './envImage';

const MAX_READ_BYTES = 64 * 1024 * 1024;
const MAX_WALK_ENTRIES = 10_000;
// Keep the regular expression under a CPU deadline. Only data crosses into this context.
const lineSearch = new Script(`
  const regex = new RegExp(pattern);
  const matches = [];
  let start = 0;
  let characters = 0;
  for (let number = 1; start < text.length; number++) {
    const end = text.indexOf('\\n', start);
    const line = text.slice(start, end === -1 ? text.length : end);
    if (regex.test(line)) {
      characters += line.length;
      if (characters > 8 * 1024 * 1024) throw new Error('Search output exceeds the limit');
      matches.push({ lineNumber: number, line });
      if (matches.length === limit) break;
    }
    if (end === -1) break;
    start = end + 1;
  }
  matches;
`);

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
      const matches = lineSearch.runInNewContext({ text: new TextDecoder().decode(bytes), pattern, limit: maxResults },
        { timeout: 1000 }) as Array<{ lineNumber: number; line: string }>;
      return { searchable: true, matches, bytesRead: bytes.byteLength };
    },
    runProcessor: async target => ({ stdout: await extractEnvDocument(target, await readFile(target)), stderr: '', code: 0 }),
    // Only `fit-width` into memory, the one operation `read_file` asks for; the bytes come
    // through the environment like any read.
    processImage: async (target, outputPath, operation, params) => {
      if (operation !== 'fit-width' || outputPath !== null) unavailable(`image processing (${operation})`);
      const scaled = await fitImageToWidth(await readFile(target), params);
      assertActive();
      return scaled;
    },
    openDocument: async () => unavailable('open-document detection'),
    prepareDelete: async () => unavailable('deletion to the trash'),
    moveToTrash: async () => unavailable('deletion to the trash'),
    dispose: async () => { closed = true; },
  };
  return files;
}

import path from 'node:path';
import { Script } from 'node:vm';
import type { FsDirEntry, FsStat } from '@/core/tools/fsBridge';
import { FileOperationDenied, type ToolFileAccess } from '@/core/tools/fileOperation';
import { format, getI18n } from '@/i18n';
import { scopedId } from '../toolUseId';
import { ENV_HOME, ENV_WORKSPACE, EnvPathNotFound, toEnvPath, type EnvFiles } from './envFiles';
import { processImage } from './envImage';
import { runEnvPython } from './envProgram';
import type { SavedResults } from './savedResults';

const ENV_TRASH = `${ENV_HOME}/.local/share/Trash/files`;
const TRASH_TIMEOUT_MS = 120_000;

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
 * isolation boundary, so writes inside it need no further grant. The one other folder
 * is `savedResults`, which is only read. `toolCallId` names the call whose deletions
 * go to the environment's trash and whose programs run there.
 */
export function createEnvFileAccess(
  env: EnvFiles, savedResults: SavedResults, input: Readonly<Record<string, unknown>>, signal: AbortSignal, toolCallId?: string,
): ToolFileAccess {
  let closed = false;
  let programs = 0;

  function assertActive(): void {
    if (closed) throw new FileOperationDenied('File operation is closed');
    signal.throwIfAborted();
  }
  function checked(target: string): string {
    assertActive();
    toEnvPath(target);
    return path.posix.normalize(target);
  }
  /** Whether a read is of a saved result; any other path is the environment's. */
  function readsSavedResult(target: string): boolean {
    assertActive();
    return savedResults.holds(target);
  }
  function requireCall(): string {
    if (!toolCallId) throw new Error('This file operation requires its tool call identity');
    return toolCallId;
  }
  /** The checked path of an entry that may go to the trash: never one of the task's own folders. */
  function deletable(target: string): string {
    const normalized = checked(target).replace(/\/+$/, '');
    if (normalized === ENV_WORKSPACE || normalized === ENV_HOME) {
      throw new FileOperationDenied(format(getI18n().toolResult.file.deleteEnvRoot, { path: normalized }));
    }
    if (toEnvPath(normalized).root === 'skills') throw new FileOperationDenied('Skills are read-only');
    return normalized;
  }
  function trashed(normalized: string): string {
    return path.posix.join(ENV_TRASH, scopedId(requireCall(), normalized), path.posix.basename(normalized));
  }

  async function stat(target: string): Promise<FsStat> {
    if (readsSavedResult(target)) return savedResults.stat(target);
    const normalized = checked(target);
    const kind = await env.kind(normalized);
    if (!kind) throw new EnvPathNotFound(normalized);
    const size = kind === 'file' ? (await env.read(normalized)).byteLength : 0;
    return { isFile: kind === 'file', isDirectory: kind === 'directory', isSymlink: kind === 'symlink', size, mtime: null };
  }

  async function readFile(target: string): Promise<Uint8Array> {
    const bytes = readsSavedResult(target) ? await savedResults.read(target) : await env.read(checked(target));
    if (bytes.byteLength > MAX_READ_BYTES) throw new FileOperationDenied('File exceeds the read size limit');
    return bytes;
  }

  async function readDir(target: string): Promise<FsDirEntry[]> {
    if (readsSavedResult(target)) return savedResults.list(target);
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
    exists: async target => readsSavedResult(target) ? savedResults.exists(target) : (await env.kind(checked(target))) !== null,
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
      const saved = readsSavedResult(target);
      const root = saved ? path.resolve(target) : checked(target);
      // A search can name one file, as grep takes one.
      if (saved ? (await savedResults.stat(root)).isFile : (await env.kind(root)) === 'file') {
        yield { path: root, name: path.basename(root) };
        return;
      }
      const pending = [{ directory: root, depth: 0 }];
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
      const bytes = await readFile(target);
      if (bytes.includes(0)) return { searchable: false, matches: [], bytesRead: bytes.byteLength };
      const matches = lineSearch.runInNewContext({ text: new TextDecoder().decode(bytes), pattern, limit: maxResults },
        { timeout: 1000 }) as Array<{ lineNumber: number; line: string }>;
      return { searchable: true, matches, bytesRead: bytes.byteLength };
    },
    // Every program a file tool runs is a Python script with the file as its argument.
    runProcessor: (target, _program, args) => runEnvPython(env, checked(target), args, scopedId(requireCall(), 'program', String(++programs)), signal),
    // The bytes come through the environment like any read, and go back like any write.
    processImage: async (target, outputPath, operation, params) => {
      const output = outputPath === null ? null : checked(outputPath);
      const processed = await processImage(await readFile(target), operation, params);
      assertActive();
      if (output === null) return processed;
      await files.ensureParentDir(output);
      await files.writeFile(output, processed);
    },
    openDocument: async () => unavailable('open-document detection'),
    prepareDelete: async target => {
      const normalized = deletable(target);
      if (!(await env.kind(normalized)) && !(await env.kind(trashed(normalized)))) throw new EnvPathNotFound(normalized);
    },
    // The trash keeps the entry in a folder of this call, so equal names stay apart and a
    // repeated call finds what it moved already.
    moveToTrash: async target => {
      const normalized = deletable(target);
      const kept = trashed(normalized);
      if (await env.kind(kept)) return;
      const result = await env.exec(['/bin/sh', '-c', 'mkdir -p -- "$2" && mv -- "$1" "$2/"', 'sh', normalized, path.posix.dirname(kept)], {
        toolUseId: scopedId(requireCall(), 'trash', normalized), cwd: ENV_HOME, timeoutMs: TRASH_TIMEOUT_MS, maxOutputBytes: 4096,
      });
      if (result.exitCode !== 0) throw new FileOperationDenied(result.stderr.trim() || `The move to the trash did not finish: ${normalized}`);
    },
    dispose: async () => { closed = true; },
  };
  return files;
}

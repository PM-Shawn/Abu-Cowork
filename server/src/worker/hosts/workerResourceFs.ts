import * as fs from 'node:fs/promises';
import path from 'node:path';
import { createConversationPaths } from '@/core/session/conversationPaths';
import { currentRuntimeHost } from '../../../../sidecar/src/runtimeHostContext';
import { createNodeConversationFs } from '../../../../sidecar/src/conversationFsNode';
import { memoryTarget } from './workerMemory';

const nodeFs = createNodeConversationFs();

function host() {
  const current = currentRuntimeHost();
  if (!current) throw new Error('Resource access requires an active worker');
  return current;
}

/** Only the current conversation and its version history can receive runtime artifacts. */
async function artifactPath(target: string): Promise<string | undefined> {
  const { directories, conversationId } = host();
  const paths = createConversationPaths(directories.appDataDir);
  const roots = [paths.conversationDir(conversationId), path.join(directories.homeDir, '.abu', 'canvas-history')];
  const absolute = path.resolve(target);
  const root = roots.find(item => absolute === item || absolute.startsWith(item + path.sep));
  if (!root) return undefined;
  const canonical = await nodeFs.canonicalPath(absolute);
  if (!canonical || (canonical !== root && !canonical.startsWith(root + path.sep))) throw new Error('Artifact path is outside this conversation');
  return canonical;
}

async function writable(target: string): Promise<string> {
  const allowed = await artifactPath(target);
  if (!allowed) throw new Error('Only worker-owned artifacts can be written by this operation');
  return allowed;
}

export async function exists(target: string) {
  const artifact = await artifactPath(target);
  return artifact ? nodeFs.exists(artifact) : host().resourceFiles.exists(target);
}
export async function readDir(target: string) {
  const artifact = await artifactPath(target);
  if (!artifact) return host().resourceFiles.readDir(target);
  return (await fs.readdir(artifact, { withFileTypes: true })).map(entry => ({
    name: entry.name, isFile: entry.isFile(), isDirectory: entry.isDirectory(), isSymlink: entry.isSymbolicLink(),
  }));
}
export async function readTextFile(target: string) {
  const artifact = await artifactPath(target);
  return artifact ? nodeFs.readTextFile(artifact) : host().resourceFiles.readTextFile(target);
}
export async function stat(target: string) {
  const artifact = await artifactPath(target);
  if (!artifact) return host().resourceFiles.stat(target);
  const info = await fs.stat(artifact);
  return { size: info.size, mtime: info.mtime, isFile: info.isFile(), isDirectory: info.isDirectory(), isSymlink: false };
}
export async function lstat(target: string) {
  const files = host().resourceFiles;
  if (!files.lstat) throw new Error('The worker requires a non-following resource stat');
  return files.lstat(target);
}
export async function mkdir(target: string, options?: { recursive?: boolean }) {
  const { directories, memoryProjectKey } = host();
  if (await memoryTarget(directories.homeDir, memoryProjectKey ?? null, target, true)) {
    await fs.mkdir(target, options);
    return;
  }
  await fs.mkdir(await writable(target), options);
}
export async function writeTextFile(target: string, text: string, options?: { append?: boolean }) {
  const file = await writable(target);
  if (options?.append) await nodeFs.appendText(file, text);
  else await nodeFs.atomicWriteText(file, text);
}
export async function readFile(target: string) { return fs.readFile(await writable(target)); }
export async function writeFile(target: string, bytes: Uint8Array) { await fs.writeFile(await writable(target), bytes); }
export async function remove(target: string, options?: { recursive?: boolean }) {
  const { directories, memoryProjectKey } = host();
  if (!options?.recursive && path.basename(target) !== 'MEMORY.md'
    && await memoryTarget(directories.homeDir, memoryProjectKey ?? null, target)) {
    await fs.unlink(target);
    return;
  }
  await fs.rm(await writable(target), options);
}
export async function rename(source: string, target: string) { await fs.rename(await writable(source), await writable(target)); }
export async function copyFile(source: string, target: string) { await fs.copyFile(await writable(source), await writable(target)); }

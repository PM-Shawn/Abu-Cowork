import path from 'node:path';
import { createHash } from 'node:crypto';
import { validateUploadFilesArgument, type ApprovedUploadFile } from '../../../../abu-browser-bridge/src/locators';
import { ENV_WORKSPACE, type EnvFiles } from './envFiles';

function uploadPaths(raw: unknown): string[] {
  validateUploadFilesArgument(raw);
  const entries = (typeof raw === 'string' ? JSON.parse(raw) : raw) as Array<string | { path: string }>;
  return entries.map(entry => typeof entry === 'string' ? entry : entry.path);
}

export function assertNodeBrowserUploadArguments(raw: unknown, approved: readonly ApprovedUploadFile[]) {
  const paths = uploadPaths(raw);
  if (paths.length !== approved.length || paths.some((file, index) => file !== approved[index].path)) {
    throw new Error('Browser upload paths differ from the approval');
  }
}

export async function prepareBrowserUpload(env: EnvFiles, raw: unknown, toolUseId: string) {
  const files = [];
  let total = 0;
  for (const target of uploadPaths(raw)) {
    if (path.posix.normalize(target) !== target || !target.startsWith(ENV_WORKSPACE + '/')) {
      throw new Error('Browser uploads require a file in the task folder');
    }
    const bytes = await env.read(target);
    total += bytes.length;
    if (bytes.length > 20 * 1024 * 1024 || total > 40 * 1024 * 1024) throw new Error('Upload exceeds the file size limit');
    const info = await env.exec(['/usr/bin/stat', '--printf=%Y %i %d', '--', target], {
      toolUseId, cwd: ENV_WORKSPACE, timeoutMs: 5000, maxOutputBytes: 200,
    });
    if (info.exitCode !== 0 || !/^\d+ \d+ \d+$/u.test(info.stdout)) throw new Error('Unable to identify the upload file');
    const [seconds, ino, dev] = info.stdout.split(' ');
    const approved = { path: target, name: path.posix.basename(target), size: bytes.length, mtimeMs: Number(seconds) * 1000, ino, dev };
    files.push({ approved, bytes, digest: createHash('sha256').update(bytes).digest('hex') });
  }
  return files;
}

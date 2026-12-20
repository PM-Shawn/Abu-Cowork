import { scanMemoryFiles } from './scan';
import { sanitizeMemoryText } from './sanitize';
import type { MemorySource, MemoryType } from './types';

export async function publicMemoryFilename(
  workspacePath: string | null | undefined, name: string, type: MemoryType, source: MemorySource,
) {
  const title = sanitizeMemoryText(name).text;
  return (await scanMemoryFiles(workspacePath)).find(entry =>
    !entry.private && entry.name === title && entry.type === type && entry.source === source,
  )?.filename;
}

export async function findMemory(filename: string, current: string | null | undefined, workspace?: string) {
  const requested = workspace?.trim();
  const paths = requested ? [requested] : current ? [current, null] : [null];
  for (const workspacePath of paths) {
    const header = (await scanMemoryFiles(workspacePath)).find(entry => entry.filename === filename);
    if (header) return { header, workspacePath };
  }
}

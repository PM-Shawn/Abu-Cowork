import { readMemory, scanMemory } from './scan';
import { readableHeaders } from './reader';
import { getMemoryDir } from './paths';
import { sanitizeMemoryText } from './sanitize';
import { assertMemoryFilename, memoryLine, type MemorySource, type MemoryType } from './types';

export async function publicMemoryFilename(
  workspacePath: string | null | undefined, name: string, type: MemoryType, source: MemorySource,
) {
  const title = memoryLine(sanitizeMemoryText(name).text).trim();
  return readableHeaders(await scanMemory(workspacePath)).find(entry =>
    !entry.private && entry.name === title && entry.type === type && entry.source === source,
  )?.filename;
}

export async function findMemory(filename: string, current: string | null | undefined, workspace?: string) {
  assertMemoryFilename(filename);
  const requested = workspace?.trim();
  const paths = requested ? [requested] : current ? [current, null] : [null];
  for (const workspacePath of paths) {
    const result = await readMemory(await getMemoryDir(workspacePath), filename, { workspacePath });
    if (result.status === 'found') return { ...result, workspacePath };
    if (result.status !== 'missing') return result;
  }
  return { status: 'missing' as const };
}

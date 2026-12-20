import { lstatSync } from 'node:fs';
import path from 'node:path';
import { isPortableName } from '@abu/protocol/library-files';

export function validMemoryFilename(name: string): boolean {
  return isPortableName(name) && !name.startsWith('.') && name.endsWith('.md')
    && !['MEMORY.MD', 'SOUL.MD'].includes(name.toUpperCase());
}

export function memoryTarget(home: string, key: string | null, target: string, directory = false): boolean {
  const absolute = path.resolve(target);
  const parent = directory ? absolute : path.dirname(absolute);
  const root = path.join(home, '.abu');
  if (parent !== path.join(root, 'memory') && (!key || parent !== path.join(root, 'projects', key, 'memory'))) return false;
  const name = path.basename(absolute);
  if (!directory && name !== 'MEMORY.md' && !validMemoryFilename(name)) return false;
  // Only the data directory above home may point to another disk.
  let current = path.dirname(home);
  for (const part of path.relative(current, absolute).split(path.sep)) {
    current = path.join(current, part);
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (stat && (current === absolute && !directory ? !stat.isFile() : !stat.isDirectory())) return false;
  }
  return true;
}

import { describe, expect, it } from 'vitest';
import { UPLOAD_CHUNK_BYTES, UPLOAD_ENTRY_BYTES, uploadSpaceNeeded } from './uploadSpace.ts';

const MIB = 1024 * 1024;
const file = (path: string, size: number, chunks: string[]) => ({ kind: 'file' as const, path, size, chunks });

describe('uploadSpaceNeeded', () => {
  it('needs the chunks not received yet and an entry for each file and folder', () => {
    const files = [file('a.txt', 3 * MIB, ['a']), file('docs/b.txt', 2 * MIB, ['b']), { kind: 'symlink' as const, path: 'docs/c', size: 5, chunks: [] }];
    // Three entries, the folder `docs` and the folder itself.
    const entries = 5 * UPLOAD_ENTRY_BYTES;
    expect(uploadSpaceNeeded(files, new Set())).toBe(5 * MIB + entries);
    expect(uploadSpaceNeeded(files, new Set(['a']))).toBe(2 * MIB + entries);
    expect(uploadSpaceNeeded(files, new Set(['a', 'b']))).toBe(entries);
  });

  it('needs a copy for every further use of a chunk, and one chunk while a file of several chunks is put together', () => {
    const files = [file('zeros.bin', 2 * UPLOAD_CHUNK_BYTES, ['z', 'z']), file('copy.bin', UPLOAD_CHUNK_BYTES, ['z'])];
    const entries = 3 * UPLOAD_ENTRY_BYTES;
    expect(uploadSpaceNeeded(files, new Set(['z']))).toBe(2 * UPLOAD_CHUNK_BYTES + UPLOAD_CHUNK_BYTES + entries);
  });

  it('refuses a chunk named with two sizes', () => {
    expect(() => uploadSpaceNeeded([file('a', 10, ['x']), file('b', 20, ['x'])], new Set())).toThrow(/two sizes/);
  });
});

import { expect, it, vi } from 'vitest';
import { validMemoryFilename } from '../../../sidecar/src/memoryTarget';
import { createMemoryReader } from './reader';
import { MAX_MEMORY_FILES } from './types';

const note = '---\nname: readable\ncreated: 1\nupdated: 1\n---\nbody';
function fixture(notes: { name: string; withheld?: boolean }[]) {
  const read = vi.fn(async (path: string) => ({ raw: path.endsWith('bad.md') ? 'damaged' : note }));
  const reader = createMemoryReader({
    directory: async () => '/memory',
    list: async () => notes,
    read,
  });
  return { reader, read };
}

it('withholds a listed link on direct reads and scans without opening its target', async () => {
  const { reader, read } = fixture([{ name: 'note.md', withheld: true }]);
  expect(await reader.readMemory('/memory', 'note.md')).toEqual({ status: 'unreadable' });
  expect((await reader.scanMemory()).withheld).toEqual(['note.md']);
  expect(read).not.toHaveBeenCalled();
});

it('excludes every line of a damaged note from the prompt index', async () => {
  const { reader } = fixture([{ name: 'bad.md' }, { name: 'good.md' }]);
  const index = await reader.loadMemoryIndex();
  expect(index).toContain('readable');
  expect(index).not.toContain('bad.md');
});

it('includes all valid records in a full scan after an interrupted replacement', async () => {
  const { reader } = fixture(Array.from({ length: MAX_MEMORY_FILES + 1 }, (_, i) => ({ name: i + '.md' })));
  expect((await reader.scanMemory()).headers).toHaveLength(MAX_MEMORY_FILES + 1);
});

it('retains mixed-case memory extensions in the reader and worker while excluding the index', async () => {
  const { reader } = fixture([{ name: 'Note.MD' }, { name: 'memory.Md' }]);
  expect.soft(validMemoryFilename('Note.MD')).toBe(true);
  expect(validMemoryFilename('memory.Md')).toBe(false);
  expect((await reader.scanMemory()).headers.map(h => h.filename)).toEqual(['Note.MD']);
});

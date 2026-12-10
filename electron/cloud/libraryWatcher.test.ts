import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { testDir } from '../../server/src/testing/fixtures';
import { createLibraryWatcher } from './libraryWatcher.cjs';

describe('desktop library files', () => {
  it('lists only the global and project library paths and skips the generated memory index', () => {
    const dir = testDir();
    try {
      for (const relative of [
        'memory/prefs.md', 'memory/MEMORY.md', 'skills/example/SKILL.md', 'agents/expert.md',
        'projects/project-a/memory/local.md', 'projects/project-a/skills/local/SKILL.md',
        'projects/project-a/agents/no.md', 'channels/chat.json',
      ]) {
        const target = join(dir.path, relative);
        mkdirSync(join(target, '..'), { recursive: true });
        writeFileSync(target, 'Library file');
      }
      const library = createLibraryWatcher(dir.path);
      expect(library.snapshot().map(file => file.path).sort()).toEqual([
        'agents/expert.md', 'memory/prefs.md', 'projects/project-a/memory/local.md',
        'projects/project-a/skills/local/SKILL.md', 'skills/example/SKILL.md',
      ]);
    } finally {
      dir.remove();
    }
  });

  it('rejects path traversal and does not read a symlink outside the library', () => {
    const dir = testDir();
    try {
      const root = join(dir.path, 'home');
      mkdirSync(join(root, 'memory'), { recursive: true });
      writeFileSync(join(dir.path, 'outside.md'), 'External file');
      symlinkSync(join(dir.path, 'outside.md'), join(root, 'memory', 'link.md'));
      const library = createLibraryWatcher(root);
      expect(library.snapshot()).toEqual([]);
      expect(() => library.fileForUpload('memory/../outside.md')).toThrow();
      expect(() => library.fileForUpload('memory/link.md')).toThrow();
    } finally {
      dir.remove();
    }
  });
});

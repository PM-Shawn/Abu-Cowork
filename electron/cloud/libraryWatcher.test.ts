import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { libraryCategory } from '../../protocol/src/libraryFiles.mjs';
import { testDir } from '../../server/src/testing/fixtures';
import { createLibraryWatcher, createLibraryTransfers } from './libraryWatcher.cjs';

describe('desktop library files', () => {
  it('pins the confirmed version to a rename and a deletion before any later scan', async () => {
    const dir = testDir();
    try {
      const from = 'memory/user_topic.md';
      const path = 'memory/private_' + '1'.repeat(32) + '.md';
      const expected = { sha256: 'a'.repeat(64), hlc: { time: 20, counter: 1, deviceId: 'one' } };
      const next = { sha256: 'b'.repeat(64), hlc: { time: 30, counter: 0, deviceId: 'one' } };
      const journal = createLibraryTransfers(dir.path);
      await journal.remember([[from, expected]]);
      await journal.record([{ from, path, rename: true, fromSha256: expected.sha256, sha256: next.sha256 }]);
      await journal.remember([[path, next]]);
      await createLibraryTransfers(dir.path).record([{ path, deleted: true, at: 50, sha256: next.sha256 }]);
      expect(createLibraryTransfers(dir.path).since(0)).toMatchObject([{ from, expected }, { path, expected: next }]);
    } finally { dir.remove(); }
  });
  it('retains clocks on both sides of a copy and only sends provenance for project notes', async () => {
    const dir = testDir();
    try {
      const sha256 = '1'.repeat(64);
      const originals = ['note.MD', 'media.png', 'SOUL.md'].map(name => ({ path: 'projects/old/memory/' + name, sha256, size: 4 }));
      const copies = originals.map(item => ({ ...item, path: item.path.replace('/old/', '/p2_--_' + 'a'.repeat(64) + '/') }));
      await createLibraryTransfers(dir.path).record(copies.map((item, i) => ({ ...item, from: originals[i].path, rename: false })));
      const reopened = createLibraryTransfers(dir.path);
      const files = reopened.initial([...originals, ...copies]);
      for (const file of files) expect(file.migrated).toBe(true);
      expect(files[3].origin).toEqual({ folder: 'old', sha256, filenameHash: createHash('sha256').update('note.MD').digest('hex') });
      expect(files[4].origin).toBeUndefined();
      expect(files[5].origin).toBeUndefined();
      expect(reopened.since(0)[1].origin).toBeUndefined();
      expect(reopened.initial([{ ...originals[0], sha256: '2'.repeat(64) }])[0].migrated).toBeUndefined();
    } finally {
      dir.remove();
    }
  });
  it('keeps verified copy origins across restarts without counting a repeat twice', async () => {
    const dir = testDir();
    try {
      const copy = { from: 'projects/old/memory/a.md', path: 'projects/new/memory/a.md', sha256: 'a'.repeat(64), rename: false };
      await createLibraryTransfers(dir.path).record([copy]);
      await createLibraryTransfers(dir.path).record([copy]);
      const reopened = createLibraryTransfers(dir.path);
      expect(reopened.since(0)).toEqual([copy]);
      expect(reopened.since(1)).toEqual([]);
    } finally {
      dir.remove();
    }
  });
  it.each(['CON', 'con.txt', 'COM1', 'LPT9.md', 'name ', 'name.', 'COM¹.txt', 'conin$', 'COM1 .log'])(
    'rejects the Windows filename %s on desktop and server', name => {
      const dir = testDir();
      try {
        const path = 'skills/' + name;
        expect(() => createLibraryWatcher(dir.path).apply(path, null, null, null)).toThrow('Path is outside');
        expect(libraryCategory(path)).toBeUndefined();
      } finally {
        dir.remove();
      }
    },
  );

  it.each(['directory', 'symbolic link'])('rejects a parent identity change to a %s before writing', kind => {
    const dir = testDir();
    try {
      const root = join(dir.path, 'library');
      const parent = join(root, 'skills');
      mkdirSync(parent, { recursive: true });
      const external = join(dir.path, 'other-library');
      const alternate = join(dir.path, 'alternate');
      mkdirSync(external);
      writeFileSync(join(external, 'a.md'), 'External file');
      if (kind === 'symbolic link') symlinkSync(external, alternate, 'dir');
      else mkdirSync(alternate);
      const changed = fs.lstatSync(alternate);
      const bytes = Buffer.from('a skill');
      const digest = createHash('sha256').update(bytes).digest('hex');
      const original = fs.lstatSync;
      let checks = 0;
      const spy = vi.spyOn(fs, 'lstatSync').mockImplementation(function (path, options) {
        const stat = original(path, options);
        if (path === parent && ++checks > 2) return changed;
        return stat;
      } as typeof fs.lstatSync);
      try {
        expect(() => createLibraryWatcher(root).apply('skills/a.md', bytes, digest, null)).toThrow('Library parent directory changed');
        expect(fs.existsSync(join(parent, 'a.md'))).toBe(false);
        expect(fs.readFileSync(join(external, 'a.md'), 'utf8')).toBe('External file');
      } finally {
        spy.mockRestore();
      }
    } finally {
      dir.remove();
    }
  });
  it.each(['memory/.secret-sweep-v1', 'projects/project-a/memory/.secret-sweep-v1', 'skills/example/.DS_Store'])(
    'leaves the marker file %s out on desktop and server', path => {
      const dir = testDir();
      try {
        expect(() => createLibraryWatcher(dir.path).apply(path, null, null, null)).toThrow('Path is outside');
        expect(libraryCategory(path)).toBeUndefined();
      } finally {
        dir.remove();
      }
    },
  );

  it('lists only the global and project library paths and the personality, and skips the generated memory index and marker files', () => {
    const dir = testDir();
    try {
      for (const relative of [
        'memory/prefs.md', 'memory/MEMORY.md', 'memory/.secret-sweep-v1', 'skills/example/SKILL.md', 'agents/expert.md',
        'projects/project-a/memory/local.md', 'projects/project-a/memory/.secret-sweep-v1', 'projects/project-a/skills/local/SKILL.md',
        'projects/project-a/agents/no.md', 'channels/chat.json', 'SOUL.md', 'task-log.json', 'projects/project-a/SOUL.md',
      ]) {
        const target = join(dir.path, relative);
        mkdirSync(join(target, '..'), { recursive: true });
        writeFileSync(target, 'Library file');
      }
      const library = createLibraryWatcher(dir.path);
      expect(library.snapshot().map(file => file.path).sort()).toEqual([
        'SOUL.md', 'agents/expert.md', 'memory/prefs.md', 'projects/project-a/memory/local.md',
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

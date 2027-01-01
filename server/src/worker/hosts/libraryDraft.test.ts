import { createHash } from 'node:crypto';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { testDir, type TestDir } from '../../testing/fixtures';
import { createLibraryDraft } from './libraryDraft';

const text = (value: string) => new TextEncoder().encode(value);
const sha = (value: string) => createHash('sha256').update(value).digest('hex');

describe('library draft', () => {
  let dir: TestDir;
  let home: string;
  let root: string;
  const at = (...parts: string[]) => path.join(root, ...parts);

  beforeEach(async () => {
    dir = testDir();
    home = dir.path;
    root = path.join(home, '.abu');
    await mkdir(at('skills', 'notes'), { recursive: true });
    await writeFile(at('skills', 'notes', 'SKILL.md'), 'old');
  });
  afterEach(() => dir.remove());

  it('keeps a change in memory and reports the content it replaced', async () => {
    const draft = createLibraryDraft(home, null);
    await draft.writeFile(at('skills', 'notes', 'SKILL.md'), text('new'));

    expect(Buffer.from(await draft.readFile(at('skills', 'notes', 'SKILL.md'))).toString()).toBe('new');
    expect(await readFile(at('skills', 'notes', 'SKILL.md'), 'utf8')).toBe('old');
    expect(draft.changes()).toEqual([{ path: 'skills/notes/SKILL.md', expected: sha('old'), content: text('new') }]);
  });

  it('compares with the content of the first read, whatever another device wrote since', async () => {
    const draft = createLibraryDraft(home, null);
    await draft.readFile(at('skills', 'notes', 'SKILL.md'));
    await writeFile(at('skills', 'notes', 'SKILL.md'), 'from the computer');
    await draft.writeFile(at('skills', 'notes', 'SKILL.md'), text('new'));

    expect(draft.changes()[0].expected).toBe(sha('old'));
  });

  it('expects no file where a check found none', async () => {
    const draft = createLibraryDraft(home, null);
    expect(await draft.exists(at('agents', 'writer', 'AGENT.md'))).toBe(false);
    await mkdir(at('agents', 'writer'), { recursive: true });
    await writeFile(at('agents', 'writer', 'AGENT.md'), 'from the computer');
    await draft.writeFile(at('agents', 'writer', 'AGENT.md'), text('new'));

    expect(draft.changes()).toEqual([{ path: 'agents/writer/AGENT.md', expected: null, content: text('new') }]);
  });

  it('reports nothing for a file written and removed again, or written with the same content', async () => {
    const draft = createLibraryDraft(home, null);
    await draft.writeFile(at('skills', 'draft', 'SKILL.md'), text('x'));
    await draft.remove(at('skills', 'draft'), true);
    await draft.writeFile(at('skills', 'notes', 'SKILL.md'), text('old'));

    expect(draft.changes()).toEqual([]);
    expect(await draft.exists(at('skills', 'draft'))).toBe(false);
  });

  it('replaces a folder through the staging folder', async () => {
    await writeFile(at('skills', 'notes', 'extra.md'), 'extra');
    const draft = createLibraryDraft(home, null);
    await draft.mkdir(at('skill-staging', 'notes.1'), true);
    await draft.writeFile(at('skill-staging', 'notes.1', 'SKILL.md'), text('new'));
    await draft.rename(at('skills', 'notes'), at('skill-staging', '__backup__notes.1'));
    await draft.rename(at('skill-staging', 'notes.1'), at('skills', 'notes'));
    await draft.remove(at('skill-staging', '__backup__notes.1'), true);

    expect((await draft.readDir(at('skills', 'notes'))).map(entry => entry.name)).toEqual(['SKILL.md']);
    expect(draft.changes()).toEqual([
      { path: 'skills/notes/SKILL.md', expected: sha('old'), content: text('new') },
      { path: 'skills/notes/extra.md', expected: sha('extra'), content: null },
    ]);
  });

  it('refuses to make a folder that is there, and takes an empty one left on disk for none', async () => {
    await mkdir(at('skills', 'removed', 'scripts'), { recursive: true });
    const draft = createLibraryDraft(home, null);

    await expect(draft.mkdir(at('skills', 'notes'))).rejects.toMatchObject({ code: 'EEXIST' });
    await draft.mkdir(at('skills', 'removed'));
    expect(await draft.exists(at('skills', 'removed'))).toBe(true);
  });

  it('holds the skills of its own project only', async () => {
    const draft = createLibraryDraft(home, 'p2_mine');

    expect(draft.holds(at('projects', 'p2_mine', 'skills', 'a', 'SKILL.md'))).toBe(true);
    for (const outside of [
      at('projects', 'p2_other', 'skills', 'a', 'SKILL.md'), at('memory', 'a.md'), at('ABU.md'), at('skills-old', 'a'),
      path.join(home, 'SOUL.md'), at('skills', '..', '..', 'x'),
    ]) {
      expect(draft.holds(outside)).toBe(false);
      await expect(draft.writeFile(outside, text('x'))).rejects.toThrow('cannot write here');
    }
    await expect(draft.writeFile(at('skills', 'a', 'NUL'), text('x'))).rejects.toThrow('cannot write here');
  });

  it('follows no link', async () => {
    await mkdir(path.join(home, 'outside'));
    await writeFile(path.join(home, 'outside', 'SKILL.md'), 'secret');
    await symlink(path.join(home, 'outside'), at('skills', 'linked'));
    const draft = createLibraryDraft(home, null);

    await expect(draft.readFile(at('skills', 'linked', 'SKILL.md'))).rejects.toThrow('symbolic links');
    await expect(draft.writeFile(at('skills', 'linked', 'SKILL.md'), text('x'))).rejects.toThrow('symbolic links');
    await expect(draft.rename(at('skills', 'linked'), at('skills', 'moved'))).rejects.toMatchObject({ code: 'EINVAL' });
  });
});

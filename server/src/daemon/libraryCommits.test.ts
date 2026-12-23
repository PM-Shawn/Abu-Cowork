import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TransferRegistry } from '../link/transfers';
import { testStore } from '../testing/fixtures';
import type { DaemonParams } from '../worker/daemonChannel';
import { createLibrary } from './library';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
type Changes = DaemonParams<'library.commit'>['changes'];

describe('library commits', () => {
  let fixture: ReturnType<typeof testStore>;
  let library: ReturnType<typeof createLibrary>;
  let published: string[];
  const at = (path: string) => join(fixture.store.dataDir, 'home', '.abu', path);
  const read = (path: string) => readFileSync(at(path), 'utf8');
  const entry = (path: string) => fixture.store.db.prepare('SELECT sha256, deleted FROM library_entries WHERE path = ?').get(path);

  function put(path: string, text: string) {
    mkdirSync(dirname(at(path)), { recursive: true });
    writeFileSync(at(path), text);
  }
  function stage(text: string, runId = 'r') {
    const folder = join(fixture.store.dataDir, 'library-staging', runId);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, sha(text)), text);
    return { sha256: sha(text), size: Buffer.byteLength(text) };
  }
  function commit(changes: Changes, { toolUseId = 'call', runId = 'r', projectKey = null as string | null, result = 'saved' } = {}) {
    return library.commitFiles({ runId, conversationId: 'c', projectKey }, { toolUseId, inputDigest: sha('input'), result, changes });
  }
  function open() {
    library = createLibrary(fixture.store, new TransferRegistry(fixture.clock), type => { published.push(type); return undefined as never; });
  }

  beforeEach(() => {
    fixture = testStore();
    published = [];
    fixture.store.db.exec(`INSERT INTO conversations (id, title, location, location_epoch, workspace_kind, permission_mode, model, status, created_at, updated_at)
      VALUES ('c', 't', 'cloud', 1, 'empty', 'standard', '{}', 'running', 1, 1)`);
    for (const id of ['r', 'r2']) fixture.store.db.exec(`INSERT INTO runs(id,conversation_id,source,state) VALUES('${id}','c','user','finished')`);
    open();
  });
  afterEach(() => fixture.dispose());

  it('writes every file, records it for the other devices and tells them', () => {
    put('skills/notes/SKILL.md', 'old');
    put('skills/notes/extra.md', 'extra');

    expect(commit([
      { path: 'skills/notes/SKILL.md', expected: sha('old'), staged: stage('new') },
      { path: 'skills/notes/.history/index.jsonl', expected: null, staged: stage('{}') },
      { path: 'skills/notes/extra.md', expected: sha('extra'), staged: null },
    ])).toEqual({ committed: true });

    expect(read('skills/notes/SKILL.md')).toBe('new');
    expect(read('skills/notes/.history/index.jsonl')).toBe('{}');
    expect(existsSync(at('skills/notes/extra.md'))).toBe(false);
    expect(entry('skills/notes/SKILL.md')).toEqual({ sha256: sha('new'), deleted: 0 });
    expect(entry('skills/notes/extra.md')).toEqual({ sha256: null, deleted: 1 });
    expect(published).toContain('library.changed');
    expect(existsSync(join(fixture.store.dataDir, 'library-staging', 'r'))).toBe(false);
  });

  it('writes nothing when one file is no longer what the tool read', () => {
    put('skills/notes/SKILL.md', 'from the computer');

    expect(commit([
      { path: 'skills/other/SKILL.md', expected: null, staged: stage('other') },
      { path: 'skills/notes/SKILL.md', expected: sha('old'), staged: stage('new') },
    ])).toEqual({ committed: false });

    expect(read('skills/notes/SKILL.md')).toBe('from the computer');
    expect(existsSync(at('skills/other'))).toBe(false);
    expect(library.commitResult('r', { toolUseId: 'call', inputDigest: sha('input') })).toBeNull();
  });

  it('leaves no folder behind a deleted skill, and keeps the folder of all skills', () => {
    put('skills/notes/references/a.md', 'a');

    commit([{ path: 'skills/notes/references/a.md', expected: sha('a'), staged: null }]);

    expect(existsSync(at('skills/notes'))).toBe(false);
    expect(existsSync(at('skills'))).toBe(true);
  });

  it('gives a step that runs again the result it had and writes nothing again', () => {
    commit([{ path: 'agents/writer/AGENT.md', expected: null, staged: stage('new') }], { result: 'first' });
    put('agents/writer/AGENT.md', 'edited since');

    expect(library.commitResult('r', { toolUseId: 'call', inputDigest: sha('input') })).toEqual({ result: 'first' });
    expect(commit([{ path: 'agents/writer/AGENT.md', expected: null, staged: stage('new') }], { result: 'second' })).toEqual({ committed: true });
    expect(read('agents/writer/AGENT.md')).toBe('edited since');
    expect(() => library.commitResult('r', { toolUseId: 'call', inputDigest: sha('other input') })).toThrow('belongs to another step');
    expect(() => library.commitResult('r2', { toolUseId: 'call', inputDigest: sha('input') })).toThrow('belongs to another step');
  });

  it('finishes at the next start what a stopped daemon began, and leaves a file changed since alone', async () => {
    const changes = [
      { path: 'skills/a/SKILL.md', before: null, after: stage('a').sha256, size: 1 },
      { path: 'skills/b/SKILL.md', before: null, after: stage('b').sha256, size: 1 },
      { path: 'skills/c/SKILL.md', before: sha('c'), after: stage('d').sha256, size: 1 },
    ];
    put('skills/a/SKILL.md', 'a');
    put('skills/c/SKILL.md', 'edited since');
    stage('never asked for', 'r2');
    fixture.store.db.prepare(`INSERT INTO library_commits (tool_use_id, run_id, conversation_id, input_digest, changes, result, created_at)
      VALUES ('call', 'r', 'c', ?, ?, 'saved', 1)`).run(sha('input'), JSON.stringify(changes));

    open();
    await library.start();

    expect(read('skills/a/SKILL.md')).toBe('a');
    expect(read('skills/b/SKILL.md')).toBe('b');
    expect(read('skills/c/SKILL.md')).toBe('edited since');
    expect(entry('skills/b/SKILL.md')).toEqual({ sha256: sha('b'), deleted: 0 });
    expect(library.commitResult('r', { toolUseId: 'call', inputDigest: sha('input') })).toEqual({ result: 'saved' });
    expect(existsSync(join(fixture.store.dataDir, 'library-staging'))).toBe(false);
  });

  it('refuses paths outside the skills, the experts and the personality of this conversation', () => {
    const write = (path: string, projectKey: string | null = null) => commit([{ path, expected: null, staged: stage('x') }], { projectKey, toolUseId: path });

    for (const path of ['memory/a.md', 'ABU.md', 'skills/a.md', 'skills', 'skills/../SOUL.md', 'skills/a/../../memory/b.md', 'skills/a//b',
      'skills/a/NUL', 'projects/p2_other/skills/a/SKILL.md', 'projects/p2_mine/memory/a.md', '/skills/a/SKILL.md']) {
      expect(() => write(path, 'p2_mine'), path).toThrow('Invalid library path');
    }
    expect(() => write('projects/p2_mine/skills/a/SKILL.md')).toThrow('Invalid library path');
    expect(write('projects/p2_mine/skills/a/SKILL.md', 'p2_mine')).toEqual({ committed: true });
    expect(write('SOUL.md')).toEqual({ committed: true });
  });

  it('refuses two names for one file and a path through a link', () => {
    expect(() => commit([
      { path: 'skills/a/SKILL.md', expected: null, staged: stage('x') },
      { path: 'skills/a/skill.md', expected: null, staged: stage('x') },
    ])).toThrow('Invalid library path');

    const outside = join(fixture.store.dataDir, 'outside');
    mkdirSync(outside);
    mkdirSync(at('skills'), { recursive: true });
    symlinkSync(outside, at('skills/linked'));
    expect(() => commit([{ path: 'skills/linked/SKILL.md', expected: null, staged: stage('x') }])).toThrow('symbolic links');
    expect(existsSync(join(outside, 'SKILL.md'))).toBe(false);
  });

  it('refuses contents that differ from what the step announced', () => {
    const staged = stage('real');
    writeFileSync(join(fixture.store.dataDir, 'library-staging', 'r', staged.sha256), 'fake');

    expect(() => commit([{ path: 'skills/a/SKILL.md', expected: null, staged }])).toThrow('Staged library file changed');
    expect(existsSync(at('skills/a/SKILL.md'))).toBe(false);
    // Nothing was accepted, so nothing is left to finish.
    expect(library.commitResult('r', { toolUseId: 'call', inputDigest: sha('input') })).toBeNull();
  });

  it('keeps the contents of an accepted write that is not finished when the run writes something else', async () => {
    fixture.store.db.prepare(`INSERT INTO library_commits (tool_use_id, run_id, conversation_id, input_digest, changes, result, created_at)
      VALUES ('first', 'r', 'c', ?, ?, 'saved', 1)`).run(sha('input'),
      JSON.stringify([{ path: 'skills/a/SKILL.md', before: null, after: stage('a').sha256, size: 1 }]));
    put('skills/b/SKILL.md', 'from the computer');

    expect(commit([{ path: 'skills/b/SKILL.md', expected: null, staged: stage('b') }])).toEqual({ committed: false });
    expect(commit([{ path: 'skills/c/SKILL.md', expected: null, staged: stage('c') }])).toEqual({ committed: true });
    open();
    await library.start();

    expect(read('skills/a/SKILL.md')).toBe('a');
    expect(existsSync(join(fixture.store.dataDir, 'library-staging'))).toBe(false);
  });
});

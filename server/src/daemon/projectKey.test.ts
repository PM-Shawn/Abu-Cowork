import { expect, it } from 'vitest';
import { libraryCategory } from '@abu/protocol/library-files';
import { resolveProjectKey } from '@/core/memdir/projectKey';
import { workerProject } from './projectKey';

it.each(['/work/docs', 'C:\\Work\\Docs'])('shares the desktop key for %s', origin_path => {
  const { projectKey } = workerProject({ workspace_kind: 'upload', origin_path, workspace_id: 'upload' });
  expect(projectKey).toBe(resolveProjectKey(origin_path));
  expect(libraryCategory(`projects/${projectKey}/memory/note.md`)).toBe('memory');
});

it('keeps cloud folders distinct and syncable', () => {
  const key = (workspace_id: string) => workerProject({ workspace_kind: 'cloudFolder', origin_path: null, workspace_id }).projectKey;
  expect(key('a-b')).not.toBe(key('a_b'));
  expect(key('a-b')).toContain('_');
  expect(libraryCategory(`projects/${key('a-b')}/memory/note.md`)).toBe('memory');
});

it.each(['empty', 'upload'])('uses global memory for %s without a folder', workspace_kind => {
  expect(workerProject({ workspace_kind, origin_path: null, workspace_id: null })).toEqual({});
});

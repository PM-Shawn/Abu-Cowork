/**
 * The folder the skills written in a conversation go to. On this computer it is
 * the project's own `~/.abu/projects/<key>/skills`. `scripts/build-worker.mjs`
 * puts `server/src/worker/hosts/workerSkillFolder.ts` in its place, where a
 * conversation can have no project.
 */

import { homeDir } from '@tauri-apps/api/path';
import type { SkillSource } from '@/types';
import { joinPath } from '@/utils/pathUtils';
import { prepareProject, deleteProjectEntry } from '@/core/memdir/projectAccess';
import { projectKey } from '@/core/memdir/projectKey';
import { skillLoader } from './loader';

export interface SkillFolder {
  dir: string;
  /** What the loader calls a skill in `dir`. */
  source: Extract<SkillSource, 'workspace-auto' | 'user'>;
}

export async function skillFolder(workspacePath: string): Promise<SkillFolder> {
  const key = await prepareProject(workspacePath);
  return { dir: joinPath(await homeDir(), '.abu/projects', key, 'skills'), source: 'workspace-auto' };
}

/** Fails when the skills in the loader are those of another project than `workspacePath`. */
export async function assertSkillsOfWorkspace(workspacePath: string, forDeletion: boolean): Promise<void> {
  const key = await prepareProject(workspacePath, forDeletion);
  const loaded = skillLoader.getCurrentWorkspace();
  if (loaded && projectKey(loaded) !== key) throw new Error('Workspace changed');
}

/** Delete `target`, a path inside the folder, or move it to the drafts' trash under the name `trash`. */
export async function removeSkillEntry(workspacePath: string, target: string, trash?: string): Promise<void> {
  await deleteProjectEntry(workspacePath, 'skills/' + target, trash);
}

/** Read the skills of the workspace again. */
export async function rescanSkills(workspacePath: string): Promise<void> {
  await skillLoader.discoverSkills(workspacePath);
}

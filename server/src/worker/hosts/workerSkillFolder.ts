/**
 * Where a cloud task writes skills: the project of its conversation, else the
 * person's own skills, which every task uses. Takes the place of
 * `src/core/skill/skillFolder.ts` in the worker.
 */

import path from 'node:path';
import type { SkillFolder } from '@/core/skill/skillFolder';
import { skillLoader } from '@/core/skill/loader';
import { currentRuntimeHost } from '../../../../sidecar/src/runtimeHostContext';
import { currentLibraryDraft } from './libraryDraft';

function host() {
  const current = currentRuntimeHost();
  if (!current) throw new Error('Skill access requires an active worker');
  return current;
}

export async function skillFolder(_workspacePath: string): Promise<SkillFolder> {
  const { directories, memoryProjectKey } = host();
  const root = path.join(directories.homeDir, '.abu');
  return memoryProjectKey
    ? { dir: path.join(root, 'projects', memoryProjectKey, 'skills'), source: 'workspace-auto' }
    : { dir: path.join(root, 'skills'), source: 'user' };
}

export async function assertSkillsOfWorkspace(workspacePath: string, _forDeletion: boolean): Promise<void> {
  if (skillLoader.getCurrentWorkspace() !== workspacePath) throw new Error('Workspace changed');
}

export async function removeSkillEntry(workspacePath: string, target: string, trash?: string): Promise<void> {
  const draft = currentLibraryDraft();
  if (!draft) throw new Error('Skills are deleted by a tool that writes to the library');
  const { dir } = await skillFolder(workspacePath);
  const entry = path.join(dir, target);
  if (!trash) {
    await draft.remove(entry, true);
    return;
  }
  const trashRoot = path.join(dir, 'drafts', '.trash');
  await draft.mkdir(trashRoot, true);
  await draft.rename(entry, path.join(trashRoot, trash));
}

export async function rescanSkills(workspacePath: string): Promise<void> {
  await skillLoader.discoverWorkspaceSkills(workspacePath, host().memoryProjectKey ?? undefined);
}

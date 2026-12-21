import { invoke } from '@tauri-apps/api/core';
import { projectKey } from './projectKey';
import type { MemoryConfirmation } from './types';

let startup = Promise.resolve();
let afterPrepare: ((workspacePath: string) => Promise<void>) | undefined;
let afterPrivate: ((workspacePath: string | null, filename: string) => void) | undefined;

export function setProjectStartup(start: Promise<void>, update: (workspacePath: string) => Promise<void>,
  retire: (workspacePath: string | null, filename: string) => void) {
  startup = start;
  afterPrepare = update;
  afterPrivate = retire;
}

export async function markPrivate(workspacePath: string | null, filename: string, originalHash: string, replacement?: string) {
  const result = await invoke<string | undefined>('project_private', { workspacePath, filename, originalHash, replacement });
  afterPrivate?.(workspacePath, filename);
  return result;
}

export function waitForProjectStartup() {
  return startup;
}

/** Wait for assignment before persisting a workspace, even when its data stays unavailable. */
export async function registerProject(workspacePath: string): Promise<void> {
  await invoke('project_prepare', { workspacePath, register: true });
  await afterPrepare?.(workspacePath);
}

export async function prepareProject(workspacePath: string, forDeletion = false): Promise<string> {
  await invoke('project_prepare', forDeletion ? { workspacePath, forDeletion } : { workspacePath });
  await afterPrepare?.(workspacePath);
  return projectKey(workspacePath);
}

/** Only settings and the sensitive memory audit may inspect a failed migration. */
export async function inspectProject(workspacePath: string): Promise<string> {
  const source = await invoke<string | undefined>('project_prepare', { workspacePath, inspect: true });
  if (!source) await afterPrepare?.(workspacePath);
  return source ?? projectKey(workspacePath);
}

export function deleteProjectEntry(workspacePath: string | null, target: string, trash?: string,
  options?: { automatic?: boolean; confirmed?: MemoryConfirmation[] }): Promise<number> {
  return invoke('project_delete', { workspacePath, target, ...(trash ? { trash } : {}), ...options });
}

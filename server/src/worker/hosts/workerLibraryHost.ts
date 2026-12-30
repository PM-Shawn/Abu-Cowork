/**
 * Takes the place of `src/core/tools/helpers/libraryHost.ts` in the worker. The
 * lists of skills and experts are read again once the daemon has the changes
 * (`workerLibraryTools.ts`), and a computer learns of them when it syncs.
 */

import type { ProactivityLevel } from '@/core/agent/prompts/skillsGuidance';
import { ENV_WORKSPACE } from './envFiles';

export function currentWorkspacePath(): string | null {
  return ENV_WORKSPACE;
}

export async function refreshLibrary(): Promise<void> {}

export async function refreshDrafts(): Promise<void> {}

export async function announceDraft(_name: string, _proactivity: ProactivityLevel): Promise<void> {}

/** The daemon records it with the personality it writes. */
export function markSoulInitialized(): void {}

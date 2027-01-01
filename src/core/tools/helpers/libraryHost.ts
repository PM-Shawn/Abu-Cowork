/**
 * What the tools that write skills, experts and the personality tell the rest of
 * the app. `scripts/build-worker.mjs` puts
 * `server/src/worker/hosts/workerLibraryHost.ts` in its place.
 */

import type { ProactivityLevel } from '@/core/agent/prompts/skillsGuidance';
import { useSettingsStore } from '@/stores/settingsStore';
import { useWorkspaceStore } from '@/stores/workspaceStore';

export function currentWorkspacePath(): string | null {
  return useWorkspaceStore.getState().currentPath;
}

/** Skills or experts changed: read them again, for the pages that list them as well. */
export async function refreshLibrary(): Promise<void> {
  const { useDiscoveryStore } = await import('@/stores/discoveryStore');
  await useDiscoveryStore.getState().refresh();
}

export async function refreshDrafts(): Promise<void> {
  const { useSkillDraftsStore } = await import('@/stores/skillDraftsStore');
  await useSkillDraftsStore.getState().refresh();
}

export async function announceDraft(name: string, proactivity: ProactivityLevel): Promise<void> {
  const { notifyDraftProposal } = await import('@/utils/notifications');
  await notifyDraftProposal(name, proactivity);
}

/** The first conversation no longer asks for a personality. */
export function markSoulInitialized(): void {
  useSettingsStore.getState().setSoulInitialized(true);
}

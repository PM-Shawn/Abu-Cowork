import { invoke } from '@tauri-apps/api/core';
import { useChatStore } from '@/stores/chatStore';
import { useProjectStore } from '@/stores/projectStore';
import { useScheduleStore } from '@/stores/scheduleStore';
import { useTriggerStore } from '@/stores/triggerStore';
import { useIMChannelStore } from '@/stores/imChannelStore';
import { useWorkspaceStore } from '@/stores/workspaceStore';
import { settingsHydrationEnded, useSettingsStore } from '@/stores/settingsStore';
import { projectKey } from './projectKey';
import { memoryHash } from './privateMemory';
import { setProjectStartup } from './projectAccess';
import type { PendingMemoryAudit } from './types';

interface Folder { workspacePath?: string | null }
interface ProjectSources {
  conversationIndex: Record<string, Folder>;
  projects: Record<string, Folder>;
  tasks: Record<string, Folder>;
  triggers: Record<string, { action: Folder; source: { type: string; path?: string } }>;
  channels: Record<string, { workspacePaths: string[] }>;
  recentPaths: string[];
}

export function collectProjectPaths(sources: ProjectSources): string[] {
  const paths = new Set<string>();
  for (const group of [sources.conversationIndex, sources.projects, sources.tasks]) {
    for (const entry of Object.values(group)) if (entry.workspacePath) paths.add(entry.workspacePath);
  }
  for (const { action, source } of Object.values(sources.triggers)) {
    const folder = action.workspacePath || (source.type === 'file' && source.path);
    if (folder) paths.add(folder);
  }
  for (const channel of Object.values(sources.channels)) {
    for (const folder of channel.workspacePaths) paths.add(folder);
  }
  for (const folder of sources.recentPaths) paths.add(folder);
  return [...paths];
}

async function updatePending(workspacePath?: string) {
  const { pendingMemoryAudit: entries, saveMemoryAudit } = useSettingsStore.getState();
  if (!entries.length) return;
  if (workspacePath && !entries.some(item => item.beforeMigration && item.workspacePath
    && projectKey(item.workspacePath) === projectKey(workspacePath))) return;
  const [pending] = await Promise.allSettled([invoke<PendingMemoryAudit[]>('project_audit', { entries })]);
  if (pending.status === 'rejected') {
    console.error('[projects] Pending memory audit could not be updated');
    return;
  }
  if (entries === useSettingsStore.getState().pendingMemoryAudit) saveMemoryAudit(pending.value);
}

/** The folders every source names, or null when one of the sources could not be read. */
function readProjectPaths(): string[] | null {
  const stores = [useChatStore, useProjectStore, useScheduleStore,
    useTriggerStore, useIMChannelStore, useWorkspaceStore, useSettingsStore];
  if (!stores.every(store => store.persist?.hasHydrated())) return null;
  try {
    return collectProjectPaths({
      conversationIndex: useChatStore.getState().conversationIndex,
      projects: useProjectStore.getState().projects,
      tasks: useScheduleStore.getState().tasks,
      triggers: useTriggerStore.getState().triggers,
      channels: useIMChannelStore.getState().channels,
      recentPaths: useWorkspaceStore.getState().recentPaths,
    });
  } catch {
    console.error('[projects] Failed to read workspace sources');
    return null;
  }
}

export function startProjectMigration(): Promise<void> {
  const startup = (async () => {
    // Only the settings can still be hydrating here; the other stores read localStorage synchronously.
    if (!useSettingsStore.persist?.hasHydrated()) await settingsHydrationEnded();
    await invoke('project_start', { paths: readProjectPaths() });
    await updatePending();
  })();
  setProjectStartup(startup, updatePending, (ws, filename) => {
    const { pendingMemoryAudit: entries, saveMemoryAudit } = useSettingsStore.getState();
    if (!entries.length) return;
    const hash = memoryHash(filename);
    const pending = entries.filter(item => item.beforeMigration || item.filenameHash !== hash
      || (item.workspacePath && projectKey(item.workspacePath)) !== (ws && projectKey(ws)));
    if (pending.length !== entries.length) saveMemoryAudit(pending);
  });
  return startup;
}

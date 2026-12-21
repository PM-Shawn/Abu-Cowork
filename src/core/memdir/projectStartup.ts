import { invoke } from '@tauri-apps/api/core';
import { useChatStore } from '@/stores/chatStore';
import { useProjectStore } from '@/stores/projectStore';
import { useScheduleStore } from '@/stores/scheduleStore';
import { useTriggerStore } from '@/stores/triggerStore';
import { useIMChannelStore } from '@/stores/imChannelStore';
import { useWorkspaceStore } from '@/stores/workspaceStore';
import { useSettingsStore } from '@/stores/settingsStore';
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

export function startProjectMigration(): Promise<void> {
  // These stores use synchronous localStorage. A failed hydration leaves hasHydrated false.
  const stores = [useChatStore, useProjectStore, useScheduleStore,
    useTriggerStore, useIMChannelStore, useWorkspaceStore, useSettingsStore];
  let paths: string[] | null = null;
  if (stores.every(store => store.persist?.hasHydrated())) {
    try {
      paths = collectProjectPaths({
        conversationIndex: useChatStore.getState().conversationIndex,
        projects: useProjectStore.getState().projects,
        tasks: useScheduleStore.getState().tasks,
        triggers: useTriggerStore.getState().triggers,
        channels: useIMChannelStore.getState().channels,
        recentPaths: useWorkspaceStore.getState().recentPaths,
      });
    } catch {
      console.error('[projects] Failed to read workspace sources');
    }
  }
  const startup = (async () => {
    await invoke('project_start', { paths });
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

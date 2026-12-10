import { skillLoader } from '../skill/loader';
import { agentRegistry } from './registry';
import { getSettingsReader } from './ports/settingsReader';
import { getConversationReader } from './ports/conversationReader';
import { getWorkspaceReader } from './ports/workspaceReader';
import { getChatDelta } from './ports/chatDelta';
import { useSettingsStore } from '@/stores/settingsStore';
import { loadSoul } from './soulConfig';
import { loadAllRules } from './projectRules';
import { loadMemoryIndex } from '../memdir/scan';
import { getSessionOutputDir } from '../session/sessionDir';
import { prepareSuggestedWorkspace } from './defaultWorkspace';
import { resolveTeamRouteContextAsync } from '../team/teamRouteResolver';
import { isWindows } from '@/utils/platform';
import { hasElectronCommandHost } from '@/utils/electronHost';
import { mcpManager } from '../mcp/client';
import { isLabsFlagOn } from '../labs/resolve';
import { getLocale } from '@/i18n';
import type { OrchestrationResources } from './orchestrationResources';

export const desktopOrchestrationResources: OrchestrationResources = {
  skills: {
    getSkill: name => skillLoader.getSkill(name),
    getAvailableSkills: () => skillLoader.getAvailableSkills(),
    refreshSkill: name => skillLoader.refreshSkill(name),
    loadSkill: name => skillLoader.loadSkill(name),
    listSupportingFiles: name => skillLoader.listSupportingFiles(name),
  },
  agents: {
    getAgent: name => agentRegistry.getAgent(name),
    getAvailableAgents: () => agentRegistry.getAvailableAgents(),
  },
  settingsReader: { getSnapshot: () => getSettingsReader().getSnapshot() },
  conversationReader: { getConversation: id => getConversationReader().getConversation(id) },
  workspaceReader: { getCurrentPath: () => getWorkspaceReader().getCurrentPath() },
  chatDelta: { setPendingProposalSignal: (id, signal) => getChatDelta().setPendingProposalSignal(id, signal) },
  getConversations: async () => {
    const { useChatStore } = await import('@/stores/chatStore');
    return Object.values(useChatStore.getState().conversations);
  },
  setSoulInitialized: value => useSettingsStore.getState().setSoulInitialized(value),
  loadSoul: () => loadSoul(),
  loadAllRules: workspace => loadAllRules(workspace),
  loadMemoryIndex: workspace => loadMemoryIndex(workspace),
  getSessionOutputDir: id => getSessionOutputDir(id),
  prepareSuggestedWorkspace: id => prepareSuggestedWorkspace(id),
  resolveTeamRouteContext: teamId => resolveTeamRouteContextAsync(teamId),
  isWindows: () => isWindows(),
  hasElectronCommandHost: () => hasElectronCommandHost(),
  isMcpConnected: name => mcpManager.isConnected(name),
  hasEmbeddedPython: async () => {
    const { hasEmbeddedPython } = await import('@/utils/pythonRuntime');
    return hasEmbeddedPython();
  },
  supportsMediaOut: async platform => {
    const { getAdapter } = await import('../im/adapters/registry');
    return getAdapter(platform)?.config.supportsMediaOut === true;
  },
  isLabsFlagOn: id => isLabsFlagOn(id),
  getLocale: () => getLocale(),
  now: () => new Date(),
};

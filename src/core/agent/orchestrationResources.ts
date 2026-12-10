import type { Conversation, ToolExecutionContext } from '@/types';
import type { SupportedLocale } from '@/i18n/types';
import type { SkillLoader } from '../skill/loader';
import type { AgentRegistry } from './registry';
import type { SettingsReader } from './ports/settingsReaderTypes';
import type { ConversationReader } from './ports/conversationReader';
import type { WorkspaceReader } from './ports/workspaceReader';
import type { ChatDelta } from './ports/chatDelta';
import type { TeamRouteContext } from '../team/leaderRoute';

export interface OrchestrationCapabilities {
  toolNames: ReadonlySet<string>;
  directDelegation: boolean;
  skillsDir: string;
  agentsDir: string;
}

export interface OrchestrationResources {
  skills: Pick<SkillLoader, 'getSkill' | 'getAvailableSkills' | 'refreshSkill' | 'loadSkill' | 'listSupportingFiles'> & { fileReferenceRoot?: string };
  agents: Pick<AgentRegistry, 'getAgent' | 'getAvailableAgents'>;
  settingsReader: SettingsReader;
  conversationReader: Pick<ConversationReader, 'getConversation'>;
  workspaceReader: WorkspaceReader;
  chatDelta: Pick<ChatDelta, 'setPendingProposalSignal'>;
  getConversations(): Promise<readonly Readonly<Conversation>[]>;
  setSoulInitialized(value: boolean): void | Promise<void>;
  loadSoul(): Promise<string>;
  loadAllRules(workspacePath: string | null): Promise<string>;
  loadMemoryIndex(workspacePath?: string | null): Promise<string>;
  getSessionOutputDir(conversationId: string): Promise<string | null>;
  prepareSuggestedWorkspace(conversationId: string): Promise<string | null>;
  resolveTeamRouteContext(teamId: string | undefined, signal?: AbortSignal): Promise<TeamRouteContext | null>;
  isWindows(): boolean;
  hasElectronCommandHost(): boolean;
  isMcpConnected(serverName: string): boolean;
  hasEmbeddedPython(): Promise<boolean>;
  supportsMediaOut(platform: string): Promise<boolean>;
  isLabsFlagOn(flagId: string): boolean;
  getLocale(): SupportedLocale;
  now(): Date;
  /** A restricted execution host declares its complete tool surface. */
  getCapabilities?(context?: ToolExecutionContext): OrchestrationCapabilities;
  strictResourceReads?: boolean;
}

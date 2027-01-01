/**
 * Shared input preparation over host-provided resources. Desktop and Node
 * hosts resolve the route, refresh skills and build the same prompt sections.
 * Model selection uses the conversation's entry snapshot. Token-estimator
 * calibration remains owned by the agent loop.
 */
import type { ToolExecutionContext } from '../../types';
import { applyTeamLeaderRoute } from '../team/leaderRoute';
import type { RouteResult, IMContext, createOrchestrator } from './orchestratorCore';
import type { OrchestrationResources } from './orchestrationResources';
import type { PromptSection } from '../llm/promptSections';
import { buildActiveSkillsSection } from '../skill/activeSkillInstructions';
import { resolvePreloadedSkills } from './prompts/preloadedSkills';
import { resolveEntryModel } from './resolveEntryModel';
import { resolveAgentModelCapabilities } from '../llm/modelCapabilities';
import { resolveModelProfile } from '../llm/modelProfile';
import { getCapabilityPrompt } from './prompts/capabilityPrompt';
import type { SettingsReader } from './ports/settingsReaderTypes';
import type { RuntimeModelIdentity } from './runtimeModelIdentity';

export interface PrecomputedOrchestration {
  route: RouteResult;
  systemPromptSections: PromptSection[];
}

/**
 * How long a run waits for a running skill scan. A scan normally ends well
 * under a second; past this bound the run uses the last complete published
 * catalog, which is the best the code before the wait could do.
 */
export const SKILL_SCAN_WAIT_MS = 10_000;

/**
 * `entry.settingsForModel` is the loop's OWN already-resolved
 * per-conversation-pinned-model overlay. Accepting it as a param (rather than
 * re-deriving it from a fresh
 * conversation read) avoids duplicating the model-pin derivation logic
 * (`pinnedConv?.model ?? indexEntry?.model ?? settings.activeModel`) a
 * second time — "keep the signature small and derive internally what you
 * can" from the card, applied by NOT re-deriving what the caller already
 * computed one statement earlier.
 */
export function createEntryOrchestration(
  resources: OrchestrationResources,
  orchestrator: Pick<ReturnType<typeof createOrchestrator>, 'routeInput' | 'buildSystemPromptSections'>,
) {
return async function precomputeOrchestration(
  conversationId: string,
  userMessage: string,
  imContext: IMContext | undefined,
  entry: { settingsForModel: ReturnType<SettingsReader['getSnapshot']>; purpose?: 'run' | 'compaction'; modelIdentity?: RuntimeModelIdentity },
  abortSignal?: AbortSignal,
  toolContext?: ToolExecutionContext,
): Promise<PrecomputedOrchestration> {
  // The skill catalog is filled by discovery scans that run on their own (boot,
  // workspace switch). Everything below reads it, so wait for a running scan
  // instead of building the first request from a catalog that is not there yet.
  // The wait is bounded and ends with the run's signal: a hung read inside a
  // scan must not hold every run before its first request. A scan publishes
  // atomically, so a run that stops waiting reads the last complete catalog.
  await resources.skills.ready({ signal: abortSignal, timeoutMs: SKILL_SCAN_WAIT_MS });

  // In-conversation team: a conversation pinned to a team runs its leader as
  // the root agent (general → agent route rewrite; prompt + roster are derived
  // from route.team by the orchestrator and the loop).
  abortSignal?.throwIfAborted();
  const team = await resources.resolveTeamRouteContext(resources.conversationReader.getConversation(conversationId)?.teamId, abortSignal);
  const route = applyTeamLeaderRoute(orchestrator.routeInput(userMessage), team);
  const capabilities = resources.getCapabilities?.(toolContext);
  if (route.type === 'delegate' && capabilities && !capabilities.directDelegation) {
    throw new Error('This runtime host does not provide direct agent delegation');
  }
  // Explicit /skill and @member routing keeps its meaning, but never drops
  // the pinned team's execution constraints.
  if (team) route.team = team;

  // Refresh skill content from disk to ensure latest version.
  if (route.type === 'skill' && route.skill?.filePath) {
    const fresh = await resources.skills.refreshSkill(route.skill.name);
    if (fresh) {
      route.skill = fresh;
      route.skillContent = fresh.content;
    }
  }

  // Resolve the delegate agent's `skills:` preload HERE, while we are still
  // shell-side: `agentLoop.ts`'s `@agent` route runs in the sidecar whenever
  // the main loop does, and the sidecar's skill loader has no index. The
  // route is what both venues receive (a sidecar-run loop gets this exact
  // object as `AgentLoopOptions.orchestration.route`), so it is the one place
  // that covers them together. Unresolvable names are named inside the
  // rendered section and warned about by the loop that receives it.
  const delegateAgent = route.type === 'delegate' ? route.delegateAgent : undefined;
  if (delegateAgent && (delegateAgent.skills?.length ?? 0) > 0) {
    route.delegatePreloadedSkills = (await resolvePreloadedSkills(delegateAgent, resources.skills)) ?? undefined;
  }

  // Pure duplicate of the loop's own effectiveModelId/entryModelDeclared
  // derivation — see this module's "Reordering note" above for why this
  // duplication is deliberate and bounded (setActiveModel itself is never
  // called here). P1-3B-3B: both this call site and the loop's own now go
  // through the SAME `resolveEntryModel` pure helper (single source for the
  // formula itself — only the `setActiveModel` side effect stays
  // uniquely in the loop), and the shell dispatcher's `buildAgentRunParams`
  // is a third caller of the same helper — see resolveEntryModel.ts's doc.
  const { effectiveModelId, provider, entryModelDeclared } = resolveEntryModel(route, entry.settingsForModel, entry.modelIdentity);
  // 系统说明按入口模型的电脑操控档位写（与 agentLoop 给工具上下文的档位同一算法）
  const computerUseTier = resolveAgentModelCapabilities({
    modelId: effectiveModelId,
    providerSource: provider?.source,
    declared: entryModelDeclared,
  }).computerUseTier;
  // The same record the loop resolves for the wire; here it picks the
  // family's prompt fragments.
  const entryProfile = resolveModelProfile({
    modelId: effectiveModelId,
    provider,
    declared: entryModelDeclared,
  });

  const systemPromptSections = await orchestrator.buildSystemPromptSections(
    route,
    getCapabilityPrompt({ supportsTools: entryModelDeclared?.supportsTools !== false, capabilities }),
    conversationId,
    imContext,
    0,
    { ...toolContext, abortSignal, computerUseTier },
    entryProfile,
    entry.purpose,
  );

  // Skills already active when the run starts (a project's default skills)
  // are rendered HERE, shell-side, for the same reason as the delegate
  // preload above: the loop may run in the sidecar, whose skill loader has no
  // index. A skill the model activates mid-run brings its instructions in the
  // `use_skill` tool result instead.
  const entryConversation = resources.conversationReader.getConversation(conversationId);
  const activeSkillsSection = await buildActiveSkillsSection(
    entryConversation?.activeSkills,
    entryConversation?.activeSkillArgs,
    conversationId,
    resources.skills,
  );
  if (activeSkillsSection) systemPromptSections.push(activeSkillsSection);

  abortSignal?.throwIfAborted();
  return { route, systemPromptSections };
};
}

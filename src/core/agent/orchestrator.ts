import { createOrchestrator } from './orchestratorCore';
import { desktopOrchestrationResources } from './desktopOrchestrationResources';

export type { RouteResult, IMContext } from './orchestratorCore';
export { formatAvailableAgentTools } from './orchestratorCore';

type Orchestrator = ReturnType<typeof createOrchestrator>;

// Built on first use: the desktop resources import the chat store, whose imports
// reach this module again before the resources have finished loading.
let desktopOrchestrator: Orchestrator | undefined;
const orchestrator = (): Orchestrator => (desktopOrchestrator ??= createOrchestrator(desktopOrchestrationResources));

export const routeInput: Orchestrator['routeInput'] = (...args) => orchestrator().routeInput(...args);
export const buildSystemPrompt: Orchestrator['buildSystemPrompt'] = (...args) => orchestrator().buildSystemPrompt(...args);
export const buildSystemPromptSections: Orchestrator['buildSystemPromptSections'] = (...args) =>
  orchestrator().buildSystemPromptSections(...args);

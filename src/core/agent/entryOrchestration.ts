import { createEntryOrchestration } from './entryOrchestrationCore';
import { desktopOrchestrationResources } from './desktopOrchestrationResources';
import { routeInput, buildSystemPromptSections } from './orchestrator';

export type { PrecomputedOrchestration } from './entryOrchestrationCore';
export { SKILL_SCAN_WAIT_MS } from './entryOrchestrationCore';

type PrecomputeOrchestration = ReturnType<typeof createEntryOrchestration>;

// Built on first use, for the same load-order reason as the desktop orchestrator.
let desktopPrecompute: PrecomputeOrchestration | undefined;

export const precomputeOrchestration: PrecomputeOrchestration = (...args) => (desktopPrecompute ??= createEntryOrchestration(
  desktopOrchestrationResources,
  { routeInput, buildSystemPromptSections },
))(...args);

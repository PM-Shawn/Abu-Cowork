import type { PlannedStep } from '@/types/execution';

const STATUSES: ReadonlySet<unknown> = new Set<PlannedStep['status']>(['pending', 'in_progress', 'completed']);

/** One step of a `report_plan` call. Models write a step as an object, or as its text alone. */
function planStep(raw: unknown, index: number): PlannedStep | null {
  const step = (typeof raw === 'string' ? { content: raw } : raw ?? {}) as { content?: unknown; status?: unknown; owner?: unknown };
  if (typeof step.content !== 'string' || !step.content.trim()) return null;
  const owner = typeof step.owner === 'string' ? step.owner.trim().slice(0, 80) : '';
  return {
    index, description: step.content,
    status: STATUSES.has(step.status) ? step.status as PlannedStep['status'] : 'pending',
    ...(owner ? { owner } : {}),
  };
}

/** The steps of a plan, or null when one of them has no text to show: what cannot be shown cannot be approved. */
export function readPlanSteps(steps: unknown): PlannedStep[] | null {
  if (steps === undefined || steps === null) return [];
  if (!Array.isArray(steps)) return null;
  const read = steps.map((step, index) => planStep(step, index + 1));
  return read.every(step => step !== null) ? read : null;
}

/** The steps of a saved call that have text, for display. */
export function shownPlanSteps(steps: unknown): PlannedStep[] {
  if (!Array.isArray(steps)) return [];
  return steps.map((step, index) => planStep(step, index + 1)).filter(step => step !== null)
    .map((step, index) => ({ ...step, index: index + 1 }));
}

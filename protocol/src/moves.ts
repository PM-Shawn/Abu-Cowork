import { z } from 'zod';
import { inputFact, inputHold, inputRecord } from './inputs.ts';
import { id, uint } from './methods/common.ts';

// The move of a conversation from the server to a computer. It starts with `handoff.toDevice.request`,
// whose `clientRequestId` names it from then on (`handoffId`), and ends once, whatever ends it.

/** Why a move ended that nobody took back: what a device did meanwhile, or a day without its completion. */
export const moveEndedBy = z.enum(['messageDecided', 'messageWithdrawn', 'stopped', 'continued', 'deleted', 'reclaimed', 'expired']);
export type MoveEndedBy = z.output<typeof moveEndedBy>;

const stage = {
  /** The error code of a `refused` or `failed` move. */
  moveCode: z.int().optional(),
  /** The package that is `ready`. */
  packageVersion: uint.optional(),
  endedBy: moveEndedBy.optional(),
  /** The name of the device whose request ended it, when that is another one than the computer it went to. */
  byDevice: z.string().min(1).optional(),
};

/** Where a move is, or how it ended. */
export const moveStage = z.strictObject({
  move: z.enum(['preparing', 'ready', 'completed', 'cancelled', 'superseded', 'failed', 'refused']), ...stage,
});
export type MoveStage = z.output<typeof moveStage>;

/** The answer to a completion that did not complete the move. */
export const unfinishedMoveStage = z.strictObject({
  state: z.enum(['preparing', 'ready', 'cancelled', 'superseded', 'failed', 'refused']), ...stage,
});

/**
 * The messages that go with a conversation. A position tells how the message stood before the move,
 * in the order of the queue; one a worker was given stands as `waiting`.
 */
export const movedInputs = z.strictObject({
  hold: inputHold,
  records: z.array(inputRecord),
  positions: z.array(z.strictObject({
    messageId: id, state: z.enum(['queued', 'waiting']), position: uint, seenFact: inputFact.exclude(['never']).optional(),
  })),
});
export type MovedInputs = z.output<typeof movedInputs>;

function sortedKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortedKeys);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([key, held]) => [key, sortedKeys(held)]));
}

/** The text both sides take the SHA-256 of for `packageSha256`: what the package holds, whatever the order of its keys. */
export function packageDigestSource(content: Record<string, unknown>): string {
  return JSON.stringify(sortedKeys(content));
}

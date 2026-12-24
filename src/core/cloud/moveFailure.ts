import { redactFailureText } from '@/core/diagnostic/scrub';
import type { CloudTeamRefusal } from './teamSync';

/** Why this computer refused a move of the conversation before asking the server. */
export type MoveRefusal = 'unavailable' | 'moving' | 'gone' | 'tooLarge' | 'queuedDeviceInput' | 'unsentMessages' | 'teamLeaderNotHere' | CloudTeamRefusal;

/** A move of a conversation between this computer and the cloud that this computer refused. */
export class MoveRefusedError extends Error {
  readonly reason: MoveRefusal;

  constructor(reason: MoveRefusal, message: string) {
    super(message);
    this.name = 'MoveRefusedError';
    this.reason = reason;
  }
}

/** The folder of a conversation moving to the cloud does not fit in the server's free space. */
export class MoveNoSpaceError extends Error {
  readonly neededBytes: number;
  readonly freeBytes: number;

  constructor(neededBytes: number, freeBytes: number) {
    super(`The folder needs ${neededBytes} bytes and the server has ${freeBytes} free`);
    this.name = 'MoveNoSpaceError';
    this.neededBytes = neededBytes;
    this.freeBytes = freeBytes;
  }
}

/** The cause of a move that did not happen, as the code or the server gave it, for the console only. */
export function logMoveFailure(cause: unknown): void {
  const text = cause instanceof Error ? `${cause.name}: ${cause.message}` : String(cause);
  console.warn('[cloud] A move of a conversation did not happen:', redactFailureText(text));
}

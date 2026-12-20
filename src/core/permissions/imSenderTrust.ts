/**
 * What a tool may open for the sender of an IM message.
 *
 * A new IM channel has an empty allowlist, and an empty allowlist lets anyone
 * who can reach the bot use it (`core/im/authGate.ts`). The machine owner's past
 * conversations are therefore opened only for a sender the owner has put in a
 * non-empty allowlist, the same mark `full` capability requires.
 */
import type { ToolExecutionContext } from '../../types';
import type { IMContext } from '../agent/orchestrator';

/**
 * The tool-context value for a run's IM context: `true` or `false` for an IM
 * run (absent on the IM context counts as false), `undefined` for a run that
 * has no IM context.
 */
export function imSenderInAllowlistOf(imContext: IMContext | undefined): boolean | undefined {
  return imContext ? imContext.senderInAllowlist === true : undefined;
}

/**
 * Whether this tool call may search the text of past conversations and read
 * them. A run that a chat message did not start (desktop, scheduled, a trigger
 * with a file, http or cron source) is not restricted. An IM run is told by the
 * marks the shell puts on every one of them (the reply target, the `im`
 * permission ceiling), not by the allowlist field itself, so a context that
 * lost the field is refused. A trigger whose source is an IM channel is started
 * by a chat message too (its ceiling says so; the desktop's test button runs it
 * the same way, with a sample message) and carries no allowlist mark, so it is
 * refused the same way, whoever sent the message.
 */
export function mayOpenPastConversations(context: ToolExecutionContext | undefined): boolean {
  const imRun = context?.imReplyTarget !== undefined
    || context?.runPermissionCeiling?.source === 'im'
    || context?.runPermissionCeiling?.eventSource === 'im'
    || context?.imSenderInAllowlist !== undefined;
  return !imRun || context?.imSenderInAllowlist === true;
}

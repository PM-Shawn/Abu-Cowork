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
 * them. A run that did not come from an IM channel (desktop, scheduled,
 * trigger) is not restricted. An IM run is told by the marks the shell puts on
 * every one of them (the reply target, the `im` permission ceiling), not by the
 * allowlist field itself, so a context that lost the field is refused.
 */
export function mayOpenPastConversations(context: ToolExecutionContext | undefined): boolean {
  const imRun = context?.imReplyTarget !== undefined
    || context?.runPermissionCeiling?.source === 'im'
    || context?.imSenderInAllowlist !== undefined;
  return !imRun || context?.imSenderInAllowlist === true;
}

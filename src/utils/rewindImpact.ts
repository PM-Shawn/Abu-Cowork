import type { Message } from '@/types';

/**
 * Rewind entry points (edit-resend, regenerate, run-retry, loop-level retry)
 * all funnel into `chatStore.deleteMessagesFrom`, which truncates a
 * conversation's messages from a given point onward — durably discarding
 * everything after it (see plan stage 3). When the turn being redone is the
 * conversation's last turn, that's a no-op loss (nothing after it). When it
 * is NOT the last turn, any later turns are silently and permanently deleted.
 *
 * This computes whether such later turns exist, so callers can gate the
 * destructive rewind behind a confirmation dialog — and how many turns would
 * be lost, for the dialog copy.
 *
 * @param messages - the full conversation's messages, in order.
 * @param loopId - the loopId of the turn being redone. Messages sharing a
 *   loopId are contiguous (agentLoop appends in order; a new loop starts with
 *   a new user message), so the redone turn's last message is the last one
 *   in `messages` sharing this id.
 * @param fallbackMessageId - message id to anchor on when `loopId` is absent
 *   (legacy transcripts predating loopId, or a message that never got one).
 */
export function computeRewindImpact(
  messages: Message[],
  loopId: string | undefined,
  fallbackMessageId: string,
): { hasLaterTurns: boolean; laterTurnsCount: number } {
  let lastIdx = -1;
  if (loopId) {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].loopId === loopId) {
        lastIdx = i;
        break;
      }
    }
  }
  if (lastIdx === -1) {
    lastIdx = messages.findIndex((m) => m.id === fallbackMessageId);
  }
  if (lastIdx === -1 || lastIdx >= messages.length - 1) {
    return { hasLaterTurns: false, laterTurnsCount: 0 };
  }

  // Count distinct turns after the cut point. A "turn" is a group of messages
  // sharing a loopId; messages without one (legacy) each count as their own
  // turn. Using distinct loopIds (rather than counting user messages) keeps
  // this robust even if a trailing turn's user message was itself removed by
  // an earlier edit, and guarantees a non-zero count whenever later messages
  // exist — cheap to compute, no additional lookups needed.
  const laterLoopIds = new Set<string>();
  let anonymousCount = 0;
  for (const m of messages.slice(lastIdx + 1)) {
    if (m.loopId) laterLoopIds.add(m.loopId);
    else anonymousCount++;
  }

  return { hasLaterTurns: true, laterTurnsCount: laterLoopIds.size + anonymousCount };
}

/** A write-back of cloud results, as the conversation shows it: a turn of changes of its own. */
interface ShownWriteBack {
  loopId: string | null;
  runId?: string;
  runIds?: string[];
}

export interface RemovedChanges {
  /** The turns whose changes a redo takes back, write-backs among them, in the order in which they changed the files. */
  loopIds: string[];
  /** The write-backs among them that wrote results of turns that stay as well. */
  mixed: string[];
}

/** The runs whose results the write-back wrote; none when it names no run. */
function runsOf({ runId, runIds }: ShownWriteBack): string[] {
  if (runIds?.length) return runIds;
  return runId === undefined ? [] : [runId];
}

/** Whether the write-back leaves the conversation with the turns `removed`: all its runs are among them. */
export function leavesWith(removed: readonly string[], turn: ShownWriteBack): boolean {
  const runs = runsOf(turn);
  return runs.length > 0 && runs.every((id) => removed.includes(id));
}

/**
 * The turns `removed` with the write-backs that brought the results of cloud runs among them to
 * this computer: each follows the last of its runs.
 */
export function removedChanges(removed: readonly string[], writeBacks: readonly ShownWriteBack[]): RemovedChanges {
  const after = new Map<string, string[]>();
  const mixed: string[] = [];
  for (const turn of writeBacks) {
    const last = Math.max(-1, ...runsOf(turn).map((id) => removed.indexOf(id)));
    if (turn.loopId === null || last === -1) continue;
    after.set(removed[last], [...(after.get(removed[last]) ?? []), turn.loopId]);
    if (!leavesWith(removed, turn)) mixed.push(turn.loopId);
  }
  return { loopIds: removed.flatMap((id) => [id, ...(after.get(id) ?? [])]), mixed };
}

export interface RedoScope {
  /**
   * Turns from the cut onward that start at or after the cut, in conversation order. The first
   * is the turn being redone, unless that turn's loopId also appears before the cut: then it is
   * left out and the list holds the later turns only.
   */
  loopIds: string[];
  /** Turns after the redone one, the same count `computeRewindImpact` reports. */
  laterTurnsCount: number;
}

/**
 * The turns a redo deletes. `cutMessageId` is the message
 * `chatStore.deleteMessagesFrom` truncates from, so the turns listed here are
 * exactly the turns the conversation loses.
 *
 * A loopId that also appears before the cut keeps its earlier messages, so it
 * is left out. Messages without a loopId (legacy) have no undo record and are
 * skipped.
 */
export function redoScope(messages: Message[], cutMessageId: string): RedoScope {
  const cutIdx = messages.findIndex((m) => m.id === cutMessageId);
  if (cutIdx === -1) throw new Error('Redo cut message is not in the conversation');
  const cut = messages[cutIdx];

  const beforeCut = new Set<string>();
  for (const m of messages.slice(0, cutIdx)) {
    if (m.loopId) beforeCut.add(m.loopId);
  }
  const loopIds: string[] = [];
  for (const m of messages.slice(cutIdx)) {
    if (m.loopId && !beforeCut.has(m.loopId) && !loopIds.includes(m.loopId)) loopIds.push(m.loopId);
  }

  return { loopIds, laterTurnsCount: computeRewindImpact(messages, cut.loopId, cut.id).laterTurnsCount };
}

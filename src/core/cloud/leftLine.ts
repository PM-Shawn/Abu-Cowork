/**
 * What this computer still has of server data it is no longer connected to: after a restored
 * backup, a new pairing, or without a server at all. Nobody answers its requests any more, so their
 * records are closed here, and each message among them, like each one that waits here for that
 * server, waits for the person: in its conversation while this computer writes it, else in a copy
 * of it (`savedCopy.ts`). Nothing of it runs by itself.
 */
import { getQueuedInputs, removeQueuedInput, setQueueReadOnly } from '@/core/agent/userInputQueue';
import { invokeCloud } from './bridge';
import type { CloudSnapshot } from './connection';
import { taskOfQueued } from './messageEdits';
import { operationHandlers } from './operationHandlers';
import { closeLeft, refreshOperations, type MessageDraft } from './operationRounds';
import { isOnLine, revokeOf, type LocalOffer, type Operation, type PresentLine } from './operations';
import { queued } from './opRunner';
import type { LocalInput } from './pendingOps';
import { saveLeftConversations } from './savedCopy';

const presentLineOf = ({ server, dataEpoch }: Pick<CloudSnapshot, 'server' | 'dataEpoch'>): PresentLine =>
  server && { serverId: server.serverId, deviceId: server.deviceId, ...(dataEpoch !== undefined && { dataEpoch }) };

/** A task of its own waits for the person where it is: they send it again or run it here. */
const waitsForPerson = (all: readonly Operation[], op: Operation): boolean =>
  op.kind === 'createTask' || all.some(({ opId, kind }) => opId === op.targetOpId && kind === 'createTask');

async function closeRecords(present: PresentLine): Promise<boolean> {
  let closed = false;
  for (;;) {
    const all = await invokeCloud<Operation[]>('operations.list');
    const op = all.find(record => !isOnLine(present, record.line) && !waitsForPerson(all, record));
    if (!op) return closed;
    await closeLeft(revokeOf(all, op) ?? op, operationHandlers);
    closed = true;
  }
}

async function keepMessages(present: PresentLine): Promise<boolean> {
  const rows = await invokeCloud<LocalInput[]>('inputs.list', { leftFor: present });
  const accepted = (await invokeCloud<LocalOffer[]>('operations.offers')).filter(offer => offer.accepted && !isOnLine(present, offer.accepted.line));
  const conversations = new Set([...rows.map(row => row.localConversationId), ...accepted.map(({ task }) => task.conversationId)]);
  for (const localId of conversations) {
    const drafts: MessageDraft[] = [];
    for (const row of rows.filter(({ localConversationId }) => localConversationId === localId)) {
      drafts.push({ messageId: row.record.messageId, opId: crypto.randomUUID(), task: await taskOfQueued(localId, queued(row)) });
    }
    await invokeCloud('operations.leaveLine', { localConversationId: localId, line: present, drafts });
    setQueueReadOnly(localId);
    for (const item of getQueuedInputs(localId)) {
      if (item.cloudOrigin && !isOnLine(present, item.cloudOrigin) && drafts.some(({ messageId }) => messageId === item.id)) {
        removeQueuedInput(localId, item.id, item);
      }
    }
  }
  return conversations.size > 0;
}

let last: Promise<void> = Promise.resolve();

/** Ends here what belongs to other server data than this computer has now, which `read` gives. */
export function leaveOtherLines(read: () => Pick<CloudSnapshot, 'server' | 'dataEpoch'>): Promise<void> {
  const work = async () => {
    const present = presentLineOf(read());
    const closed = await closeRecords(present);
    if (await keepMessages(present) || closed) await refreshOperations();
    await saveLeftConversations(present);
  };
  // One pass after the other: the next one looks at what the last one left. A pass that failed told its own caller.
  last = last.then(work, work);
  return last;
}

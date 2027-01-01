/**
 * What this computer's copy of a cloud conversation holds. The main process keeps each message the
 * server has taken until the copy has it, so none is lost when the conversation is deleted on
 * another device before that.
 */
import type { ConversationSnapshot } from '@abu/protocol';
import type { CloudInputOrigin } from '@/core/agent/userInputQueue';
import { discardCloudImageEdit } from '@/core/media/mediaJobs';
import type { Message } from '@/types';
import type { ImageEditRequest } from '@/types/media';
import { invokeCloud } from './bridge';
import { operationsChanged } from './operationRounds';
import type { LocalOffer } from './operations';

/** Local conversation id → what its copy held when it was last written. */
const written = new Map<string, () => Promise<void>>();

/** What the copy shows, and with `seq` which messages the server had waiting at that command. */
interface Shown { messageIds: string[]; held?: string[]; seq?: number }

async function show(localId: string, { conversationId, ...line }: CloudInputOrigin, shown: Shown): Promise<void> {
  const end = async () => {
    const { over, offered } = await invokeCloud<{ over: LocalOffer[]; offered: boolean }>('operations.shown', {
      localConversationId: localId, line, conversationId, ...shown,
    });
    for (const { task: { imageEdit } } of over) if (imageEdit) await discardCloudImageEdit(localId, imageEdit as unknown as ImageEditRequest);
    if (offered) operationsChanged();
  };
  written.set(localId, end);
  await end();
}

/** This computer has taken the conversation as of `seq`, with `messageIds` in it or in its queue. */
export function acknowledgeTaken(localId: string, origin: CloudInputOrigin, messageIds: string[], seq: number): Promise<void> {
  return show(localId, origin, { messageIds, held: [], seq });
}

/** The copy `localId` was written from the server with `messages`. `snapshot` tells what the server had waiting at that moment. */
export async function acknowledgeInstalled(
  localId: string, origin: CloudInputOrigin, messages: readonly Message[], snapshot?: Pick<ConversationSnapshot, 'records' | 'version'>,
): Promise<void> {
  // A `pending` message is still in its run's start file, so this computer keeps its own input.
  const messageIds = messages.filter(({ role, runState }) => role === 'user' && runState !== 'pending').map(({ id }) => id);
  if (messageIds.length) await invokeCloud('inputs.save', { ...origin, localConversationId: localId, inputs: [], installed: messageIds });
  await show(localId, origin, {
    messageIds, ...(snapshot && { held: snapshot.records.map(({ messageId }) => messageId), seq: snapshot.version.seq }),
  });
}

/** The main process began to keep a message of the conversation; its copy may have been written with it already. */
export async function checkInstalled(localId: string): Promise<void> {
  await written.get(localId)?.();
}

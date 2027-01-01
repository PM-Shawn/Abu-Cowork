/**
 * A conversation the server deleted, or holds no longer, stays on this computer when something of
 * the person is here that the server never showed: a message it had taken and this computer has not
 * received yet, one that waits here for a decision, or text in the message field.
 */
import { loadMessages, migrateConversation, type ConversationMeta } from '@/core/session/conversationStorage';
import { getI18n } from '@/i18n';
import { useChatStore } from '@/stores/chatStore';
import { useCloudTaskStore } from '@/stores/cloudTaskStore';
import { useToastStore } from '@/stores/toastStore';
import { invokeCloud } from './bridge';
import { useHandoffStore } from './handoffStore';
import { setReadOnly, standAlone } from './localCopy';
import { composerIsEmpty, taskOfQueued } from './messageEdits';
import { operationsChanged, type MessageDraft } from './operationRounds';
import type { LocalOffer } from './operations';
import { queued } from './opRunner';
import type { LocalInput } from './pendingOps';
import { leaveCloud } from './serverStartedRecord';

const offersOf = async (localId: string): Promise<LocalOffer[]> =>
  (await invokeCloud<LocalOffer[]>('operations.offers')).filter(({ task }) => task.conversationId === localId);

/** Writes the conversation only the server had, with what this computer shows of it. */
async function writeEntry(id: string, title: string): Promise<void> {
  const shown = useChatStore.getState().conversations[id];
  const now = Date.now();
  const conversation = { ...shown, createdAt: shown?.createdAt ?? now, messages: shown?.messages ?? [], id, title, updatedAt: now };
  await migrateConversation(conversation);
  const messages = await loadMessages(id, { strictRead: true });
  useChatStore.setState(state => {
    const { messages: _shown, status: _status, ...meta } = conversation;
    state.conversationIndex[id] = { ...meta, readOnly: false, messageCount: messages.length };
    state.conversations[id] = { ...conversation, readOnly: false, messages, status: 'idle' };
  });
}

/** Whether something of the person that the server never showed is in the conversation. */
export async function holdsOwnContent(localId: string): Promise<boolean> {
  return !composerIsEmpty(localId) || (await offersOf(localId)).length > 0
    || (await invokeCloud<LocalInput[]>('inputs.list', { localConversationId: localId })).length > 0
    || (await invokeCloud<LocalInput[]>('inputs.list')).some(row => row.localConversationId === localId);
}

/** Makes the conversation one of this computer alone, with those messages waiting in it for the person. */
export async function keepHere(
  localId: string, cloudId: string, serverId: string, entry: Pick<ConversationMeta, 'readOnly'> | undefined,
): Promise<void> {
  const rows = await invokeCloud<LocalInput[]>('inputs.list', { localConversationId: localId });
  const offers = await offersOf(localId);
  const drafts: MessageDraft[] = [];
  for (const row of rows) {
    drafts.push({ messageId: row.record.messageId, opId: crypto.randomUUID(), task: await taskOfQueued(localId, queued(row)) });
  }
  await invokeCloud('operations.keepAside', { localConversationId: localId, drafts });
  if (entry) await setReadOnly(localId, false);
  else {
    const listed = useCloudTaskStore.getState().conversations[cloudId]?.title;
    await writeEntry(localId, listed || useChatStore.getState().conversations[localId]?.title || offers[0]?.task.text || getI18n().sidebar.newTask);
  }
  standAlone(localId, serverId);
  useHandoffStore.setState(({ sent }) => ({ sent: Object.fromEntries(Object.entries(sent).filter(([id]) => id !== localId)) }));
  leaveCloud(localId, serverId);
  useCloudTaskStore.getState().unlink(localId);
  operationsChanged();
  useToastStore.getState().addToast({ type: 'info', title: getI18n().cloud.handedOverThenDeleted });
}

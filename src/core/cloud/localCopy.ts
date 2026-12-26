/** The conversation on this computer that shows one of the server: whether it can be written, and how it goes on by itself. */
import { flushIndex, loadIndex, updateIndexEntry } from '@/core/session/conversationStorage';
import { useChatStore } from '@/stores/chatStore';
import { useTaskExecutionStore } from '@/stores/taskExecutionStore';
import type { Message } from '@/types';
import { setWritableOn, useHandoffStore } from './handoffStore';

/**
 * `saved` replaces the messages in view, with what was running. A conversation that becomes a
 * read-only copy shows the server's conversation from then on, so it is no import any more and
 * can be read again and taken back like any other.
 */
export async function setReadOnly(id: string, readOnly: boolean, saved?: Message[]): Promise<void> {
  if (saved) useTaskExecutionStore.getState().clearConversation(id);
  useChatStore.setState(s => {
    const copy = s.conversations[id];
    if (copy) {
      if (saved) {
        copy.messages = saved;
        copy.status = 'idle';
        const agents = new Map(s.agentStates);
        agents.delete(id);
        s.agentStates = agents;
      }
    }
    for (const shown of [copy, s.conversationIndex[id]]) {
      if (!shown) continue;
      shown.readOnly = readOnly;
      if (readOnly) delete shown.importedFrom;
    }
  });
  const meta = (await loadIndex()).entries[id];
  if (!meta) throw new Error('Missing conversation index entry');
  const { importedFrom, ...own } = meta;
  await updateIndexEntry({ ...own, ...(!readOnly && importedFrom ? { importedFrom } : {}), readOnly });
  await flushIndex();
}

/** The server deleted its conversation: the one here goes on by itself, and the server gets it under another id. */
export function standAlone(id: string, serverId: string): void {
  setWritableOn(id);
  useHandoffStore.setState(({ serverConversations }) => ({
    serverConversations: { ...serverConversations, [id]: { serverId, conversationId: crypto.randomUUID() } },
  }));
}

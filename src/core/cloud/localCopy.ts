/** The conversation on this computer that shows one of the server: its files, whether it can be written, and how it goes on by itself. */
import { appDataDir, join } from '@tauri-apps/api/path';
import type { ConversationSnapshot } from '@abu/protocol';
import { rendererConversationFs as fs } from '@/core/session/conversationFsRenderer';
import { createConversationPaths } from '@/core/session/conversationPaths';
import { flushIndex, loadIndex, releaseConversationWriter, updateIndexEntry } from '@/core/session/conversationStorage';
import { useChatStore } from '@/stores/chatStore';
import { useTaskExecutionStore } from '@/stores/taskExecutionStore';
import type { Message, ServerData } from '@/types';
import { setWritableOn, useHandoffStore } from './handoffStore';

/** Writes the files of the conversation `id` of this computer. */
export async function installFiles(
  id: string, files: Pick<ConversationSnapshot['files'], 'messages.jsonl' | 'checkpoint.json' | 'stream-snapshot.json'>,
): Promise<void> {
  const directory = createConversationPaths(await appDataDir()).conversationDir(id);
  await releaseConversationWriter(id);
  await fs.mkdir(directory, { recursive: true });
  for (const name of ['messages.jsonl', 'checkpoint.json', 'stream-snapshot.json'] as const) {
    const file = await join(directory, name);
    const value = files[name];
    if (value !== null) await fs.atomicWriteText(file, typeof value === 'string' ? value : JSON.stringify(value));
    else if (await fs.exists(file)) await fs.remove(file);
  }
}

/**
 * `saved` replaces the messages in view, with what was running. A conversation that becomes a
 * read-only copy shows the server's conversation from then on, as the server data `shownFrom` has
 * it, so it is no import any more and can be read again and taken back like any other. One with
 * `localOnly` is sent to no server until the person moves it there.
 */
export async function setReadOnly(
  id: string, readOnly: boolean, { saved, shownFrom, localOnly }: { saved?: Message[]; shownFrom?: ServerData; localOnly?: true } = {},
): Promise<void> {
  if (saved) useTaskExecutionStore.getState().clearConversation(id);
  useChatStore.setState(s => {
    const copy = s.conversations[id];
    if (copy && saved) {
      copy.messages = saved;
      copy.status = 'idle';
      const agents = new Map(s.agentStates);
      agents.delete(id);
      s.agentStates = agents;
    }
    for (const shown of [copy, s.conversationIndex[id]]) {
      if (!shown) continue;
      shown.readOnly = readOnly;
      delete shown.savedAs;
      delete shown.shownFrom;
      if (shownFrom) shown.shownFrom = shownFrom;
      if (localOnly) shown.localOnly = localOnly;
      if (readOnly) delete shown.importedFrom;
    }
  });
  const meta = (await loadIndex()).entries[id];
  if (!meta) throw new Error('Missing conversation index entry');
  const { importedFrom, savedAs: _savedAs, shownFrom: _shownFrom, ...own } = meta;
  await updateIndexEntry({
    ...own, ...(!readOnly && importedFrom ? { importedFrom } : {}), ...(shownFrom && { shownFrom }), ...(localOnly && { localOnly }), readOnly,
  });
  await flushIndex();
}

/** The server deleted its conversation: the one here goes on by itself, and the server gets it under another id. */
export function standAlone(id: string, serverId: string): void {
  setWritableOn(id);
  useHandoffStore.setState(({ serverConversations }) => ({
    serverConversations: { ...serverConversations, [id]: { serverId, conversationId: crypto.randomUUID() } },
  }));
}

import { cloudConnection } from '@/core/cloud/connection';
import type { Conversation, Message } from '@/types';
import { useCloudTaskStore, type CloudConversationState } from '@/stores/cloudTaskStore';

interface TranscriptPage {
  lines: unknown[];
  lastLine: number;
  totalLines: number;
}

export async function readTranscript(
  readPage: (fromLine: number) => Promise<TranscriptPage | void>,
  current: () => boolean,
): Promise<Message[] | undefined> {
  const messages: Message[] = [];
  let fromLine = 0;
  for (;;) {
    const page = await readPage(fromLine);
    if (!page || !current()) return;
    messages.push(...page.lines as Message[]);
    if (!page.lines.length || page.lastLine + 1 >= page.totalLines) return messages;
    fromLine = page.lastLine + 1;
  }
}

// Only the transcript still on screen is available for export while disconnected.
const openTranscripts = new WeakMap<CloudConversationState, Conversation>();

export function showTranscript(item: CloudConversationState, conversation: Conversation) {
  openTranscripts.set(item, conversation);
  return () => { openTranscripts.delete(item); };
}

export async function transcriptForExport(item: CloudConversationState, signal: AbortSignal): Promise<Conversation | null> {
  const snapshot = cloudConnection.getSnapshot();
  const { id } = item;
  const current = () => !signal.aborted && cloudConnection.getSnapshot() === snapshot
    && useCloudTaskStore.getState().conversations[id] === item;
  if (!current() || !snapshot.server || snapshot.server.serverId !== item.serverId) return null;
  const visible = openTranscripts.get(item);
  if (visible) return visible;
  if (snapshot.status !== 'connected' || item.listRevision !== snapshot.revision) return null;
  const messages = await readTranscript(fromLine =>
    cloudConnection.call('conversations.read', { id, fromLine, limit: 1000 }, { signal }), current);
  if (!messages) return null;
  return { id, title: item.title, status: 'idle', readOnly: true, createdAt: item.updatedAt, updatedAt: item.updatedAt, messages };
}

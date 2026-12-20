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

// Progress and offline export share the transcript only while the chat displays it.
const openTranscripts = new WeakMap<CloudConversationState, Conversation>();
const listeners = new Set<() => void>();

export function subscribeTranscript(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function visibleTranscriptMessages(item: CloudConversationState) {
  return openTranscripts.get(item)?.messages;
}

export function showTranscript(item: CloudConversationState, conversation: Conversation) {
  openTranscripts.set(item, conversation);
  listeners.forEach(listener => listener());
  return () => {
    if (openTranscripts.get(item) !== conversation) return;
    openTranscripts.delete(item);
    listeners.forEach(listener => listener());
  };
}

export async function transcriptForExport(item: CloudConversationState, signal: AbortSignal): Promise<Conversation | null> {
  const { server } = cloudConnection.getSnapshot();
  const { id } = item;
  if (!server || server.serverId !== item.serverId) return null;
  const dataEpoch = useCloudTaskStore.getState().listedUnder?.dataEpoch;

  // A list refresh rebuilds every row, even when only another conversation changed.
  const currentItem = () => {
    const snapshot = cloudConnection.getSnapshot();
    const { conversations, listedUnder } = useCloudTaskStore.getState();
    const entry = conversations[id];
    if (signal.aborted || snapshot.server?.serverId !== server.serverId || snapshot.server.deviceId !== server.deviceId) return;
    if (listedUnder?.dataEpoch !== dataEpoch || (listedUnder &&
      (listedUnder.serverId !== server.serverId || listedUnder.deviceId !== server.deviceId))) return;
    if (snapshot.status === 'connected' && cloudConnection.connectionClock()?.hello.dataEpoch !== dataEpoch) return;
    if (entry?.id === id && entry.serverId === server.serverId) return entry;
  };
  const latest = currentItem();
  if (!latest) return null;
  if (cloudConnection.getSnapshot().status !== 'connected') return openTranscripts.get(latest) ?? null;
  if (dataEpoch === undefined) return null;
  const current = () => cloudConnection.getSnapshot().status === 'connected' && !!currentItem();
  const readTarget = async () => {
    const { items } = await cloudConnection.call('conversations.list', {}, { signal });
    return items.find(entry => entry.id === id);
  };
  // The server projects the ledger anew for each page, including an empty last page.
  let target = await readTarget();
  for (let attempt = 0; attempt < 3 && target && current(); attempt++) {
    const messages = await readTranscript(fromLine =>
      cloudConnection.call('conversations.read', { id, fromLine, limit: 1000 }, { signal }), current);
    if (!messages || !current()) return null;
    const end = await readTarget();
    if (!current() || !end) return null;
    if (end.contentRevision === target.contentRevision) {
      return { id, title: end.title, status: 'idle', readOnly: true, createdAt: item.updatedAt, updatedAt: end.updatedAt, messages };
    }
    target = end;
  }
  return null;
}

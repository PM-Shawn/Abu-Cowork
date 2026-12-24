import { cloudConnection } from '@/core/cloud/connection';
import { useChatStore } from '@/stores/chatStore';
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
  const chat = useChatStore.getState();
  const open = chat.activeConversationId === id && chat.conversations[id];
  if (open && open.readOnly && !open.importedFrom && !chat.conversationIndex[id]) return open;
  if (cloudConnection.getSnapshot().status !== 'connected') return null;
  if (dataEpoch === undefined) return null;
  const { call } = cloudConnection.on({ serverId: server.serverId, deviceId: server.deviceId, dataEpoch });
  const current = () => cloudConnection.getSnapshot().status === 'connected' && !!currentItem();
  const readTarget = async () => {
    const { items } = await call('conversations.list', {}, { signal });
    return items.find(entry => entry.id === id);
  };
  // The server projects the ledger anew for each page, including an empty last page.
  let target = await readTarget();
  for (let attempt = 0; attempt < 3 && target && current(); attempt++) {
    const messages = await readTranscript(fromLine =>
      call('conversations.read', { id, fromLine, limit: 1000 }, { signal }), current);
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

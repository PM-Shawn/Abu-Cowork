import { appDataDir } from '@tauri-apps/api/path';
import { listen } from '@tauri-apps/api/event';
import { methods } from '@abu/protocol';
import type { z } from 'zod';
import { createConversationPaths } from '@/core/session/conversationPaths';
import { rendererConversationFs as fs } from '@/core/session/conversationFsRenderer';
import { loadIndex } from '@/core/session/conversationStorage';
import type { ConversationMeta } from '@/core/session/conversationWriter';
import type { CloudClient, PairedServer } from './client';
import { invokeCloud } from './bridge';

type Mirror = z.output<typeof methods['conversations.mirror']['params']>;
interface MirrorData {
  id: string;
  index: { version: number; entries: Record<string, { createdAt: number }> };
  lines: Mirror['lines'];
  checkpoint: Mirror['checkpoint'];
}

export async function mirrorConversation(call: CloudClient['call'], data: MirrorData, cursor: { connectedAt: number; received?: number }): Promise<void> {
  if (cursor.received === undefined && data.index.entries[data.id].createdAt <= cursor.connectedAt) return;
  let offset = cursor.received ?? 0;
  if (offset > data.lines.length) throw new Error('The local conversation ledger is shorter than its mirror');
  do {
    const lines = data.lines.slice(offset, offset + 64);
    await call('conversations.mirror', { id: data.id, index: data.index, ledgerFromLine: offset, lines,
      checkpoint: data.checkpoint, clientRequestId: crypto.randomUUID() });
    offset += lines.length;
  } while (offset < data.lines.length);
}

export async function readConversationFiles(meta: ConversationMeta) {
  const paths = createConversationPaths(await appDataDir());
  const optional = async (path: string) => await fs.exists(path) ? fs.readTextFile(path) : null;
  const [ledger, snapshot, checkpoint] = await Promise.all([
    optional(paths.messagesPath(meta.id)), optional(paths.streamSnapshotPath(meta.id)), optional(paths.checkpointPath(meta.id)),
  ]);
  return {
    'index.json': { version: 1, entries: { [meta.id]: meta } },
    'messages.jsonl': ledger ?? '', 'stream-snapshot.json': snapshot && JSON.parse(snapshot),
    'checkpoint.json': checkpoint && JSON.parse(checkpoint),
  };
}

export async function watchConversationMirrors(client: CloudClient, server: PairedServer, signal: AbortSignal): Promise<void> {
  const key = `abu-cloud-mirror-start:${server.serverId}:${server.deviceId}`;
  const connectedAt = Number(localStorage.getItem(key) ?? Date.now());
  localStorage.setItem(key, String(connectedAt));
  let requested = false;
  let syncing = false;
  const sync = async () => {
    requested = true;
    if (syncing || signal.aborted) return;
    syncing = true;
    try {
      while (requested && !signal.aborted) {
        requested = false;
        const { entries } = await loadIndex();
        const candidates = Object.values(entries).filter(meta => !meta.readOnly);
        if (!candidates.length) continue;
        const known = new Map((await client.call('conversations.list', {})).items.map(item => [item.id, item]));
        for (const meta of candidates) {
          if (signal.aborted) return;
          const item = known.get(meta.id);
          if (item && (item.location !== 'device' || item.deviceId !== server.deviceId)) continue;
          if (item?.receivedLines === undefined && meta.createdAt <= connectedAt) continue;
          const files = await readConversationFiles(meta);
          const lines = files['messages.jsonl'].split('\n');
          // A writer can still be appending the last line.
          lines.pop();
          await mirrorConversation(client.call.bind(client), { id: meta.id, index: files['index.json'],
            lines: lines.filter(Boolean).map(line => JSON.parse(line)), checkpoint: files['checkpoint.json'] },
          { connectedAt, received: item?.receivedLines });
        }
      }
    } finally { syncing = false; }
  };
  const off = await listen('cloud-conversation-changed', () => { void sync(); });
  if (signal.aborted) { off(); return; }
  signal.addEventListener('abort', off, { once: true });
  await invokeCloud('mirror.watch', { serverId: server.serverId });
  await sync();
}

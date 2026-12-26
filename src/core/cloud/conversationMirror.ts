import { appDataDir } from '@tauri-apps/api/path';
import { listen } from '@tauri-apps/api/event';
import { methods, MIRROR_CHUNK_BASE64_LENGTH, MIRROR_REQUEST_BYTES, RpcErrorCode } from '@abu/protocol';
import type { z } from 'zod';
import { createConversationPaths } from '@/core/session/conversationPaths';
import { rendererConversationFs as fs } from '@/core/session/conversationFsRenderer';
import { loadIndex } from '@/core/session/conversationStorage';
import type { ConversationMeta } from '@/core/session/conversationWriter';
import { CloudRpcError, type CloudClient, type PairedServer } from './client';
import { uint8ArrayToBase64 } from '@/utils/base64';
import { invokeCloud } from './bridge';
import { holdsWritableCopy, listParams, serverConversationId, useHandoffStore } from './handoffStore';
import { sendsBeingRead } from './localDispatchHandoff';
import { linkedCloudId, useCloudTaskStore } from '@/stores/cloudTaskStore';

type Mirror = z.output<typeof methods['conversations.mirror']['params']>;
interface MirrorData {
  id: string;
  index: { version: number; entries: Record<string, { createdAt: number }> };
  lines: Mirror['lines'];
  checkpoint: Mirror['checkpoint'];
}

export function allowConversationMirror(serverId: string, deviceId: string, id: string): void {
  localStorage.setItem(mirrorGrantKey(serverId, deviceId, id), '1');
}

/** This computer mirrors the conversation to the server it is paired with as `deviceId`. */
export function mirrorAllowed(serverId: string, deviceId: string, id: string): boolean {
  return localStorage.getItem(mirrorGrantKey(serverId, deviceId, id)) === '1';
}

function mirrorGrantKey(serverId: string, deviceId: string, id: string) {
  return 'abu-cloud-mirror-grant:' + JSON.stringify([serverId, deviceId, id]);
}

export async function mirrorConversation(call: CloudClient['call'], data: MirrorData, cursor: { connectedAt: number; received?: number; locallyApproved?: boolean }): Promise<void> {
  if (!cursor.locallyApproved && !(data.index.entries[data.id].createdAt > cursor.connectedAt)) return;
  let offset = cursor.received ?? 0;
  if (offset > data.lines.length) throw new Error('The local conversation ledger is shorter than its mirror');
  do {
    const lines: Mirror['lines'] = [];
    const params = { id: data.id, index: data.index, ledgerFromLine: offset, lines, checkpoint: data.checkpoint, clientRequestId: crypto.randomUUID() };
    const encoder = new TextEncoder();
    const budget = MIRROR_REQUEST_BYTES;
    // The data epoch of the request is a UUID, as the request id is.
    let size = encoder.encode(JSON.stringify({ jsonrpc: '2.0', id: Number.MAX_SAFE_INTEGER, method: 'conversations.mirror',
      dataEpoch: params.clientRequestId, params }) + '\n').length;
    for (let index = offset; index < data.lines.length; index++) {
      const lineBytes = encoder.encode(JSON.stringify(data.lines[index])).length + Number(lines.length > 0);
      if (lines.length && size + lineBytes > budget) break;
      lines.push(data.lines[index]);
      size += lineBytes;
      if (size >= budget) break;
    }
    if (size <= budget) await call('conversations.mirror', params);
    else {
      const bytes = encoder.encode(JSON.stringify(params));
      const transferId = crypto.randomUUID();
      const chunkSize = MIRROR_CHUNK_BASE64_LENGTH / 4 * 3;
      for (let start = 0; start < bytes.length; start += chunkSize) {
        await call('conversations.mirror.chunk', { conversationId: data.id, transferId, offset: start, clientRequestId: crypto.randomUUID(),
          data: uint8ArrayToBase64(bytes.subarray(start, start + chunkSize)), last: start + chunkSize >= bytes.length });
      }
    }
    offset += lines.length;
  } while (offset < data.lines.length);
}

/** The files of the conversation `meta`, its index naming it `serverId`: the id the server knows it by. */
export async function readConversationFiles(meta: ConversationMeta, serverId = meta.id) {
  const paths = createConversationPaths(await appDataDir());
  const optional = async (path: string) => await fs.exists(path) ? fs.readTextFile(path) : null;
  const [ledger, snapshot, checkpoint] = await Promise.all([
    optional(paths.messagesPath(meta.id)), optional(paths.streamSnapshotPath(meta.id)), optional(paths.checkpointPath(meta.id)),
  ]);
  // The entry as its file holds it: one in memory can name a field that has no value.
  const entry = JSON.parse(JSON.stringify({ ...meta, id: serverId })) as ConversationMeta;
  return {
    'index.json': { version: 1, entries: { [serverId]: entry } },
    'messages.jsonl': ledger ?? '', 'stream-snapshot.json': snapshot && JSON.parse(snapshot),
    'checkpoint.json': checkpoint && JSON.parse(checkpoint),
  };
}

/** Sends the conversation's complete lines from `received` on, under the id the server knows it by. */
async function sendLocalConversation(call: CloudClient['call'], meta: ConversationMeta, serverId: string,
  cursor: { connectedAt: number; received?: number }): Promise<void> {
  const id = serverConversationId(meta.id, serverId);
  const files = await readConversationFiles(meta, id);
  const lines = files['messages.jsonl'].split('\n');
  // A writer can still be appending the last line.
  lines.pop();
  await mirrorConversation(call, { id, index: files['index.json'],
    lines: lines.filter(Boolean).map(line => JSON.parse(line)), checkpoint: files['checkpoint.json'] },
  { ...cursor, locallyApproved: true });
}

/** Sends the conversation's complete lines from `received` on; a full server keeps its earlier copy. */
async function mirrorLocalConversation(call: CloudClient['call'], meta: ConversationMeta, serverId: string,
  cursor: { connectedAt: number; received?: number }): Promise<void> {
  await sendLocalConversation(call, meta, serverId, cursor).then(undefined, (error: unknown) => {
    if (!(error instanceof CloudRpcError && error.code === RpcErrorCode.diskFull)) throw error;
  });
}

/**
 * Mirrors a conversation the computer took back from a server restored from a backup: the
 * server holds no cursor for it, so the copy starts from the first line. A full server answers
 * `diskFull`, which the caller gets: the server did not take the copy.
 */
export async function mirrorReclaimedConversation(call: CloudClient['call'], server: Pick<PairedServer, 'serverId' | 'deviceId'>, meta: ConversationMeta): Promise<void> {
  allowConversationMirror(server.serverId, server.deviceId, serverConversationId(meta.id, server.serverId));
  await sendLocalConversation(call, meta, server.serverId, { connectedAt: 0, received: 0 });
}

/** A conversation that shows a cloud task of the server `serverId`, or one on its way there: the server has its own copy. */
function showsCloudTask(id: string, serverId: string): boolean {
  const { links, sends, uploadRequests } = useCloudTaskStore.getState();
  return Boolean(linkedCloudId(links, id, serverId) || sends[id] || uploadRequests[id] || useHandoffStore.getState().handOvers[id]);
}

export function recordFirstConnection(server: PairedServer): number {
  const { serverId, deviceId } = server;
  const key = 'abu-cloud-mirror-pair:' + JSON.stringify([serverId, deviceId]);
  const saved = localStorage.getItem(key);
  if (saved !== null) return Number(saved);
  const connectedAt = Date.now();
  localStorage.setItem(key, String(connectedAt));
  return connectedAt;
}

export async function watchConversationMirrors(client: CloudClient, server: PairedServer, signal: AbortSignal): Promise<void> {
  const connectedAt = recordFirstConnection(server);
  let requested = false;
  let syncing = false;
  const sync = async () => {
    requested = true;
    if (syncing || signal.aborted) return;
    syncing = true;
    try {
      await sendsBeingRead();
      while (requested && !signal.aborted) {
        requested = false;
        const { entries } = await loadIndex();
        const candidates = Object.values(entries).filter(holdsWritableCopy);
        if (!candidates.length) continue;
        const known = new Map((await client.call('conversations.list', listParams(server.serverId, client.hello?.dataEpoch))).items.map(item => [item.id, item]));
        for (const meta of candidates) {
          if (signal.aborted) return;
          if (showsCloudTask(meta.id, server.serverId)) continue;
          const id = serverConversationId(meta.id, server.serverId);
          const owner = useHandoffStore.getState().writableOn[meta.id];
          if (owner && (owner.serverId !== server.serverId || owner.deviceId !== server.deviceId
            || owner.dataEpoch !== client.hello?.dataEpoch || owner.conversationId !== id)) continue;
          const item = known.get(id);
          if (item && (item.location !== 'device' || item.deviceId !== server.deviceId)) continue;
          const granted = mirrorAllowed(server.serverId, server.deviceId, id);
          // A copy, and a conversation that goes on alone, reach the server when the person moves them there.
          if (!granted && (meta.savedCopy || meta.localOnly || !(meta.createdAt > connectedAt))) continue;
          if (!granted) allowConversationMirror(server.serverId, server.deviceId, id);
          await mirrorLocalConversation(client.call.bind(client), meta, server.serverId, { connectedAt, received: item?.receivedLines });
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

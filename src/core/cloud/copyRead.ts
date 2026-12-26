/** Reads a conversation of the server as it is at one moment: its files, its messages and what it waits for. */
import { conversationSnapshot, INPUT_CHUNK_BYTES, RpcErrorCode, type ConversationNow, type ConversationSnapshot } from '@abu/protocol';
import { useCloudTaskStore } from '@/stores/cloudTaskStore';
import type { ImageEditRequest } from '@/types/media';
import { base64ToUint8Array } from '@/utils/base64';
import { invokeCloud } from './bridge';
import { CloudRpcError, type CloudClient } from './client';
import { cloudConnection } from './connection';
import { copyFiles } from './copyMerge';
import type { DataLine } from './dataLine';
import { runOf } from './operations';
import { showHeldInputs } from './opRunner';

/** Snapshots that may expire midway, one after the other, before the reading ends. */
export const COPY_ATTEMPTS = 3;
/** How long a run gets to finish the write that kept the conversation from being read. */
export const WRITE_WAIT_MS = 200;

/** Reads JSON that comes in chunks; null once a chunk is no longer to be had. */
export async function readChunks(read: (offset: number) => Promise<{ data: string; nextOffset: number | null } | null>, limit = Infinity): Promise<string | null> {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let json = '';
  let offset = 0;
  for (;;) {
    const part = await read(offset);
    if (!part) return null;
    const bytes = base64ToUint8Array(part.data);
    offset += bytes.length;
    if (!bytes.length || bytes.length > INPUT_CHUNK_BYTES || offset > limit || (part.nextOffset !== null && part.nextOffset !== offset)) {
      throw new Error('Invalid handoff package length');
    }
    json += decoder.decode(bytes, { stream: part.nextOffset !== null });
    if (part.nextOffset === null) return json;
  }
}

const refusedWith = (error: unknown, code: number): boolean => error instanceof CloudRpcError && error.code === code;

/** One snapshot, read whole; null when it expired midway. */
async function readOnce(call: CloudClient['call'], conversationId: string): Promise<ConversationSnapshot | null> {
  let snapshotId: string | undefined;
  const json = await readChunks(async (offset) => {
    const part = await call('conversations.snapshot', snapshotId === undefined ? { conversationId, offset: 0 } : { conversationId, snapshotId, offset })
      .then(undefined, (error: unknown) => {
        if (refusedWith(error, RpcErrorCode.snapshotExpired)) return null;
        throw error;
      });
    if (part) snapshotId = part.snapshotId;
    return part;
  });
  return json === null ? null : conversationSnapshot.parse(JSON.parse(json));
}

/**
 * The conversation wherever it is. `deleted`: the server holds none. A run that writes it is waited
 * for while the connection holds. Null once the reading is no longer `wanted`.
 */
export async function readAnywhere(
  call: CloudClient['call'], conversationId: string, wanted: () => boolean = () => true,
): Promise<ConversationSnapshot | 'deleted' | null> {
  for (let expired = 0; expired < COPY_ATTEMPTS;) {
    if (!wanted()) return null;
    const read = await readOnce(call, conversationId).then(undefined, (error: unknown) => {
      if (refusedWith(error, RpcErrorCode.notFound)) return 'deleted' as const;
      if (refusedWith(error, RpcErrorCode.conversationBusy)) return 'writing' as const;
      throw error;
    });
    if (read === 'writing') await new Promise((resolve) => setTimeout(resolve, WRITE_WAIT_MS));
    else if (read === null) expired++;
    else {
      if (read !== 'deleted') await noteRuns(read);
      return read;
    }
  }
  throw new Error('The server copy kept changing while it was read');
}

/** Messages this computer keeps wait for the person once the server ran another one of the same origin. */
async function noteRuns({ records, positions }: ConversationSnapshot): Promise<void> {
  const running = new Set(positions.filter(({ state }) => state === 'running').map(({ messageId }) => messageId));
  const runs = records.flatMap(record => runOf(record, running.has(record.messageId)) ?? []);
  if (runs.length > 0 && await invokeCloud<boolean>('operations.ran', { runs })) await showHeldInputs();
}

/** Who writes a conversation that this computer shows as a copy: the cloud, or nobody until a computer takes it back. */
const SHOWN_AS_COPY: ReadonlySet<ConversationNow['writer']> = new Set(['cloud', 'stale', 'callerStale']);

/** As `readAnywhere`. `gone`: the conversation was deleted, or a computer has it. */
export async function readSnapshot(
  call: CloudClient['call'], conversationId: string, wanted?: () => boolean,
): Promise<ConversationSnapshot | 'gone' | null> {
  const read = await readAnywhere(call, conversationId, wanted);
  return read === 'deleted' || (read && !SHOWN_AS_COPY.has(read.now.writer)) ? 'gone' : read;
}

/** Whether the connected server gives a conversation with its messages at one moment. */
export const givesSnapshots = (): boolean => cloudConnection.connectionClock()?.hello.capabilities?.includes('inputs') === true;

/** The files of the snapshot for the conversation `localId`, with the image edit this computer sent as the message of the active run. */
export function filesOf(snapshot: ConversationSnapshot, localId: string): ConversationSnapshot['files'] {
  const sent = useCloudTaskStore.getState().messages[localId]?.find(({ messageId }) => messageId === snapshot.run);
  return copyFiles(snapshot, sent?.task.imageEdit as unknown as ImageEditRequest | undefined);
}

/** Keeps what the snapshot says of the conversation beside its files. */
export function keepCopyState(line: DataLine, conversationId: string, { files: _files, ...state }: ConversationSnapshot): void {
  useCloudTaskStore.getState().setCopy(conversationId, { ...state, line });
}

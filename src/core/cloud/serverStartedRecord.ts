import { z } from 'zod';
import { useCloudTaskStore } from '@/stores/cloudTaskStore';
import type { PairedServer } from './client';
import { useHandoffStore } from './handoffStore';

type Computer = Pick<PairedServer, 'serverId' | 'deviceId'>;

const PREFIX = 'abu-cloud-server-conversations:';
/**
 * Per server and computer, the conversations of the cloud this computer did not send there and
 * knows (the server started them by itself, or another computer has them there), under the server's `dataEpoch`: the server's `contentRevision` each was read at (none
 * while its copy here is joined to the server's but not read under this `dataEpoch`), and whether
 * this computer shows no copy of it (a trigger's run, or a conversation of this computer under
 * the same id). Every conversation joined here is listed, so unpairing finds each one.
 */
const recordSchema = z.strictObject({
  dataEpoch: z.string(),
  conversations: z.record(z.string(), z.strictObject({ revision: z.int().nonnegative().optional(), hidden: z.literal(true).optional() })),
});
export type ServerStartedRecord = z.output<typeof recordSchema>;

const recordKey = ({ serverId, deviceId }: Computer) => PREFIX + JSON.stringify([serverId, deviceId]);
/** The server and the computer a record's key names. */
const recordComputer = z.tuple([z.string(), z.string()]);

export function readServerStarted(computer: Computer): ServerStartedRecord | undefined {
  const stored = localStorage.getItem(recordKey(computer));
  return stored === null ? undefined : recordSchema.parse(JSON.parse(stored));
}

export function saveServerStarted(computer: Computer, record: ServerStartedRecord): void {
  localStorage.setItem(recordKey(computer), JSON.stringify(record));
}

/** The conversation `id` is a copy, shown here, of one the paired server started by itself or another computer has there. */
export function isServerStarted(computer: Computer, id: string): boolean {
  const read = readServerStarted(computer)?.conversations[id];
  return read !== undefined && !read.hidden;
}

/** A copy of a conversation the server `serverId` started is no longer that server's cloud task; it stays as it was, read-only. */
export function leaveCloud(id: string, serverId: string): void {
  const link = useCloudTaskStore.getState().links[id];
  if (link?.cloudId === id && link.serverId === serverId) useCloudTaskStore.getState().unlink(id);
  useHandoffStore.setState(({ conversations }) => {
    const rest = { ...conversations };
    delete rest[id];
    return { conversations: rest };
  });
}

/**
 * Takes the copies of the conversations every server but `keep` started out of the cloud, and
 * forgets what was read of them: this computer is no longer paired with those servers.
 */
export function forgetServerConversations(keep?: Computer): void {
  const kept = keep && recordKey(keep);
  const keys = Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index)!)
    .filter((key) => key.startsWith(PREFIX) && key !== kept);
  for (const key of keys) {
    const [serverId] = recordComputer.parse(JSON.parse(key.slice(PREFIX.length)));
    const { conversations } = recordSchema.parse(JSON.parse(localStorage.getItem(key)!));
    for (const [id, read] of Object.entries(conversations)) if (!read.hidden) leaveCloud(id, serverId);
    localStorage.removeItem(key);
  }
}

import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { vi } from 'vitest';
import { CLOUD_ATTACHMENT_DIR } from '@/core/cloud/attachments';
import { handoffPayload, packageDigestSource, type InputRecord, type methods } from '@abu/protocol';
import type { z } from 'zod';
import type { Store } from '../../store/store';
import { newRequestId } from '../../testing/linkFixture';
import { addInput, digestOfInput, holdAfter, type NewInput } from '../inputs';
import { unfinishedMove } from '../moves';
import type { FileSession } from './fileServer';
import { ID, type openConversation } from './conversationFixture';

type Fixture = Awaited<ReturnType<typeof openConversation>>;
type TransferParams = z.output<typeof methods['handoff.toCloud']['params']>;
export type MovedPackage = TransferParams['package'];

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

/** The digest that names the package in `handoff.toCloud`. */
export const digestOfPackage = (packet: MovedPackage) => sha256(packageDigestSource(packet));

/** The version every computer reads of the conversation now, as `handoff.reclaim` takes it. */
export function versionOf(store: Pick<Store, 'db'>, conversationId: string): { seq: number; contentRevision: number } {
  const row = store.db.prepare(`SELECT content_revision, (SELECT seq FROM conversation_heads WHERE conversation_id = id) AS seq
    FROM conversations WHERE id = ?`).get(conversationId)!;
  return { seq: Number(row.seq ?? 0), contentRevision: Number(row.content_revision) };
}

/** The message waits for the person, because it may have run in its conversation. */
export function mayHaveRun(store: Pick<Store, 'db'>, conversationId: string, messageId: string): void {
  store.db.prepare("UPDATE inputs SET fact = 'mayHaveRun', ran_in = conversation_id, state = 'waiting' WHERE conversation_id = ? AND message_id = ?")
    .run(conversationId, messageId);
}

/** Moves of the fixture's conversation between the server and a computer, as the computer asks for them. */
export function conversationMoves(f: Fixture) {
  const revision = async (session: FileSession) =>
    (await session.client.call('conversations.list', {})).items.find(({ id }) => id === ID)?.locationRevision ?? 0;

  /** A message of the person that waits in the conversation. */
  function addWaiting(messageId: string, { uncertain = false, ...more }: Partial<NewInput> & { uncertain?: boolean } = {}): void {
    addInput(f.store, ID, {
      messageId, source: 'user', hidden: false, content: `Words of ${messageId}`, timestamp: 1,
      broughtBy: { deviceId: f.desk.device.deviceId, requestId: newRequestId(), kind: 'send' }, ...more,
    });
    if (uncertain) mayHaveRun(f.store, ID, messageId);
    f.store.db.prepare('INSERT OR IGNORE INTO conversation_heads(conversation_id, seq) VALUES(?, 0)').run(ID);
  }

  /** The conversation moves to the computer, which has installed the package it is given back here. */
  async function moveTo(session: FileSession): Promise<{ requestId: string; packet: MovedPackage }> {
    const requestId = newRequestId();
    await session.client.call('handoff.toDevice.request', {
      conversationId: ID, deviceId: session.device.deviceId, locationRevision: await revision(session), clientRequestId: requestId,
    });
    await vi.waitFor(() => {
      if (unfinishedMove(f.store, ID)?.state !== 'ready') throw new Error('The package is not ready');
    });
    const chunks: Buffer[] = [];
    let packageVersion = 0;
    for (let offset: number | null = 0; offset !== null;) {
      const answer: { data: string; nextOffset: number | null; packageVersion: number } =
        await session.client.call('handoff.pending.read', { conversationId: ID, requestId, offset });
      chunks.push(Buffer.from(answer.data, 'base64'));
      ({ nextOffset: offset, packageVersion } = answer);
    }
    const { package: packet } = handoffPayload.parse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    await session.client.call('handoff.toDevice.complete', { conversationId: ID, requestId, packageVersion, clientRequestId: newRequestId() });
    return { requestId, packet };
  }

  /** The computer gives the conversation to the cloud. */
  async function giveToCloud(session: FileSession, packet: MovedPackage, more: Partial<TransferParams> = {}) {
    return session.client.call('handoff.toCloud', {
      conversationId: ID, locationRevision: await revision(session), package: packet, packageSha256: digestOfPackage(packet),
      origin: { deviceId: session.device.deviceId }, clientRequestId: newRequestId(), ...more,
    });
  }

  /** The computer says that it has the messages. */
  const confirm = (session: FileSession, handoffId: string, records: InputRecord[], endedIds: string[] = []) =>
    session.client.call('inputs.received', { conversationId: ID, handoffId, records, endedIds });

  /** A folder the computer uploaded, holding `files` by their paths. */
  function uploadFolder(session: FileSession, files: Record<string, string>): { uploadId: string; manifestDigest: string } {
    const uploadId = newRequestId(), manifestDigest = sha256(uploadId);
    f.store.db.prepare(`INSERT INTO uploads (id, client_request_id, device_id, purpose, state, total_bytes, created_at, committed_at, last_active_at, manifest_digest)
      VALUES (?, ?, ?, 'handoff', 'committed', 0, 1, 1, 1, ?)`).run(uploadId, newRequestId(), session.device.deviceId, manifestDigest);
    for (const [path, content] of Object.entries(files)) {
      const place = join(f.store.dataDir, 'workspaces', uploadId, path);
      mkdirSync(join(place, '..'), { recursive: true });
      writeFileSync(place, content);
      f.store.db.prepare("INSERT INTO file_manifests (workspace_id, path, kind, size, sha256, mtime, executable) VALUES (?, ?, 'file', ?, ?, 1, 0)")
        .run(uploadId, path, Buffer.byteLength(content), sha256(content));
    }
    return { uploadId, manifestDigest };
  }

  return { revision, addWaiting, moveTo, giveToCloud, confirm, uploadFolder,
    /** The queue waits for the person. */
    stopQueue: () => holdAfter(f.store, ID, 'stop'),
    /** The conversation's place is the one a restored backup holds. */
    restored: () => f.store.db.prepare("UPDATE conversations SET location_epoch = 'before restore' WHERE id = ?").run(ID),
  };
}

/** A message the person wrote on a computer, with the files `files` by their names. */
export function writtenRecord(messageId: string, files: Record<string, string> = {}, more: Partial<InputRecord> = {}): InputRecord {
  const content = `Words of ${messageId}`;
  const attachments = Object.entries(files).map(([name, text]) => ({ name, size: Buffer.byteLength(text), sha256: sha256(text) }));
  return {
    conversationId: ID, messageId, origin: [], source: 'user', hidden: false, digest: digestOfInput(content, attachments),
    body: { content, timestamp: 1 }, attachments, fact: 'never', ...more,
  };
}

/** Where the files of a message are in an uploaded folder. */
export const attachmentPath = (messageId: string, name: string) => `${CLOUD_ATTACHMENT_DIR}/${messageId}/${name}`;

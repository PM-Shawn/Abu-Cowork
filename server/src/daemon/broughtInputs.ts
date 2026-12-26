import { joinRecords, RpcErrorCode, type InputRecord, type MovedInputs } from '@abu/protocol';
import { CLOUD_ATTACHMENT_DIR, CLOUD_WORKSPACE, messageWithAttachments } from '@/core/cloud/attachments';
import { RetryableRpcFailure, RpcFailure } from '../link/rpcFailure';
import type { Store } from '../store/store';
import { readImageEdit } from './imageEdits';
import { recordOf } from './inputRecords';
import { digestOfInput, findInput, type BroughtInput } from './inputs';
import { keepMessageFiles, leavingMessageFiles, recordMessageFiles } from './messageFiles';

// The messages a conversation brings when a computer gives it to the cloud, checked against what
// the server knows of them.

function invalid(message: string): RpcFailure {
  return new RpcFailure(RpcErrorCode.invalidParams, message);
}

/** What the run is told: the words and the places of the files. The pictures of an image edit belong to the edit. */
function textOf(record: InputRecord): string {
  const edit = movedImageEdit(record);
  return messageWithAttachments(record.body?.content ?? '', filesOf(record).filter(file => !edit?.files.has(file)).map(file => `${CLOUD_WORKSPACE}/${file}`));
}

const filesOf = ({ messageId, attachments }: InputRecord): string[] => attachments.map(({ name }) => `${CLOUD_ATTACHMENT_DIR}/${messageId}/${name}`);

/** The image edit the message submits. One that was sent again on a computer still names the message it was made from. */
export function movedImageEdit(record: InputRecord): ReturnType<typeof readImageEdit> | undefined {
  const { conversationId, messageId, body } = record;
  return body?.imageEdit && readImageEdit(conversationId, messageId, { ...body.imageEdit, id: messageId, messageId }, filesOf(record));
}

/**
 * The messages of `moved` in the order of their queue, each joined with the server's own record of
 * it. `mismatch` is the server's record of the first message that is another one there.
 */
export function joinMoved(store: Store, conversationId: string, { records, positions }: MovedInputs): { inputs: BroughtInput[] } | { mismatch: InputRecord } {
  const places = new Map(positions.map(place => [place.messageId, place]));
  if (places.size !== positions.length || records.length !== positions.length || new Set(records.map(({ messageId }) => messageId)).size !== records.length) {
    throw invalid('The messages and their places do not match');
  }
  const inputs: (BroughtInput & { position: number })[] = [];
  for (const record of records) {
    const { messageId } = record;
    const place = places.get(messageId);
    if (!place || record.conversationId !== conversationId || record.source !== 'user' || record.hidden) throw invalid(`The message ${messageId} does not belong here`);
    if (record.body && digestOfInput(record.body.content, record.attachments) !== record.digest.toLowerCase()) throw invalid(`The record is not of the message ${messageId}`);
    const earlier = findInput(store, conversationId, messageId);
    if (earlier && earlier.state !== 'handed' && earlier.state !== 'ended') throw invalid(`The message ${messageId} is here already`);
    const joined = earlier ? joinRecords(recordOf(store, earlier), record) : record;
    if (!joined) return { mismatch: recordOf(store, earlier!) };
    if (!joined.body && joined.fact !== 'finished') throw invalid(`The message ${messageId} has no words`);
    inputs.push({
      record: joined, text: textOf(joined), waits: place.state !== 'queued' || joined.fact !== 'never', position: place.position,
      ...(place.seenFact && { seenFact: place.seenFact }),
    });
  }
  return { inputs: inputs.sort((a, b) => a.position - b.position).map(({ position: _position, ...input }) => input) };
}

/** The folder the computer uploaded holds the files of every message that may still run: they stay with the conversation. */
export function takeMovedFiles(store: Store, conversationId: string, uploadId: string | undefined, inputs: readonly BroughtInput[]): void {
  const uploaded = store.db.prepare("SELECT size, sha256 FROM file_manifests WHERE workspace_id = ? AND path = ? AND kind = 'file'");
  for (const { record: { messageId, attachments, fact } } of inputs) {
    if (fact === 'finished' || attachments.length === 0) continue;
    for (const { name, size, sha256 } of attachments) {
      const held = uploadId === undefined ? undefined : uploaded.get(uploadId, `${CLOUD_ATTACHMENT_DIR}/${messageId}/${name}`);
      if (held?.size !== size || String(held.sha256).toLowerCase() !== sha256.toLowerCase()) throw invalid(`The uploaded folder lacks the file ${name} of a message`);
    }
    if (leavingMessageFiles(store, conversationId, messageId)) {
      throw new RetryableRpcFailure(RpcErrorCode.conversationBusy, 'The earlier files of a message are being removed');
    }
    recordMessageFiles(store, conversationId, messageId, null);
    keepMessageFiles(store, conversationId, messageId);
  }
}

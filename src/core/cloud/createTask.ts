/**
 * Sends the files of a new cloud task or of a later message, and asks for the task. Every step is
 * in the record or in the main process's upload row, so a send that stopped goes on where it was.
 * The files go into an upload of their own, or, for a task that works in a cloud folder, into that folder.
 */
import { RpcErrorCode, uploadChunkSizes } from '@abu/protocol';
import { CloudHostError } from './bridge';
import { CloudRpcError } from './client';
import { TryAgain, type OperationHandler, type OperationRound } from './operationRounds';
import { filesKey, messageOf, requestParams, type Operation } from './operations';
import { uploadScans, type ScannedFile, type UploadPatch, type UploadRecord } from './uploadRecords';

type Problem = NonNullable<Operation['problem']>;

const failedWith = (error: unknown, ...codes: number[]): boolean => error instanceof CloudRpcError && codes.includes(error.code);

/** The files stay unsent until the person decides. */
async function block(op: Operation, round: OperationRound, problem: Problem): Promise<true> {
  await round.change(op, { event: 'uploadBlocked', problem });
  return true;
}

async function uploadRow(op: Operation, round: OperationRound) {
  const names = { serverId: op.line.serverId, clientRequestId: filesKey(op) };
  const row = await round.host<UploadRecord>('upload.get', names);
  return {
    names,
    row,
    update: (patch: UploadPatch) => round.host<UploadRecord>('upload.update', { ...names, patch }),
  };
}

/** The files of the record, as one upload in chunks the server does not have yet. Those of a later message go into its conversation. */
export async function sendUpload(asked: Operation, round: OperationRound): Promise<true> {
  const kept = await uploadRow(asked, round);
  let { row } = kept;
  const files = uploadScans(row).flatMap(part => part.files);
  const sizes = uploadChunkSizes(files);
  const reply = await round.ask(asked, 'uploads.begin', {
    files: files.map(({ localPath: _local, dev: _dev, ino: _ino, ...file }) => file) as unknown as Operation['params'][string],
    ...(asked.kind === 'followUp' && { conversationId: asked.subject }),
    clientRequestId: asked.upload!.key!,
  });
  if ('refusal' in reply) {
    switch (reply.refusal.code) {
      case RpcErrorCode.alreadyHandled:
        await round.newUpload(reply.record);
        return true;
      case RpcErrorCode.tooManyUploads: return block(reply.record, round, 'tooManyUploads');
      case RpcErrorCode.nameTakenBySpelling: return block(reply.record, round, 'nameConflict');
      default: throw reply.refusal;
    }
  }
  const begun = reply.result;
  if ('noSpace' in begun) {
    await kept.update({ state: 'noSpace', space: { neededBytes: begun.neededBytes, freeBytes: begun.freeBytes } });
    return block(reply.record, round, 'noSpace');
  }
  const op = await round.uploadBegun(reply.record, begun.uploadId);
  if (!op) return true;

  const missing = new Set(begun.missing);
  // Chunks and commit of an upload the server no longer holds go to the new one as new requests.
  const begunAgain = row.uploadId !== null && row.uploadId !== begun.uploadId;
  row = await kept.update({
    uploadId: begun.uploadId, state: 'uploading', confirmed: [...sizes.keys()].filter(digest => !missing.has(digest)),
    ...(begunAgain && { putRequestIds: {}, commitRequestId: crypto.randomUUID() }),
  });
  const report = () => round.progress(op, row.confirmed.reduce((sum, digest) => sum + (sizes.get(digest) ?? 0), 0));
  report();
  try {
    for (const digest of begun.missing) {
      if (!row.putRequestIds[digest]) row = await kept.update({ putRequestIds: { ...row.putRequestIds, [digest]: crypto.randomUUID() } });
      await sendChunk(op, round, kept.names, { uploadId: begun.uploadId, chunkSha256: digest, clientRequestId: row.putRequestIds[digest] });
      row = await kept.update({ confirmed: [...row.confirmed, digest] });
      report();
    }
    await round.read(op, 'uploads.commit', { uploadId: begun.uploadId, clientRequestId: row.commitRequestId });
  } catch (error) {
    if (error instanceof CloudHostError && error.code === 'sourceChanged') return block(op, round, 'sourceChanged');
    if (!failedWith(error, RpcErrorCode.notFound)) throw error;
    await round.newUpload(op);
    return true;
  }
  await round.change(op, { event: 'uploadDone' });
  return true;
}

async function sendChunk(op: Operation, round: OperationRound, names: { serverId: string; clientRequestId: string },
  request: { uploadId: string; chunkSha256: string; clientRequestId: string }): Promise<void> {
  let header;
  try {
    header = await round.read(op, 'uploads.put', request);
  } catch (error) {
    // The server saved this chunk, and its answer did not arrive.
    if (failedWith(error, RpcErrorCode.alreadyHandled)) return;
    throw error;
  }
  await round.transfer('upload.chunk', { ...names, chunkSha256: request.chunkSha256, header });
}

/** The attachments, into the message's own folder in the cloud folder the task works in. */
export async function sendToCloudFolder(asked: Operation, round: OperationRound, folderId: string): Promise<true> {
  let op = asked;
  const kept = await uploadRow(op, round);
  let { row } = kept;
  const byContent = new Map<string, ScannedFile[]>();
  for (const file of row.attachments!.files) byContent.set(file.sha256, [...byContent.get(file.sha256) ?? [], file]);
  let sent = 0;
  for (const [sha256, files] of byContent) {
    if (!row.confirmed.includes(sha256)) {
      for (const { path } of files) {
        const file = await round.host<{ token: string; size: number; sha256: string; mtime: number; executable: boolean }>('upload.attachment', { ...kept.names, path });
        const reply = await round.ask(op, 'cloudFolders.files.put', {
          folderId, path, size: file.size, sha256: file.sha256, mtime: file.mtime, executable: file.executable,
          clientRequestId: crypto.randomUUID(), conversationId: op.subject, messageId: messageOf(op)!,
        });
        op = reply.record;
        if ('refusal' in reply) {
          if (reply.refusal.code === RpcErrorCode.nameTakenBySpelling) return block(op, round, 'nameConflict');
          throw reply.refusal;
        }
        await round.transfer('file.send', { serverId: kept.names.serverId, token: file.token, header: reply.result });
      }
      row = await kept.update({ confirmed: [...row.confirmed, sha256] });
    }
    sent += files.reduce((sum, { size }) => sum + size, 0);
    round.progress(op, sent);
  }
  await round.change(op, { event: 'uploadDone' });
  return true;
}

async function askForTask(op: Operation, round: OperationRound): Promise<true> {
  await round.prepareRun(op);
  const reply = await round.ask(op, 'tasks.create', requestParams(op));
  if ('refusal' in reply) {
    const { code } = reply.refusal;
    if (code === RpcErrorCode.uploadGone || code === RpcErrorCode.attachmentsGone) await round.newUpload(reply.record);
    // The server keeps a withdrawal of the message, so it never runs it.
    else if (code === RpcErrorCode.createAbandoned) await round.conclude(reply.record, { accepted: false, answer: { code } });
    else throw reply.refusal;
    return true;
  }
  if (!('now' in reply.result)) throw new Error('The server created the task without its record');
  await round.conclude(reply.record, { accepted: true, answer: reply.result, now: reply.result.now });
  return true;
}

/** The steps of a record that brings a message: `sendFiles` as long as some are missing on the server, then `ask`. */
export const messageStep = ({ sendFiles, ask }: Record<'sendFiles' | 'ask', (op: Operation, round: OperationRound) => Promise<true>>): OperationHandler['step'] => async (op, round) => {
  if (op.state === 'blocked' || round.stopOf(op.opId) !== undefined) return false;
  try {
    if (!op.upload || op.upload.done) return await ask(op, round);
    // The server drops the files sent before first. The end of that record goes on with this one.
    const all = await round.host<Operation[]>('operations.list');
    if (all.some(({ causeOpId }) => causeOpId === op.opId)) return false;
    return await sendFiles(op, round);
  } catch (error) {
    const refused = error instanceof CloudHostError || (error instanceof CloudRpcError && error.code !== RpcErrorCode.requestConflict);
    if (error instanceof TryAgain || !refused) throw error;
    // The record stays as it is: the person sees why, and tries again or takes the message back.
    round.stop(op, error);
    return false;
  }
};

export const stepCreateTask = messageStep({
  sendFiles: (op, round) => {
    const workspace = op.params.workspace as { kind: string; cloudFolderId?: string };
    return workspace.kind === 'cloudFolder' ? sendToCloudFolder(op, round, workspace.cloudFolderId!) : sendUpload(op, round);
  },
  ask: askForTask,
});
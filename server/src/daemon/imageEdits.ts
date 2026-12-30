import { createHash } from 'node:crypto';
import { RpcErrorCode } from '@abu/protocol';
import { WORKER_ERROR_CODES } from '@abu/protocol/worker';
import { CLOUD_ATTACHMENT_DIR, CLOUD_WORKSPACE } from '@/core/cloud/attachments';
import { refusedByService, sniffImageMime, type ImageGenFailure } from '@/core/llm/imageGen/generate';
import { imageEditCapabilities } from '@/core/media/imageEditCapabilities';
import { buildImageEditRequest } from '@/core/media/imageEditRequest';
import { imageEditFileName, imageEditRequestSchema, type ImageEditAttachment, type ImageEditRequest } from '@/types/media';
import type { EnvHandle } from '../env/driver';
import type { EgressProxy } from '../env/egressProxy';
import { RpcFailure } from '../link/rpcFailure';
import type { Store } from '../store/store';
import type { DaemonParams, DaemonResult } from '../worker/daemonChannel';
import { discardReceivedImage, keepReceivedImage, keyRemover, readImageBackends, readReceivedImage, serviceFetch, shortFailure } from './images';
import { operationState } from './waits';
import { WorkerRequestFailure } from './workerProcess';

interface ImageEditRow {
  request: string;
  state: 'submitted' | 'started' | 'completed' | 'failed';
  tool_use_id: string | null;
  output_path: string | null;
  failure: string | null;
}

function refused(message: string): WorkerRequestFailure {
  return new WorkerRequestFailure(WORKER_ERROR_CODES.requestDenied, message);
}

/**
 * Reads the image edit of a message: its pictures are attachments of the message, and its id is
 * the id of the message. Returns it with the places its pictures have in the task folder, and
 * `files`, the attachments that belong to it.
 */
export function readImageEdit(conversationId: string, messageId: string, input: unknown, attachments: readonly string[]):
  { request: ImageEditRequest; files: ReadonlySet<string> } {
  const parsed = imageEditRequestSchema.safeParse(input);
  if (!parsed.success) throw new RpcFailure(RpcErrorCode.invalidParams, `Invalid image edit: ${parsed.error.issues[0].message}`);
  if (parsed.data.id !== messageId) throw new RpcFailure(RpcErrorCode.invalidParams, 'An image edit carries the id of its message');
  const files = new Set<string>();
  const attachmentRefs = parsed.data.attachmentRefs.map(attachment => {
    const file = `${CLOUD_ATTACHMENT_DIR}/${messageId}/${imageEditFileName(attachment.kind)}`;
    if (!attachments.includes(file) || !attachment.fileRef.contentDigest) {
      throw new RpcFailure(RpcErrorCode.invalidParams, `The ${attachment.kind} image of the edit is not attached`);
    }
    files.add(file);
    return { ...attachment, fileRef: { ...attachment.fileRef, originalPath: `${CLOUD_WORKSPACE}/${file}` } };
  });
  return { request: { ...parsed.data, conversationId, messageId, attachmentRefs }, files };
}

/** Written in the transaction that accepts the message. */
export function recordImageEdit(store: Store, request: ImageEditRequest): void {
  store.db.prepare('INSERT INTO image_edits (conversation_id, request_id, request) VALUES (?, ?, ?)')
    .run(request.conversationId, request.id, JSON.stringify(request));
}

/** The message `from` is sent again as `to`: the edit it carries is one of its own, with the same pictures. */
export function resendImageEdit(store: Store, conversationId: string, from: string, to: string): void {
  const request = imageEditOf(store, conversationId, from);
  if (request) recordImageEdit(store, { ...request, id: to, messageId: to });
}

/** The image edit the message `messageId` of the conversation carries. */
export function imageEditOf(store: Store, conversationId: string, messageId: string): ImageEditRequest | undefined {
  const row = store.db.prepare('SELECT request FROM image_edits WHERE conversation_id = ? AND request_id = ?')
    .get(conversationId, messageId) as { request: string } | undefined;
  return row && imageEditRequestSchema.parse(JSON.parse(row.request));
}

/**
 * `image.edit`: sends the edit the person submitted, once. The pictures are the ones uploaded
 * with the message, checked against the digests it named. An edit that ended answers every
 * later call with its result, and one that was sent is sent again only when the person says so
 * for the same call.
 */
export async function editTaskImage({ store, proxy, handle, runId, conversationId }: {
  store: Store; proxy: Pick<EgressProxy, 'fetch'>; handle: EnvHandle; runId: string; conversationId: string;
}, params: DaemonParams<'image.edit'>): Promise<DaemonResult<'image.edit'>> {
  const { toolUseId, requestId, output } = params;
  if (operationState(store, runId, toolUseId) !== 'started') throw refused('The image request is not recorded as an operation');
  const row = store.db.prepare('SELECT request, state, tool_use_id, output_path, failure FROM image_edits WHERE conversation_id = ? AND request_id = ?')
    .get(conversationId, requestId) as unknown as ImageEditRow | undefined;
  if (!row) throw refused('No message of this conversation carries an image edit with this request id');
  if (row.state === 'completed') return { saved: row.output_path! };
  if (row.state === 'failed') return { failure: JSON.parse(row.failure!) as ImageGenFailure };

  const finish = (state: 'completed' | 'failed', outputPath: string | null, failure: ImageGenFailure | null) => {
    store.db.prepare('UPDATE image_edits SET state = ?, output_path = ?, failure = ? WHERE conversation_id = ? AND request_id = ?')
      .run(state, outputPath, failure && JSON.stringify(failure), conversationId, requestId);
  };
  const requestKey = `edit:${requestId}`;
  const save = async (bytes: Uint8Array) => {
    await handle.file.write(output.path, bytes);
    finish('completed', output.shown, null);
    discardReceivedImage(store, conversationId, requestKey);
    return { saved: output.shown };
  };
  const fail = (failure: ImageGenFailure) => {
    const short = shortFailure(failure);
    finish('failed', null, short);
    return { failure: short };
  };
  // The picture belongs to the edit, so any call may put it into the task folder.
  const received = readReceivedImage(store, conversationId, requestKey);
  if (received) return save(received.bytes);
  if (row.state === 'started' && row.tool_use_id !== toolUseId) return { submitted: true };

  const request = imageEditRequestSchema.parse(JSON.parse(row.request));
  const backend = readImageBackends(store).find(({ id }) => id === request.backendId) ?? null;
  const capability = imageEditCapabilities(backend);
  if (!backend?.apiKey || !capability.whole || capability.profileVersion !== request.capabilityVersion) {
    throw refused('The image service this edit was made for is not available on the server');
  }
  const images: Partial<Record<ImageEditAttachment['kind'], string>> = {};
  for (const { kind, fileRef } of request.attachmentRefs) {
    const bytes = await handle.file.read({ root: 'workspace', path: fileRef.originalPath.slice(CLOUD_WORKSPACE.length + 1) });
    if (createHash('sha256').update(bytes).digest('hex') !== fileRef.contentDigest) throw refused(`The ${kind} image of this edit has changed`);
    if (bytes.byteLength > capability.maxBytes) throw refused(`The ${kind} image of this edit exceeds the limit of the image service`);
    images[kind] = `data:image/png;base64,${Buffer.from(bytes).toString('base64')}`;
  }
  const { url, body } = buildImageEditRequest(backend, request, images);

  // Two calls can read the edit at the same time: the one whose claim is written sends it.
  const claimed = store.db.prepare(`UPDATE image_edits SET state = 'started', tool_use_id = ?
    WHERE conversation_id = ? AND request_id = ? AND (state = 'submitted' OR tool_use_id = ?)`).run(toolUseId, conversationId, requestId, toolUseId);
  if (!claimed.changes) return { submitted: true };
  const response = await serviceFetch(proxy, toolUseId, keyRemover(backend))(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${backend.apiKey}` }, body: JSON.stringify(body),
  }).then(undefined, (error: unknown) => {
    // The request did not leave the server, so another call may send it.
    if (error instanceof Error && 'code' in error && error.code === WORKER_ERROR_CODES.requestDenied) {
      store.db.prepare("UPDATE image_edits SET state = 'submitted', tool_use_id = NULL WHERE conversation_id = ? AND request_id = ?").run(conversationId, requestId);
    }
    throw error;
  });
  if (response.status >= 500) {
    throw new WorkerRequestFailure(WORKER_ERROR_CODES.outcomeUnknown, `Image service returned HTTP ${response.status}`);
  }
  if (!response.ok) return fail(refusedByService(backend, response.status, await response.text()));
  const answer = await response.json() as { data?: Array<{ b64_json?: string | null }> | null };
  const bytes = Buffer.from(answer.data?.[0]?.b64_json ?? '', 'base64');
  if (!sniffImageMime(bytes)) return fail({ kind: 'noImageData' });
  keepReceivedImage(store, conversationId, requestKey, bytes, { references: 0 });
  return save(bytes);
}

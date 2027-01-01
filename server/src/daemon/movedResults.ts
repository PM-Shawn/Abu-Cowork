import { createHash } from 'node:crypto';
import { closeSync, lstatSync, openSync, readFileSync, readSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { RpcErrorCode, type SavedResult } from '@abu/protocol';
import { CLOUD_ATTACHMENT_DIR, isSavedResultName, SAVED_RESULTS_GROUP } from '@/core/cloud/attachments';
import { createConversationPaths } from '@/core/session/conversationPaths';
import { placeResults, savedResultNames } from '@/core/session/movedResults';
import { RpcFailure } from '../link/rpcFailure';
import { storageOperation, type Store } from '../store/store';
import { INCOMING, renameAfterCommit } from './fileOps';
import { inFolder } from './heldFolder';
import { conversationDirectory, makeDirectory } from './runState';
import { workspaceDirectory } from './workspaces';

// The results a conversation saved as files go with it, in both directions.

type Records = Parameters<typeof placeResults>[0];

const resultsDirectory = (store: Store, conversationId: string): string => createConversationPaths(store.dataDir).resultsDir(conversationId);

/**
 * Takes the results a computer uploaded with its conversation into the conversation's own folder,
 * within the caller's transaction, and returns the records with their places there. Each file is
 * in place once the transaction commits; `written` gets its name until then. The upload keeps no
 * copy, so a task never finds them among its files.
 */
export function takeMovedResults<Files extends Records>(store: Store, conversationId: string, uploadId: string | undefined, files: Files, written: string[]): Files {
  const prefix = `${CLOUD_ATTACHMENT_DIR}/${SAVED_RESULTS_GROUP}/`;
  const sent = uploadId === undefined ? []
    : store.db.prepare('DELETE FROM file_manifests WHERE workspace_id = ? AND substr(path, 1, ?) = ? RETURNING path').all(uploadId, prefix.length, prefix)
      .map(row => String(row.path).slice(prefix.length));
  if (!sent.every(isSavedResultName)) throw new RpcFailure(RpcErrorCode.invalidParams, 'The upload holds a saved result without a valid name');
  if (sent.length > 0) {
    const root = workspaceDirectory(store.dataDir, 'upload', uploadId!);
    const directory = conversationDirectory(store.dataDir, conversationId);
    makeDirectory(resultsDirectory(store, conversationId), 0o700);
    inFolder(root, [CLOUD_ATTACHMENT_DIR, SAVED_RESULTS_GROUP], () => {
      for (const name of sent) {
        written.push(name + INCOMING);
        storageOperation('Save a moved result', () => writeFileSync(join(directory, name + INCOMING), readFileSync(name), { mode: 0o600, flush: true }));
        renameAfterCommit(store, conversationId, name + INCOMING, `results/${name}`);
      }
    });
    store.afterCommit(() => storageOperation('Remove uploaded results', () =>
      inFolder(root, [CLOUD_ATTACHMENT_DIR], () => rmSync(SAVED_RESULTS_GROUP, { recursive: true, force: true }), { unavailable: () => undefined })));
  }
  return placeResults(files, { conversationId, directory: resultsDirectory(store, conversationId), held: new Set(sent) });
}

function resultFile(store: Store, conversationId: string, name: string): string | undefined {
  const file = join(resultsDirectory(store, conversationId), name);
  return lstatSync(file, { throwIfNoEntry: false })?.isFile() ? file : undefined;
}

/** The saved results that go along with a conversation moving to a computer: those its records refer to and the server has. */
export function movedResults(store: Store, conversationId: string, files: Records): SavedResult[] {
  return savedResultNames(files, conversationId).flatMap((name) => {
    const file = resultFile(store, conversationId, name);
    if (file === undefined) return [];
    const data = readFileSync(file);
    // A write that was cut off left nothing to take along.
    if (data.length === 0) return [];
    return [{ name, size: data.length, sha256: createHash('sha256').update(data).digest('hex') }];
  });
}

/** One part of a saved result, from `offset` on. */
export function readMovedResult(store: Store, conversationId: string, name: string, offset: number, limit: number): { data: string; nextOffset: number | null } {
  const file = isSavedResultName(name) ? resultFile(store, conversationId, name) : undefined;
  if (file === undefined) throw new RpcFailure(RpcErrorCode.notFound, 'The conversation has no such saved result');
  const size = lstatSync(file).size;
  if (offset > size) throw new RpcFailure(RpcErrorCode.invalidParams, 'The offset is past the end of the saved result');
  const data = Buffer.alloc(Math.min(limit, size - offset));
  const fd = openSync(file, 'r');
  try {
    for (let read = 0; read < data.length;) {
      const count = readSync(fd, data, read, data.length - read, offset + read);
      if (count === 0) throw new Error('The saved result changed while it was read');
      read += count;
    }
  } finally {
    closeSync(fd);
  }
  const end = offset + data.length;
  return { data: data.toString('base64'), nextOffset: end < size ? end : null };
}

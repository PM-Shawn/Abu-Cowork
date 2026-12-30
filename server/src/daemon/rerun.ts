import { constants,createWriteStream, existsSync, lstatSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createHash, randomUUID } from 'node:crypto';
import { attachmentsDigestSource, methods, portablePathKey, RpcErrorCode, type InputAttachment, type RerunPlan } from '@abu/protocol';
import type { z } from 'zod';
import { CLOUD_ATTACHMENT_DIR, CLOUD_WORKSPACE, messageWithAttachments } from '@/core/cloud/attachments';
import { getMessageText } from '@/core/context/contextUtils';
import { createLedgerEvent } from '@/core/session/messageLedger';
import type { Message } from '@/types';
import { redoScope } from '@/utils/rewindImpact';
import { backupBusy } from '../backup/operation';
import { shareDescriptor } from '../env/taskAccess';
import { RetryableRpcFailure, RpcFailure } from '../link/rpcFailure';
import type { MethodContext, MethodRouter } from '../link/session';
import { storageOperation, type Store } from '../store/store';
import { Conclusion, UnrecordedAnswer } from './commandAnswers';
import { confirmPlace, conversationNow, requireHere } from './conversationNow';
import { INCOMING, renameAfterCommit, requireFinishedFileOps } from './fileOps';
import { LEDGER_FILENAME, readConversationGoal } from './goals';
import { inFolder, requireEntryName } from './heldFolder';
import { digestOfInput, findInput, inputOrigin, openInputs, removeInputs, requireNotRevoked } from './inputs';
import { keepMessageFiles, recordMessageFiles, releaseMessageFiles, removeMessageFiles } from './messageFiles';
import { requireNotMoving } from './moves';
import { activeConversationRun } from './queue';
import { assessRestore, endRestore, registerRestoreMethods, requireRestorable, restoreFiles, settleRestore } from './rerunRestore';
import { openInFolder } from './results';
import type { RunService } from './runs';
import { conversationDirectory } from './runState';
import { savedMessages } from './startFile';
import {
  attachmentRecords, attachmentsGone, cloudConversationWorkspace, rejectReservedConversationId, requireAttachmentFiles, sameDigest, sendAttachments,
  type ConversationWorkspace,
} from './workspaces';

// `tasks.rerun`: a message of the person and all that follows it leave a cloud conversation, and the
// message made from it runs in their place. The files the new message keeps are copied before the
// command, under the new message, so the command itself only records.

type RerunParams = z.output<(typeof methods)['tasks.rerun']['params']>;
interface Version { seq: number; contentRevision: number }

function versionOf(store: Store, conversationId: string): Version {
  const row = store.db.prepare(`SELECT COALESCE(h.seq, 0) AS seq, c.content_revision AS contentRevision
    FROM conversations c LEFT JOIN conversation_heads h ON h.conversation_id = c.id WHERE c.id = ?`).get(conversationId)!;
  return { seq: Number(row.seq), contentRevision: Number(row.contentRevision) };
}

/** Refuses a conversation that moves or still has something to run. */
function requireIdle(store: Store, conversationId: string): void {
  requireNotMoving(store, conversationId);
  const writing = store.db.prepare('SELECT 1 FROM conversation_heads WHERE conversation_id = ? AND writing_run_id IS NOT NULL').get(conversationId);
  if (writing || activeConversationRun(store, conversationId) || openInputs(store, conversationId).length > 0
    || readConversationGoal(store, conversationId)?.state.phase === 'active') {
    throw new RetryableRpcFailure(RpcErrorCode.conversationBusy, 'The conversation still has something to run');
  }
}

/** The messages of the conversation, and where the ones that leave with `fromMessageId` begin. */
function cutAt(store: Store, conversationId: string, fromMessageId: string): { messages: Message[]; at: number } {
  const messages = savedMessages(store, conversationId);
  const at = messages.findIndex(({ id }) => id === fromMessageId);
  const from = messages[at];
  if (from?.role !== 'user' || from.steered || from.isSystem) {
    throw new RpcFailure(RpcErrorCode.invalidParams, 'The conversation has no such message of the person to run again from');
  }
  return { messages, at };
}

/** What the request may do now (`cutAt`). `version` is the conversation's before this request. */
function cutOf(store: Store, deviceId: string, params: RerunParams, version: Version): { messages: Message[]; at: number } {
  const { conversationId, fromMessageId, record } = params;
  requireHere(store, conversationId);
  requireNotRevoked(store, deviceId, conversationId, record.messageId);
  if (version.seq !== params.version.seq || version.contentRevision !== params.version.contentRevision) {
    throw new RpcFailure(RpcErrorCode.requestConflict, 'The conversation has changed since the person saw it');
  }
  requireIdle(store, conversationId);
  if (findInput(store, conversationId, record.messageId)) throw new RpcFailure(RpcErrorCode.invalidParams, 'Duplicate input');
  if (!sameDigest(record.digest, digestOfInput(record.body!.content, record.attachments))) {
    throw new RpcFailure(RpcErrorCode.invalidParams, 'The record is not of this message');
  }
  return cutAt(store, conversationId, fromMessageId);
}

/** The bytes of a file as they pass, checked at the end against what the message says about it. */
function checked({ name, size, sha256 }: InputAttachment): Transform {
  const hash = createHash('sha256');
  let read = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      read += chunk.length;
      hash.update(chunk);
      done(null, chunk);
    },
    flush(done) {
      done(read === size && sameDigest(hash.digest('hex'), sha256) ? null : attachmentsGone(`The file ${name} has changed`));
    },
  });
}

/**
 * Copies a file of an earlier message into the folder of the new one, which this request made.
 * Returns whether the file is executable.
 */
async function copyFile(root: string, path: string, messageId: string, file: InputAttachment): Promise<boolean> {
  const folders = path.split('/');
  const name = folders.pop()!;
  requireEntryName(name);
  requireEntryName(file.name);
  if (folders[0] !== CLOUD_ATTACHMENT_DIR) throw new RpcFailure(RpcErrorCode.invalidParams, `${path} is not a file of a message`);
  const gone = (): never => { throw attachmentsGone(`The file ${path} is not here any more`); };
  inFolder(root, folders, () => {
    const stat = lstatSync(name, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.nlink !== 1 || stat.size !== file.size) gone();
  }, { unavailable: gone });
  const { handle, mode } = await openInFolder(root, folders, name, path);
  try {
    const executable = (mode & 0o100) !== 0;
    const fd = inFolder(root, [CLOUD_ATTACHMENT_DIR, messageId], () => {
      const made = openSync(file.name, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o660);
      shareDescriptor(made, executable);
      return made;
    }, { create: true });
    // One byte more than the message names tells a file that has grown.
    await pipeline(handle.createReadStream({ start: 0, end: file.size, autoClose: false }), checked(file), createWriteStream('', { fd, flush: true }));
    return executable;
  } finally {
    await handle.close();
  }
}

/** Whether the files were uploaded for the new message, as those of a message sent later are. */
function isUploaded({ record: { messageId }, attachments = [] }: RerunParams): boolean {
  return attachments.some(({ path }) => path.startsWith(`${CLOUD_ATTACHMENT_DIR}/${messageId}/`));
}

function requireUploaded(store: Store, workspace: ConversationWorkspace, { record, attachments }: RerunParams): void {
  const files = attachmentRecords(store, workspace, sendAttachments(store, workspace, record.messageId, attachments!.map(({ path }) => path)));
  if (attachmentsDigestSource(record.attachments) !== attachmentsDigestSource(files)) {
    throw new RpcFailure(RpcErrorCode.invalidParams, 'The record is not of this message');
  }
}

/** Records the copies as files the conversation has from a computer, so they are no results of the task. */
function recordCopies(store: Store, deviceId: string, { kind, id }: ConversationWorkspace, conversationId: string, messageId: string,
  files: readonly InputAttachment[], executable: readonly boolean[]): void {
  files.forEach(({ name, size, sha256 }, index) => {
    const path = `${CLOUD_ATTACHMENT_DIR}/${messageId}/${name}`;
    if (kind === 'cloudFolder') {
      store.db.prepare(`INSERT INTO cloud_folder_puts (device_id, request_id, folder_id, path, sha256, size, transfer_id, state, temp_name, conversation_id, message_id)
        VALUES (?, ?, ?, ?, ?, ?, '', 'published', NULL, ?, ?)`).run(deviceId, randomUUID(), id, path, sha256.toLowerCase(), size, conversationId, messageId);
    } else {
      store.db.prepare(`INSERT INTO file_manifests (workspace_id, path, kind, size, sha256, mtime, executable) VALUES (?, ?, 'file', ?, ?, ?, ?)`)
        .run(id, path, size, sha256.toLowerCase(), store.now(), Number(executable[index]));
    }
  });
}

/** The person's messages among `messages`, by the ids the server took them under. */
function inputsAmong(messages: readonly Message[]): { id: string; content: string }[] {
  return messages.filter(({ role, isSystem }) => role === 'user' && !isSystem)
    .map(message => ({ id: message.steered ? message.id.replace(/^steer-/u, '') : message.id, content: getMessageText(message.content) }));
}

/** The messages whose folder may hold files of the messages `ids`: a message sent again reads those of the one it was made from. */
function fileOwners(store: Store, conversationId: string, ids: readonly string[]): Set<string> {
  return new Set(ids.flatMap(id => {
    const row = findInput(store, conversationId, id);
    return [id, ...(row ? inputOrigin(row).filter(origin => origin.conversationId === conversationId).map(({ messageId }) => messageId) : [])];
  }));
}

/** Writes the message file without the messages from `from` on; it takes its place once the command has committed. */
function cutMessages(store: Store, conversationId: string, from: string, last: string | undefined): { fromLine: number; line: string } {
  const directory = conversationDirectory(store.dataDir, conversationId);
  const path = join(directory, LEDGER_FILENAME);
  const text = existsSync(path) ? storageOperation('Read saved messages', () => readFileSync(path, 'utf8')) : '';
  const kept = text && !text.endsWith('\n') ? `${text}\n` : text;
  const line = JSON.stringify(
    createLedgerEvent('msg.truncate', { id: `trunc-${randomUUID()}`, timestamp: store.now(), from, ...(last !== undefined && { pid: last }) }));
  storageOperation('Write saved messages', () => writeFileSync(path + INCOMING, `${kept}${line}\n`, { mode: 0o600, flush: true }));
  renameAfterCommit(store, conversationId, LEDGER_FILENAME + INCOMING, LEDGER_FILENAME);
  return { fromLine: kept.split('\n').length - 1, line };
}

export function registerRerunMethods(router: MethodRouter, store: Store, runs: () => RunService, freeBytes: () => number): void {
  for (const method of ['tasks.rerun', 'tasks.rerunPlan'] as const) {
    router.guard(method, ({ conversationId }) => {
      rejectReservedConversationId(conversationId);
      requireFinishedFileOps(store, conversationId);
    });
  }

  async function planOf(deviceId: string, conversationId: string, fromMessageId: string): Promise<RerunPlan> {
    requireHere(store, conversationId);
    requireIdle(store, conversationId);
    // Read first: a request with this version is refused when anything has changed since.
    const version = versionOf(store, conversationId);
    const { loopIds, laterTurnsCount } = redoScope(cutAt(store, conversationId, fromMessageId).messages, fromMessageId);
    const { restorable, wontRestore } = await assessRestore(store, runs().turnRecords, deviceId, conversationId, loopIds);
    return {
      version, laterTurns: laterTurnsCount, wontRestore,
      willRestore: restorable.map(({ path, before, target }) => ({ path, exists: before.kind === 'file', target })),
    };
  }
  router.register('tasks.rerunPlan', ({ conversationId, fromMessageId }, { device: { deviceId } }) => planOf(deviceId, conversationId, fromMessageId));

  /**
   * Makes the copies of the files the new message keeps, then restores the files the person chose.
   * Whatever the request does not take effect with goes again, or back.
   */
  async function prepare(params: RerunParams, context: MethodContext): Promise<boolean[] | undefined> {
    const { deviceId } = context.device;
    const { conversationId, fromMessageId, restore, clientRequestId: requestId } = params;
    const check = () => cutOf(store, deviceId, params, versionOf(store, conversationId));
    const { messages } = check();
    if (restore) requireRestorable(store, conversationId);
    const executable = isUploaded(params) ? undefined : await copyAttachments(params, context);
    if (!restore) return executable;

    const request = { conversationId, deviceId, requestId };
    context.afterTransaction!(() => endRestore(store, request));
    const outcome = await restoreFiles(store, runs().turnRecords, request, redoScope(messages, fromMessageId).loopIds, restore.paths, freeBytes(), () => {
      check();
      requireRestorable(store, conversationId);
    });
    if (outcome === 'restored') return executable;
    const answered = () => ({ replayed: false, now: conversationNow(store, deviceId, conversationId) });
    if (outcome === 'changed') {
      const plan = await planOf(deviceId, conversationId, fromMessageId);
      throw new UnrecordedAnswer(() => ({ outcome: 'filesChanged', plan, ...answered() }));
    }
    throw new UnrecordedAnswer(() => ({ outcome: 'restoreFailed', notDone: [outcome.failed], ...answered() }));
  }

  /** Without a message that names them the copies go again. Returns which of them are executable. */
  async function copyAttachments(params: RerunParams, { afterTransaction }: MethodContext): Promise<boolean[]> {
    const { conversationId, record: { messageId, attachments: files }, attachments = [] } = params;
    if (files.length === 0) return [];
    if (new Set(files.map(({ name }) => portablePathKey(name))).size < files.length) {
      throw new RpcFailure(RpcErrorCode.invalidParams, 'Two attachments have one name');
    }
    if (files.reduce((sum, { size }) => sum + size, 0) > freeBytes()) {
      throw new RetryableRpcFailure(RpcErrorCode.diskFull, 'Not enough space on the server');
    }
    // What an attempt the daemon did not finish left behind.
    if (store.db.prepare('SELECT 1 FROM attachment_messages WHERE conversation_id = ? AND message_id = ?').get(conversationId, messageId)) {
      if (backupBusy(store)) throw new RetryableRpcFailure(RpcErrorCode.maintenance, 'A backup is in progress');
      removeMessageFiles(store, conversationId, messageId);
    }
    recordMessageFiles(store, conversationId, messageId, null);
    afterTransaction!(() => {
      if (!findInput(store, conversationId, messageId)) store.transaction(() => releaseMessageFiles(store, conversationId, messageId));
    });
    const { root } = cloudConversationWorkspace(store, conversationId)!;
    const executable: boolean[] = [];
    for (const [index, file] of files.entries()) executable.push(await copyFile(root, attachments[index].path, messageId, file));
    return executable;
  }

  router.registerPreparedCommand('tasks.rerun', ({ conversationId }) => ({ conversationId, kind: 'rerun' }), prepare,
    (params, { device: { deviceId } }, executable) => {
      const { conversationId, fromMessageId, record, seenFact, restore, clientRequestId } = params;
      const { messageId, attachments: files } = record;
      // The command has its own number already.
      const { seq, contentRevision } = versionOf(store, conversationId);
      const { messages, at } = cutOf(store, deviceId, params, { seq: seq - 1, contentRevision: contentRevision - 1 });
      const workspace = cloudConversationWorkspace(store, conversationId)!;
      if (!executable) requireUploaded(store, workspace, params);
      else if (files.length > 0) requireAttachmentFiles(workspace.root, messageId, files.map(({ name }) => name));

      const { fromLine, line } = cutMessages(store, conversationId, fromMessageId, messages[at - 1]?.id);
      const leaving = inputsAmong(messages.slice(at));
      const stillRead = fileOwners(store, conversationId, inputsAmong(messages.slice(0, at)).map(({ id }) => id));
      const unread = [...fileOwners(store, conversationId, leaving.map(({ id }) => id))].filter(id => !stillRead.has(id));
      removeInputs(store, conversationId, leaving);
      for (const id of unread) releaseMessageFiles(store, conversationId, id);

      const { content, timestamp } = record.body!;
      runs().enqueue({
        conversationId, source: 'user', hidden: false, createdByDeviceId: deviceId, queuedInput: { id: messageId, timestamp },
        message: messageWithAttachments(content, files.map(({ name }) => `${CLOUD_WORKSPACE}/${CLOUD_ATTACHMENT_DIR}/${messageId}/${name}`)),
        content, attachments: files, origin: record.origin, seenFact, broughtBy: { deviceId, requestId: clientRequestId, kind: 'rerun' },
      }, () => {
        confirmPlace(store, conversationId);
        runs().completeRunSettings(conversationId);
      });
      if (files.length > 0) {
        if (executable) recordCopies(store, deviceId, workspace, conversationId, messageId, files, executable);
        keepMessageFiles(store, conversationId, messageId);
      }
      if (restore) settleRestore(store, { conversationId, deviceId, requestId: clientRequestId });
      runs().turnRecords.forget(conversationId, redoScope(messages, fromMessageId).loopIds);
      runs().lineAdded(conversationId, fromLine, line);
      return new Conclusion({ outcome: 'accepted', messageId });
    });
  registerRestoreMethods(router, store);
}

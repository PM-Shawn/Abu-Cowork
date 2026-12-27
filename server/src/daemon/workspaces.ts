import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { attachmentsDigestSource, methods, portablePathKey, RpcErrorCode, runFailureReason, type InputAttachment } from '@abu/protocol';
import type { z } from 'zod';
import { CLOUD_ATTACHMENT_DIR, CLOUD_WORKSPACE, firstMessageFiles, isAttachmentName, messageWithAttachments } from '@/core/cloud/attachments';
import { isConversationId } from '@/core/session/conversationPaths';
import { requestDigest } from '../link/idempotency';
import type { MethodRouter, SessionRegistry } from '../link/session';
import { RetryableRpcFailure, RpcFailure } from '../link/rpcFailure';
import { DATA_EPOCH_SQL } from '../store/settings';
import type { Store } from '../store/store';
import { environmentId, isReservedEnvironmentId, type Workspace } from '../env/driver';
import { Conclusion } from './commandAnswers';
import { isRevokedRequest, recordedCommand } from './conversationLog';
import { commandAnswer, refusalCodeOf } from './deviceCommands';
import { confirmPlace, conversationNow, isDeleted } from './conversationNow';
import { inFolder } from './heldFolder';
import { digestOfInput, requireNotRevoked } from './inputs';
import { keepMessageFiles, leavingMessageFiles } from './messageFiles';
import { normalizeObjective } from '@/core/goal/goalTransitions';
import { readConversationGoal } from './goals';
import { readImageEdit, recordImageEdit } from './imageEdits';
import { moveStageOf, requireNotMoving, unfinishedMove } from './moves';
import { handedInputsFor, queuedInputsFor, queuePositions, runInputId } from './queue';
import { currentWait } from './waits';
import { requireTeam, teamLabel } from './teams';
import { readTurnResult } from './turnResult';
import type { RunService } from './runs';
import { isSteerableText } from '@/core/agent/userInputQueue';
import { makeDirectory } from './runState';

type WorkspaceKind = Workspace['kind'];
type CreateParams = z.output<(typeof methods)['tasks.create']['params']>;
type SendParams = z.output<(typeof methods)['tasks.send']['params']>;
type CompactParams = z.output<(typeof methods)['tasks.compact']['params']>;
type ConversationItem = z.input<(typeof methods)['conversations.list']['result']>['items'][number];

/** Rejects a conversation or workspace id in a namespace of environments that belong to no conversation. */
export function rejectReservedConversationId(id: string): void {
  if (isReservedEnvironmentId(id)) {
    throw new RpcFailure(RpcErrorCode.invalidParams, 'Invalid conversation id');
  }
}

/**
 * An SQL condition on a row of `uploads`: the computer that began the upload gave it up
 * (`uploads.abort`, recorded in `abandoned_uploads`, or `uploads.release`, in `released_uploads`).
 * Its files stay while a backup in progress reads them, or until the first upload sweep of data a
 * restore put in place; no request uses it meanwhile.
 */
export const GIVEN_UP_UPLOAD = `(EXISTS (SELECT 1 FROM abandoned_uploads a
  WHERE a.device_id = uploads.device_id AND a.upload_id = uploads.id)
  OR EXISTS (SELECT 1 FROM released_uploads r
  WHERE r.device_id = uploads.device_id AND r.begin_request_id = uploads.client_request_id))`;

/**
 * Gives the folder `uploadId` that `deviceId` committed to the conversation `conversationId`, for
 * `tasks.create` and `handoff.toCloud`: a folder that is committed, that no task took yet and that
 * the computer did not give up. False when the upload is no such folder.
 */
export function takeUpload(store: Store, deviceId: string, uploadId: string, conversationId: string): boolean {
  rejectReservedConversationId(uploadId);
  return store.db.prepare(`UPDATE uploads SET target_id = ? WHERE id = ? AND device_id = ? AND state = 'committed' AND target_id IS NULL
    AND NOT ${GIVEN_UP_UPLOAD}`).run(conversationId, uploadId, deviceId).changes > 0;
}

/**
 * `takeUpload` with the reason when it takes nothing. A computer that names the folder by its
 * `manifestDigest` gets the retryable `uploadGone` for one that is not here, and uploads it again.
 */
export function takeUploadedFolder(store: Store, deviceId: string, conversationId: string,
  { uploadId, manifestDigest }: { uploadId: string; manifestDigest?: string }): void {
  if (takeUpload(store, deviceId, uploadId, conversationId)) {
    if (manifestDigest === undefined) return;
    const { manifest_digest: held } = store.db.prepare('SELECT manifest_digest FROM uploads WHERE id = ?').get(uploadId) as { manifest_digest: string };
    if (!sameDigest(held, manifestDigest)) throw new RpcFailure(RpcErrorCode.invalidParams, 'The uploaded folder is another one');
    return;
  }
  const upload = store.db.prepare(`SELECT device_id, state FROM uploads WHERE id = ? AND NOT ${GIVEN_UP_UPLOAD}`).get(uploadId) as
    { device_id: string; state: string } | undefined;
  const own = upload?.device_id === deviceId;
  if (manifestDigest !== undefined && (!own || upload.state === 'committed')) {
    throw new RetryableRpcFailure(RpcErrorCode.uploadGone, 'The uploaded folder is not here any more');
  }
  if (!own) throw new RpcFailure(RpcErrorCode.notFound, 'Upload not found');
  if (upload.state !== 'committed') throw new RetryableRpcFailure(RpcErrorCode.invalidParams, 'The upload is not committed');
  throw new RpcFailure(RpcErrorCode.invalidParams, 'The upload already belongs to a task');
}

/** Whether the conversation works in a cloud folder that was deleted. */
export function cloudFolderDeleted(store: Store, conversationId: string): boolean {
  return store.db.prepare(`SELECT 1 FROM conversations c JOIN cloud_folders f ON f.id = c.workspace_id
    WHERE c.id = ? AND c.workspace_kind = 'cloudFolder' AND f.deleted_at IS NOT NULL`).get(conversationId) !== undefined;
}

/** The folder a task works in: what the task environment mounts at `/workspace`. */
export function workspaceDirectory(dataDir: string, kind: WorkspaceKind, id: string): string {
  if (kind !== 'cloudFolder') rejectReservedConversationId(id);
  return join(dataDir, kind === 'cloudFolder' ? 'cloud-folders' : 'workspaces', environmentId(id));
}

/** The name a path compares by: two names that are one name in NFC are the same file. */
export function nameKey(name: string): string {
  return name.normalize('NFC');
}

/**
 * The absolute path of an existing `path` inside `root`, each name matched by `nameKey`, so a
 * name the computer spells in NFC finds the file the task spelled in NFD. Every folder on the
 * way is a real folder, so a link the task made can't lead a read or a write out of the task's
 * folder; a name that matches two entries is refused.
 */
export function resolveInside(root: string, path: string): string {
  return join(root, ...namesInside(root, path));
}

/** The names of an existing `path` inside `root` as the disk spells them (`resolveInside`). */
export function namesInside(root: string, path: string): string[] {
  const parts = path.split('/');
  let current = root;
  return parts.map((part, index) => {
    const key = nameKey(part);
    const names = readdirSync(current).filter((name) => nameKey(name) === key);
    if (names.length === 0) throw new RpcFailure(RpcErrorCode.notFound, 'File not found');
    if (names.length > 1) throw new RpcFailure(RpcErrorCode.invalidParams, `${path} names more than one file`);
    current = join(current, names[0]);
    if (index < parts.length - 1 && !lstatSync(current).isDirectory()) {
      throw new RpcFailure(RpcErrorCode.invalidParams, `${path} is not inside a folder`);
    }
    return names[0];
  });
}

/** Refuses `name` when `names` hold another spelling of it that some computer takes for the same file. */
export function spelledAsIs(names: string[], name: string, path: string): void {
  const key = portablePathKey(name);
  const other = names.find((entry) => entry !== name && portablePathKey(entry) === key);
  if (other !== undefined) throw new RpcFailure(RpcErrorCode.nameTakenBySpelling, `${path} and ${other} are one name on some computers`);
}

/** The message folder of an attachment sent after the first message: `.abu-attachments/<group>/<name>`, else -32602. */
export function attachmentGroup(path: string): string {
  const parts = path.split('/');
  if (parts.length !== 3 || parts[0] !== CLOUD_ATTACHMENT_DIR || !isAttachmentName(parts[1]) || !isAttachmentName(parts[2])) {
    throw new RpcFailure(RpcErrorCode.invalidParams, `${path} is not an attachment path`);
  }
  return parts[1];
}

export interface ConversationWorkspace { kind: WorkspaceKind; id: string; root: string }

/** The folder a cloud conversation that is not deleted works in; `undefined` for any other id. */
export function cloudConversationWorkspace(store: Store, conversationId: string): ConversationWorkspace | undefined {
  const row = store.db.prepare("SELECT workspace_kind, workspace_id FROM conversations WHERE id = ? AND location = 'cloud' AND deleted_at IS NULL")
    .get(conversationId) as { workspace_kind: WorkspaceKind | null; workspace_id: string | null } | undefined;
  if (!row) return undefined;
  const kind = row.workspace_kind ?? 'empty';
  const id = row.workspace_id ?? conversationId;
  return { kind, id, root: workspaceDirectory(store.dataDir, kind, id) };
}

/** In a statement about a row of `conversations`: its last run that ended with results, or NULL. */
export const LAST_ENDED_RUN_SQL = `(SELECT r.id FROM runs r WHERE r.conversation_id = conversations.id AND r.ended_at IS NOT NULL
  AND r.compaction IS NULL ORDER BY r.rowid DESC LIMIT 1)`;

/**
 * A run of a task whose folder came from a computer ended: that computer has results to write
 * back (tech plan §11.2). Each end is a new revision of the results: a receipt for an earlier
 * list of them changes nothing. Runs in the transaction that records the end.
 */
export function markWriteBackPending(store: Store, conversationId: string): void {
  store.db.prepare(`UPDATE conversations SET write_back_pending = 1, result_revision = result_revision + 1
    WHERE id = ? AND workspace_kind = 'upload' AND origin_device_id IS NOT NULL`).run(conversationId);
}

function titleOf(message: string): string {
  const line = message.trim().split('\n')[0].trim();
  return [...line].slice(0, 60).join('');
}

/** The ids a computer gave a task and its first message, and what its files hold (servers advertising `inputs`). */
interface NamedTask { conversationId: string; messageId: string; attachmentsDigest: string }

function namedTask({ conversationId, messageId, attachmentsDigest }: CreateParams): NamedTask | undefined {
  return conversationId === undefined || messageId === undefined || attachmentsDigest === undefined
    ? undefined : { conversationId, messageId, attachmentsDigest };
}

export function sameDigest(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

export function attachmentsGone(message: string): RpcFailure {
  return new RetryableRpcFailure(RpcErrorCode.attachmentsGone, message);
}

export function createTasks(store: Store, runs: () => RunService, sessions?: SessionRegistry) {
  /** Refuses to make a task under ids that are taken, were deleted or whose message the computer took back. */
  function requireNewTask(deviceId: string, { conversationId, messageId }: NamedTask): void {
    requireNotRevoked(store, deviceId, conversationId, messageId);
    if (isDeleted(store, conversationId)) throw new RpcFailure(RpcErrorCode.notFound, 'The conversation was deleted');
    if (store.db.prepare('SELECT 1 FROM conversations WHERE id = ? UNION ALL SELECT 1 FROM commands WHERE conversation_id = ?')
      .get(conversationId, conversationId)) {
      throw new RetryableRpcFailure(RpcErrorCode.requestConflict, 'The conversation id is already used');
    }
  }

  /** The files of the first message, checked against what the computer says it sent. */
  function firstAttachments(params: CreateParams, task: NamedTask): InputAttachment[] {
    const { workspace } = params;
    if (workspace.kind === 'cloudFolder') {
      const files = putAttachments(store, workspace.cloudFolderId, task);
      if (!sameDigest(digestOfAttachments(files), task.attachmentsDigest)) throw attachmentsGone('The files of the message are not here');
      return files;
    }
    const files = workspace.kind === 'upload'
      ? firstMessageFiles(store.db.prepare('SELECT kind, path, size, sha256 FROM file_manifests WHERE workspace_id = ?')
        .all(workspace.uploadId) as Array<{ kind: string; path: string; size: number; sha256: string }>)
        .map(({ name, size, sha256 }) => ({ name, size, sha256 }))
      : [];
    if (!sameDigest(digestOfAttachments(files), task.attachmentsDigest)) {
      throw new RpcFailure(RpcErrorCode.invalidParams, 'The attachments are not those of the uploaded folder');
    }
    return files;
  }

  function workspaceFor(deviceId: string, conversationId: string, workspace: CreateParams['workspace']): { kind: WorkspaceKind; id: string } {
    if (workspace.kind === 'upload') {
      takeUploadedFolder(store, deviceId, conversationId, workspace);
      return { kind: 'upload', id: workspace.uploadId };
    }
    if (workspace.kind === 'cloudFolder') {
      const folder = store.db.prepare('SELECT id FROM cloud_folders WHERE id = ? AND deleted_at IS NULL').get(workspace.cloudFolderId);
      if (!folder) throw new RpcFailure(RpcErrorCode.notFound, 'Cloud folder not found');
      return { kind: 'cloudFolder', id: workspace.cloudFolderId };
    }
    store.afterCommit(() => {
      makeDirectory(workspaceDirectory(store.dataDir, 'empty', conversationId), 0o770);
    }, 'storage');
    return { kind: 'empty', id: conversationId };
  }

  /**
   * The task a `tasks.create` of `deviceId` with this `clientRequestId` made, deleted or not, before
   * the server recorded commands. A request with other content under the same id is refused and
   * leaves the request that made the task its answer.
   */
  function createdBefore(deviceId: string, params: CreateParams, digest: string):
    { conversationId: string; goal?: NonNullable<ReturnType<typeof readConversationGoal>> } | undefined {
    const row = store.db.prepare('SELECT digest, conversation_id FROM task_create_requests WHERE device_id = ? AND request_id = ?')
      .get(deviceId, params.clientRequestId) as { digest: string; conversation_id: string } | undefined;
    if (!row) return undefined;
    if (row.digest !== digest) {
      throw new RetryableRpcFailure(RpcErrorCode.requestConflict, 'This clientRequestId was already used for a different request');
    }
    const goal = params.goal ? readConversationGoal(store, row.conversation_id) ?? undefined : undefined;
    return { conversationId: row.conversation_id, ...(goal ? { goal } : {}) };
  }

  return {
    /** Refuses a `tasks.create` the computer abandoned, one that already made a task included. */
    requireNotAbandoned(deviceId: string, requestId: string): void {
      if (store.db.prepare('SELECT 1 FROM abandoned_task_creates WHERE device_id = ? AND request_id = ?').get(deviceId, requestId)) {
        throw new RpcFailure(RpcErrorCode.createAbandoned, 'The computer abandoned this task');
      }
    },

    /** The conversation a `tasks.create` is about: the one it names or made before, else a new one. */
    conversationOfCreate(deviceId: string, { clientRequestId, conversationId }: Pick<CreateParams, 'clientRequestId' | 'conversationId'>): string {
      if (conversationId !== undefined) return conversationId;
      const row = store.db.prepare('SELECT conversation_id FROM task_create_requests WHERE device_id = ? AND request_id = ?').get(deviceId, clientRequestId);
      return row ? String(row.conversation_id) : randomUUID();
    },

    /**
     * `tasks.create`, which makes the conversation `conversationId`. A request id that already made
     * a task is answered from its record first, so a different request under that id is a conflict
     * that leaves the answer of the right request in place; the request itself is checked only when
     * it makes a task.
     */
    create(deviceId: string, params: CreateParams, conversationId: string = randomUUID()) {
      const digest = requestDigest(store, 'tasks.create', params);
      return store.transaction(() => {
        const made = createdBefore(deviceId, params, digest);
        if (made) return made;
        const task = namedTask(params);
        if (task) requireNewTask(deviceId, task);
        if (params.origin.deviceId !== deviceId) throw new RpcFailure(RpcErrorCode.invalidParams, 'A task starts from the computer that sends it');
        if (params.goal && !normalizeObjective(params.goal.objective)) {
          throw new RpcFailure(RpcErrorCode.invalidParams, 'The goal objective cannot be empty');
        }
        if (params.teamId !== undefined) requireTeam(store, params.teamId);
        rejectReservedConversationId(conversationId);
        // The conversation's files are in a folder of this name.
        if (!isConversationId(conversationId)) throw new RpcFailure(RpcErrorCode.invalidParams, 'Invalid conversation id');
        const workspace = workspaceFor(deviceId, conversationId, params.workspace);
        const attachments = task && firstAttachments(params, task);
        const now = store.now();
        store.db.prepare(`INSERT INTO conversations (id, title, location, location_epoch, origin_device_id, origin_path, workspace_kind, workspace_id,
          permission_mode, model, team_id, status, created_at, updated_at)
          VALUES (?, ?, 'cloud', ${DATA_EPOCH_SQL}, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?)`)
          .run(conversationId, titleOf(params.message), deviceId, params.origin.path ?? null, workspace.kind, workspace.id,
            params.permissionMode, JSON.stringify(params.model), params.teamId ?? null, now, now);
        store.db.prepare('INSERT INTO task_create_requests (device_id, request_id, digest, conversation_id, created_at) VALUES (?, ?, ?, ?, ?)')
          .run(deviceId, params.clientRequestId, digest, conversationId, now);
        if (params.goal) {
          const set = runs().goals.setGoal(conversationId, { objective: params.goal.objective, goalId: params.goal.goalId });
          if (!set.ok) throw new RpcFailure(RpcErrorCode.invalidParams, `The goal could not be set: ${set.error}`);
        }
        const runId = runs().enqueue({ conversationId, source: 'user', message: params.message, hidden: false, createdByDeviceId: deviceId,
          goalId: params.goal && readConversationGoal(store, conversationId)?.state.id,
          ...(task && { queuedInput: { id: task.messageId, timestamp: now }, attachments }),
          broughtBy: { deviceId, requestId: params.clientRequestId, kind: 'create' } });
        if (task) {
          if (workspace.kind === 'cloudFolder') keepMessageFiles(store, conversationId, task.messageId);
          return new Conclusion({ messageId: task.messageId });
        }
        const queuePosition = runs().queuePositionAfterCommit(runId);
        const goal = params.goal ? readConversationGoal(store, conversationId) ?? undefined : undefined;
        return { conversationId, ...(queuePosition === undefined ? {} : { queuePosition }), ...(goal ? { goal } : {}) };
      });
    },

    send(deviceId: string, params: SendParams) {
      rejectReservedConversationId(params.conversationId);
      const { record } = params;
      const messageId = record?.messageId ?? params.clientRequestId;
      requireNotRevoked(store, deviceId, params.conversationId, messageId);
      const conversation = store.db.prepare(
        "SELECT permission_mode, model, workspace_kind, workspace_id FROM conversations WHERE id = ? AND location = 'cloud' AND deleted_at IS NULL",
      ).get(params.conversationId) as {
        permission_mode: string | null;
        model: string | null;
        workspace_kind: WorkspaceKind | null;
        workspace_id: string | null;
      } | undefined;
      if (!conversation) throw new RpcFailure(RpcErrorCode.notFound, 'Conversation not found');
      if (record) requireNotMoving(store, params.conversationId);
      const kind = conversation.workspace_kind ?? 'empty';
      const id = conversation.workspace_id ?? params.conversationId;
      const workspace: ConversationWorkspace = { kind, id, root: workspaceDirectory(store.dataDir, kind, id) };
      // The task reads the message as it reads the first one: the words, then where each attachment is.
      const attachments = sendAttachments(store, workspace, messageId, params.attachments ?? [], record !== undefined);
      const files = attachmentRecords(store, workspace, attachments);
      if (record && !(sameDigest(record.digest, digestOfInput(params.message, files))
        && attachmentsDigestSource(record.attachments) === attachmentsDigestSource(files) && record.body?.content === params.message)) {
        throw new RpcFailure(RpcErrorCode.invalidParams, 'The record is not of this message');
      }
      // A conversation a computer gave back to the cloud has no run settings: it takes those a new task gets.
      const needs = { permissionMode: !conversation.permission_mode, model: !conversation.model };
      const defaults = needs.permissionMode || needs.model ? runs().defaultRunSettings(needs) : undefined;
      const edit = params.imageEdit && readImageEdit(params.conversationId, messageId, params.imageEdit, attachments);
      // The pictures of an edit belong to the edit, so the message does not name them.
      const message = messageWithAttachments(params.message, attachments.filter((path) => !edit?.files.has(path)).map((path) => `${CLOUD_WORKSPACE}/${path}`));
      if (edit) recordImageEdit(store, edit.request);
      const prepare = () => {
        // The message is written under the current number: a place a restored backup brought back is no longer taken back.
        store.db.prepare(`UPDATE conversations SET location_epoch=${DATA_EPOCH_SQL},permission_mode=COALESCE(permission_mode,?),model=COALESCE(model,?) WHERE id=?`)
          .run(defaults?.permissionMode ?? null, defaults?.model ?? null, params.conversationId);
      };
      const timestamp = record?.body?.timestamp ?? store.now();
      const input = {
        content: params.message, attachments: files, origin: record?.origin, seenFact: params.seenFact,
        broughtBy: { deviceId, requestId: params.clientRequestId, kind: 'send' as const },
      };
      const queued = runs().queueFollowUp(params.conversationId, { ...input, id: messageId, text: message, timestamp },
        !attachments.length && isSteerableText(message), prepare);
      if (!queued) runs().enqueue({ ...input, conversationId: params.conversationId, source: 'user', message, hidden: false, createdByDeviceId: deviceId,
        queuedInput: { id: messageId, timestamp } }, prepare);
      if (attachments.length > 0) keepMessageFiles(store, params.conversationId, messageId);
      if (!record) return { ok: true as const };
      confirmPlace(store, params.conversationId);
      return new Conclusion({ ok: true, messageId });
    },

    /** `/compact`: a run of the conversation that summarizes it. Refused while the conversation has a run or queued messages. */
    compact(deviceId: string, { conversationId }: CompactParams): { runId: string } {
      return { runId: runs().enqueue({ conversationId, source: 'user', message: '/compact', hidden: true, compaction: true, createdByDeviceId: deviceId }, () => {
        const row = store.db.prepare("SELECT permission_mode, model FROM conversations WHERE id = ? AND location = 'cloud' AND deleted_at IS NULL")
          .get(conversationId) as { permission_mode: string | null; model: string | null } | undefined;
        // A conversation a computer gave back to the cloud has no run settings: it takes those a new task gets.
        const needs = { permissionMode: !row?.permission_mode, model: !row?.model };
        if (!row || !(needs.permissionMode || needs.model)) return;
        const defaults = runs().defaultRunSettings(needs);
        store.db.prepare('UPDATE conversations SET permission_mode=COALESCE(permission_mode,?),model=COALESCE(model,?) WHERE id=?')
          .run(defaults?.permissionMode ?? null, defaults?.model ?? null, conversationId);
      }) };
    },

    /** `commands.result`: the outcome of a request the device sent itself, with the state of the conversation `asked` when it names one. */
    commandResult(deviceId: string, requestId: string, asked?: string): z.input<(typeof methods)['commands.result']['result']> {
      const command = recordedCommand(store, deviceId, requestId);
      if (!command) {
        return asked === undefined ? { known: false }
          : { known: false, revoked: isRevokedRequest(store, deviceId, requestId), now: conversationNow(store, deviceId, asked) };
      }
      const { kind, conversationId, seq, outcome } = command;
      if (asked !== undefined) {
        const answered = { known: true as const, kind, seq, now: conversationNow(store, deviceId, conversationId) };
        const refusalCode = refusalCodeOf(outcome);
        if ('refusal' in outcome || refusalCode !== undefined) return { ...answered, outcome: 'refused', refusalCode: refusalCode! };
        // The request only asks for the move: what became of it is the answer.
        if (kind === 'moveBack.request') return { ...answered, outcome: 'accepted', result: { ...moveStageOf(store, conversationId, { deviceId, requestId })! } };
        return { ...answered, outcome: 'accepted', result: commandAnswer(store, deviceId, { kind, conversationId, outcome }, true) as z.core.util.JSONType };
      }
      const recorded = { known: true as const, kind, conversationId, seq };
      return 'refusal' in outcome ? { ...recorded, refusal: outcome.refusal } : { ...recorded, result: outcome.result as z.core.util.JSONType };
    },

    /** `deviceId`: the computer that asks, which is shown its own unfinished moves. */
    list(deviceId?: string): ConversationItem[] {
      const move = (id: string): Pick<ConversationItem, 'move'> => {
        const own = unfinishedMove(store, id);
        return own && own.deviceId === deviceId ? { move: { requestId: own.requestId, state: own.state } } : {};
      };
      const rows = store.db.prepare(`SELECT c.*,revision.value AS location_revision,d.name AS device_name,m.received_lines,
        c.location_epoch IS ${DATA_EPOCH_SQL} AS location_current,COALESCE(h.seq,0) AS seq
        FROM conversations c LEFT JOIN conversation_heads h ON h.conversation_id=c.id LEFT JOIN settings revision ON revision.key='handoff:revision:' || c.id
        LEFT JOIN devices d ON d.id=c.device_id LEFT JOIN conversation_mirrors m ON m.conversation_id=c.id AND m.device_id=c.device_id
        WHERE c.deleted_at IS NULL ORDER BY c.updated_at DESC,c.id`).all() as Array<{
        id: string; title: string; location: 'cloud' | 'device'; device_id: string | null; status: string; updated_at: number; content_revision: number;
        workspace_kind: WorkspaceKind | null; workspace_id: string | null; origin_device_id: string | null; origin_path: string | null; write_back_pending: number;
        location_revision: string | null; device_name: string | null; received_lines: number | null; location_current: number;
        model: string | null; permission_mode: string | null; context_usage: string | null; team_id: string | null; seq: number;
      }>;
      const positions = new Map(queuePositions(store).map((entry) => [entry.conversationId, entry.position]));
      const waitingRun = store.db.prepare("SELECT id FROM runs WHERE conversation_id = ? AND state = 'waiting'");
      // Runs are numbered as they are created; an end time can go back with the server clock.
      const lastRun = store.db.prepare('SELECT id, state, error, compaction, end_result FROM runs WHERE conversation_id = ? ORDER BY rowid DESC LIMIT 1');
      const proposal = (conversationId: string): Pick<ConversationItem, 'proposal'> => {
        const run = lastRun.get(conversationId) as { end_result: string | null } | undefined;
        const { proposal } = run ? readTurnResult(run) : {};
        return proposal ? { proposal } : {};
      };
      const activeRun = store.db.prepare(`SELECT id, input_id FROM runs WHERE conversation_id = ? AND state IN ('queued', 'running', 'waiting', 'retrying')
        ORDER BY rowid DESC LIMIT 1`);
      const activeRunId = (conversationId: string) => {
        const run = activeRun.get(conversationId) as { id: string; input_id: string | null } | undefined;
        return run && { runId: run.id, ...(run.input_id !== null && { activeInputId: run.input_id }) };
      };
      const compaction = (conversationId: string): Pick<ConversationItem, 'compaction'> => {
        const run = lastRun.get(conversationId) as { id: string; compaction: NonNullable<ConversationItem['compaction']>['state'] | null } | undefined;
        return run?.compaction ? { compaction: { runId: run.id, state: run.compaction } } : {};
      };
      const failureReason = (conversationId: string) => {
        const run = lastRun.get(conversationId) as { id: string; state: string; error: string | null } | undefined;
        const reason = runFailureReason.safeParse(run?.state === 'failed' ? run.error : undefined);
        const inputId = run?.state === 'failed' && runInputId(store, run.id);
        return { ...(reason.success && { reason: reason.data }), ...(inputId && { inputId, runId: run!.id }) };
      };
      return rows.map((row) => {
        const queuedInputs = row.location === 'cloud' ? queuedInputsFor(store, row.id) : [];
        const handedInputs = handedInputsFor(store, row.id, deviceId);
        const goal = row.location === 'cloud' ? readConversationGoal(store, row.id) : null;
        return {
          id: row.id,
          ...(queuedInputs.length && { queuedInputs }),
          ...(handedInputs.length && { handedInputs }),
          title: row.title,
          ...(row.location_revision !== null && { locationRevision: Number(row.location_revision) }),
          location: row.location,
          locationCurrent: row.location_current === 1,
          ...(row.device_id && { deviceId: row.device_id, remoteControl: sessions?.controlState(row.device_id) ?? 'offline' }),
          ...(row.device_name && { deviceName: row.device_name }),
          ...(row.received_lines !== null && { receivedLines: row.received_lines }),
          ...(row.location === 'cloud' ? move(row.id) : {}),
          status: (row.status === 'stoppedForHandoff' ? 'stopped' : row.status) as ConversationItem['status'],
          updatedAt: row.updated_at,
          contentRevision: row.content_revision,
          seq: row.seq,
          // The same values as the `run.state` event of the run.
          ...(row.location === 'cloud' ? { ...activeRunId(row.id), ...compaction(row.id) } : {}),
          ...(row.location === 'cloud' && row.status === 'queued' ? { queuePosition: positions.get(row.id) } : {}),
          ...(row.location === 'cloud' && row.status === 'waiting'
            ? currentWait(store, (waitingRun.get(row.id) as { id: string }).id) : {}),
          ...(row.location === 'cloud' && row.status === 'failed' ? failureReason(row.id) : {}),
          ...(row.location === 'cloud' && row.status === 'finished' ? proposal(row.id) : {}),
          ...(row.workspace_kind ? { workspaceKind: row.workspace_kind } : {}),
          ...(row.workspace_kind === 'cloudFolder' && row.workspace_id ? { cloudFolderId: row.workspace_id } : {}),
          ...(row.origin_device_id
            ? { origin: { deviceId: row.origin_device_id, ...(row.origin_path ? { path: row.origin_path } : {}) } } : {}),
          ...(row.location === 'cloud' ? { writeBackPending: row.write_back_pending === 1 } : {}),
          // The same goal as the last `goal.changed` of the conversation.
          ...(goal ? { goal } : {}),
          ...(row.location === 'cloud' && row.model ? { model: JSON.parse(row.model) as ConversationItem['model'] } : {}),
          ...(row.location === 'cloud' && row.permission_mode ? { permissionMode: row.permission_mode as ConversationItem['permissionMode'] } : {}),
          ...(row.location === 'cloud' && row.team_id ? { team: teamLabel(store, row.team_id) } : {}),
          ...(row.location === 'cloud' && row.context_usage ? { contextUsage: JSON.parse(row.context_usage) as ConversationItem['contextUsage'] } : {}),
        };
      });
    },

    /**
     * Conversations deleted on the server after `since`: the cleanup removes their files and keeps
     * their records. Each deletion has its own time (`conversations.delete`), so the cursor, the
     * latest of those times, splits the deletions a computer read from the ones it has not.
     */
    deleted(since?: number): { deletedIds: string[]; deletedCursor: number } {
      const rows = store.db.prepare('SELECT id FROM conversations WHERE deleted_at > ? ORDER BY id').all(since ?? -1) as Array<{ id: string }>;
      const cursor = store.db.prepare('SELECT COALESCE(MAX(deleted_at),0) AS cursor FROM conversations').get() as { cursor: number };
      return { deletedIds: rows.map(row => row.id), deletedCursor: Number(cursor.cursor) };
    },
  };
}

export type Tasks = ReturnType<typeof createTasks>;

export function registerTaskMethods(router: MethodRouter, tasks: Tasks): void {
  router.guard('tasks.create', ({ clientRequestId }, { deviceId }) => tasks.requireNotAbandoned(deviceId, clientRequestId));
  router.registerCommand('tasks.create',
    (params, { device }) => ({ conversationId: tasks.conversationOfCreate(device.deviceId, params), kind: 'create' }),
    (params, context) => tasks.create(context.device.deviceId, params, context.command?.conversationId));
  router.registerCommand('tasks.send', ({ conversationId }) => ({ conversationId, kind: 'send' }),
    (params, context) => tasks.send(context.device.deviceId, params));
  router.registerCommand('tasks.compact', ({ conversationId }) => ({ conversationId, kind: 'compact' }),
    (params, context) => tasks.compact(context.device.deviceId, params));
  router.register('commands.result', ({ requestId, conversationId }, { device }) => tasks.commandResult(device.deviceId, requestId, conversationId));
  router.register('conversations.list', ({ deletedSince }, { device }) => ({ items: tasks.list(device.deviceId),...tasks.deleted(deletedSince) }));
}

/**
 * The attachments of a follow-up message: each one a file of the conversation's
 * `.abu-attachments/<messageId>/`, uploaded to the end (a committed upload or a published cloud
 * folder file), and on disk a file with no other link. Refused with -32602 otherwise; an
 * attachment that has not finished uploading is refused without keeping the answer for the
 * message id, so the same request succeeds once the upload is done. With `sentAgain` every file
 * that is not there is refused with `attachmentsGone`: the computer uploads the files again.
 */
export function sendAttachments(store: Store, workspace: ConversationWorkspace, messageId: string, paths: readonly string[], sentAgain: boolean): string[] {
  if (paths.length === 0) return [];
  const missing = (message: string) => (sentAgain ? attachmentsGone(message) : new RpcFailure(RpcErrorCode.invalidParams, message));
  const unfinished = (path: string) => (sentAgain ? attachmentsGone(`Attachment is not here: ${path}`)
    : new RetryableRpcFailure(RpcErrorCode.invalidParams, `Attachment has not finished uploading: ${path}`));
  const normalized: string[] = [];
  const names: string[] = [];
  const seen = new Set<string>();

  for (const raw of paths) {
    const path = raw.normalize('NFC');
    if (attachmentGroup(path) !== messageId) {
      throw new RpcFailure(RpcErrorCode.invalidParams, `${path} is not an attachment of this message`);
    }
    const key = portablePathKey(path);
    if (seen.has(key)) throw new RpcFailure(RpcErrorCode.invalidParams, `Duplicate attachment path: ${path}`);
    seen.add(key);
    normalized.push(path);
    names.push(path.split('/')[2]);
  }

  if (workspace.kind === 'cloudFolder') {
    const publishing = store.db.prepare("SELECT 1 FROM cloud_folder_puts WHERE folder_id = ? AND path = ? AND state = 'publishing'");
    const published = store.db.prepare("SELECT 1 FROM cloud_folder_puts WHERE folder_id = ? AND path = ? AND state = 'published'");
    for (const path of normalized) {
      if (publishing.get(workspace.id, path) || !published.get(workspace.id, path)) throw unfinished(path);
    }
  } else {
    const committed = store.db.prepare("SELECT 1 FROM file_manifests WHERE workspace_id = ? AND path = ? AND kind = 'file'");
    for (const path of normalized) if (!committed.get(workspace.id, path)) throw unfinished(path);
  }
  requireAttachmentFiles(workspace.root, messageId, names, missing);
  return normalized;
}

/** Checks that the files `names` are in the message's folder below `root`, each a file with no other link; `missing` is thrown otherwise. */
export function requireAttachmentFiles(root: string, messageId: string, names: readonly string[], missing: (message: string) => RpcFailure): void {
  inFolder(root, [CLOUD_ATTACHMENT_DIR, messageId], () => {
    const entries = readdirSync('.');
    for (const name of names) {
      const matched = entries.filter((entry) => nameKey(entry) === name);
      if (matched.length !== 1) throw missing(`Attachment not found: ${name}`);
      const stat = lstatSync(matched[0], { throwIfNoEntry: false });
      if (!stat || !stat.isFile() || stat.nlink !== 1) throw missing(`Attachment is not a regular file: ${name}`);
    }
  }, { unavailable: () => { throw missing('Attachment folder not found'); } });
}

/** The files a computer put into a cloud folder for the first message of a task it is about to create, by name. */
function putAttachments(store: Store, folderId: string, { conversationId, messageId }: NamedTask): InputAttachment[] {
  const rows = store.db.prepare(`SELECT path, size, sha256 FROM cloud_folder_puts WHERE folder_id = ? AND conversation_id = ? AND message_id = ?
    AND state = 'published' ORDER BY rowid`).all(folderId, conversationId, messageId) as Array<{ path: string; size: number; sha256: string }>;
  // A file put twice under one name is the later one.
  const files = new Map(rows.map(({ path, size, sha256 }) => [path.split('/')[2], { size, sha256 }]));
  const attachments = [...files].map(([name, file]) => ({ name, ...file })).sort((a, b) => (a.name < b.name ? -1 : 1));
  if (attachments.length > 0) {
    if (leavingMessageFiles(store, conversationId, messageId)) throw attachmentsGone('The files of the message are being removed');
    requireAttachmentFiles(workspaceDirectory(store.dataDir, 'cloudFolder', folderId), messageId, attachments.map(({ name }) => name), attachmentsGone);
  }
  return attachments;
}

function digestOfAttachments(attachments: readonly InputAttachment[]): string {
  return createHash('sha256').update(attachmentsDigestSource(attachments)).digest('hex');
}

/** The files of a message, as its input records them. `paths` comes from `sendAttachments`. */
export function attachmentRecords(store: Store, workspace: ConversationWorkspace, paths: readonly string[]): InputAttachment[] {
  if (paths.length === 0) return [];
  const uploaded = store.db.prepare(workspace.kind === 'cloudFolder'
    ? "SELECT size, sha256 FROM cloud_folder_puts WHERE folder_id = ? AND path = ? AND state = 'published' ORDER BY rowid DESC LIMIT 1"
    : 'SELECT size, sha256 FROM file_manifests WHERE workspace_id = ? AND path = ?');
  return paths.map(path => {
    const { size, sha256 } = uploaded.get(workspace.id, path) as { size: number; sha256: string };
    return { name: path.split('/')[2], size, sha256 };
  });
}

import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { methods, RpcErrorCode } from '@abu/protocol';
import type { z } from 'zod';
import type { MethodRouter, SessionRegistry } from '../link/session';
import { RpcFailure } from '../link/rpcFailure';
import { DATA_EPOCH_SQL } from '../store/settings';
import type { Store } from '../store/store';
import { environmentId, type Workspace } from '../env/driver';
import { queuePositions } from './queue';
import { pendingItems } from './waits';
import type { RunService } from './runs';

type WorkspaceKind = Workspace['kind'];
type CreateParams = z.output<(typeof methods)['tasks.create']['params']>;
type ConversationItem = z.input<(typeof methods)['conversations.list']['result']>['items'][number];

/** The folder a task works in: what the task environment mounts at `/workspace`. */
export function workspaceDirectory(dataDir: string, kind: WorkspaceKind, id: string): string {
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

export function createTasks(store: Store, runs: () => RunService, sessions?: SessionRegistry) {
  function workspaceFor(deviceId: string, conversationId: string, workspace: CreateParams['workspace']): { kind: WorkspaceKind; id: string } {
    if (workspace.kind === 'upload') {
      const upload = store.db.prepare('SELECT device_id, state, target_id FROM uploads WHERE id = ?').get(workspace.uploadId) as
        { device_id: string; state: string; target_id: string | null } | undefined;
      if (!upload || upload.device_id !== deviceId) throw new RpcFailure(RpcErrorCode.notFound, 'Upload not found');
      if (upload.state !== 'committed') throw new RpcFailure(RpcErrorCode.invalidParams, 'The upload is not committed');
      if (upload.target_id !== null) throw new RpcFailure(RpcErrorCode.invalidParams, 'The upload already belongs to a task');
      store.db.prepare('UPDATE uploads SET target_id = ? WHERE id = ?').run(conversationId, workspace.uploadId);
      return { kind: 'upload', id: workspace.uploadId };
    }
    if (workspace.kind === 'cloudFolder') {
      const folder = store.db.prepare('SELECT id FROM cloud_folders WHERE id = ? AND deleted_at IS NULL').get(workspace.cloudFolderId);
      if (!folder) throw new RpcFailure(RpcErrorCode.notFound, 'Cloud folder not found');
      return { kind: 'cloudFolder', id: workspace.cloudFolderId };
    }
    mkdirSync(workspaceDirectory(store.dataDir, 'empty', conversationId), { recursive: true, mode: 0o770 });
    return { kind: 'empty', id: conversationId };
  }

  return {
    create(deviceId: string, params: CreateParams) {
      if (params.origin.deviceId !== deviceId) throw new RpcFailure(RpcErrorCode.invalidParams, 'A task starts from the computer that sends it');
      const conversationId = randomUUID();
      const workspace = workspaceFor(deviceId, conversationId, params.workspace);
      const now = store.now();
      store.db.prepare(`INSERT INTO conversations (id, title, location, location_epoch, origin_device_id, origin_path, workspace_kind, workspace_id,
        permission_mode, model, status, created_at, updated_at) VALUES (?, ?, 'cloud', ${DATA_EPOCH_SQL}, ?, ?, ?, ?, ?, ?, 'queued', ?, ?)`)
        .run(conversationId, titleOf(params.message), deviceId, params.origin.path ?? null, workspace.kind, workspace.id,
          params.permissionMode, JSON.stringify(params.model), now, now);
      const runId = runs().enqueue({ conversationId, source: 'user', message: params.message, hidden: false, createdByDeviceId: deviceId });
      const queued = queuePositions(store).find((entry) => entry.runId === runId);
      return queued ? { conversationId, queuePosition: queued.position } : { conversationId };
    },

    send(deviceId: string, conversationId: string, message: string) {
      const conversation = store.db.prepare("SELECT permission_mode, model FROM conversations WHERE id = ? AND location = 'cloud' AND deleted_at IS NULL")
        .get(conversationId) as { permission_mode: string | null; model: string | null } | undefined;
      if (!conversation) throw new RpcFailure(RpcErrorCode.notFound, 'Conversation not found');
      // A conversation a computer gave back to the cloud has no run settings: it takes those a new task gets.
      const needs = { permissionMode: !conversation.permission_mode, model: !conversation.model };
      const defaults = needs.permissionMode || needs.model ? runs().defaultRunSettings(needs) : undefined;
      runs().enqueue({ conversationId, source: 'user', message, hidden: false, createdByDeviceId: deviceId }, () => {
        // The message is written under the current number: a place a restored backup brought back is no longer taken back.
        store.db.prepare(`UPDATE conversations SET location_epoch=${DATA_EPOCH_SQL},permission_mode=COALESCE(permission_mode,?),model=COALESCE(model,?) WHERE id=?`)
          .run(defaults?.permissionMode ?? null, defaults?.model ?? null, conversationId);
      });
      return { ok: true as const };
    },

    list(): ConversationItem[] {
      const rows = store.db.prepare(`SELECT c.*,revision.value AS location_revision,d.name AS device_name,m.received_lines,
        c.location_epoch IS ${DATA_EPOCH_SQL} AS location_current
        FROM conversations c LEFT JOIN settings revision ON revision.key='handoff:revision:' || c.id
        LEFT JOIN devices d ON d.id=c.device_id LEFT JOIN conversation_mirrors m ON m.conversation_id=c.id AND m.device_id=c.device_id
        WHERE c.deleted_at IS NULL ORDER BY c.updated_at DESC,c.id`).all() as Array<{
        id: string; title: string; location: 'cloud' | 'device'; device_id: string | null; status: string; updated_at: number;
        workspace_kind: WorkspaceKind | null; origin_device_id: string | null; origin_path: string | null; write_back_pending: number;
        location_revision: string | null; device_name: string | null; received_lines: number | null; location_current: number;
      }>;
      const positions = new Map(queuePositions(store).map((entry) => [entry.conversationId, entry.position]));
      const waitingRun = store.db.prepare("SELECT id FROM runs WHERE conversation_id = ? AND state = 'waiting'");
      return rows.map((row) => ({
        id: row.id,
        title: row.title,
        ...(row.location_revision !== null && { locationRevision: Number(row.location_revision) }),
        location: row.location,
        locationCurrent: row.location_current === 1,
        ...(row.device_id && { deviceId: row.device_id, remoteControl: sessions?.controlState(row.device_id) ?? 'offline' }),
        ...(row.device_name && { deviceName: row.device_name }),
        ...(row.received_lines !== null && { receivedLines: row.received_lines }),
        status: (row.status === 'stoppedForHandoff' ? 'stopped' : row.status) as ConversationItem['status'],
        updatedAt: row.updated_at,
        // The same values as the `run.state` event of the run.
        ...(row.location === 'cloud' && row.status === 'queued' ? { queuePosition: positions.get(row.id) } : {}),
        ...(row.location === 'cloud' && row.status === 'waiting'
          ? { waitingFor: pendingItems(store, (waitingRun.get(row.id) as { id: string }).id)[0].kind } : {}),
        ...(row.workspace_kind ? { workspaceKind: row.workspace_kind } : {}),
        ...(row.origin_device_id
          ? { origin: { deviceId: row.origin_device_id, ...(row.origin_path ? { path: row.origin_path } : {}) } } : {}),
        ...(row.location === 'cloud' ? { writeBackPending: row.write_back_pending === 1 } : {}),
      }));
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
  router.register('tasks.create', (params, context) => tasks.create(context.device.deviceId, params));
  router.register('tasks.send', (params, context) => tasks.send(context.device.deviceId, params.conversationId, params.message));
  router.register('conversations.list', ({ deletedSince }) => ({ items: tasks.list(), ...tasks.deleted(deletedSince) }));
}

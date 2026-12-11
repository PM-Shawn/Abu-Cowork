import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { createTransferHost } from '../../electron/cloud/transfer.cjs';
import { createUploadRecords } from '../../electron/cloud/uploadRecords.cjs';
import { createWriteBackCopies } from '../../electron/cloud/writeBackCopies.cjs';
import { MethodRouter } from '../../server/src/link/session';
import { TransferRegistry } from '../../server/src/link/transfers';
import { createCloudFolders, registerCloudFolderMethods } from '../../server/src/daemon/cloudFolders';
import { createResults, registerResultMethods } from '../../server/src/daemon/results';
import { memoryBulk, openFileSession, type FileSession, type MemoryBulk } from '../../server/src/daemon/testing/fileServer';
import { createUploads, registerUploadMethods } from '../../server/src/daemon/uploads';
import { createTasks, registerTaskMethods, workspaceDirectory } from '../../server/src/daemon/workspaces';
import { testStore } from '../../server/src/testing/fixtures';
import type { CloudAction } from '@/core/cloud/bridge';
import type { CloudTaskDeps } from '@/core/cloud/uploadPlan';
import type { WriteBackDeps, WriteBackRecorder } from '@/core/cloud/writeBack';

// The desktop side of cloud tasks against the real server methods without a task run: the
// Electron main process's transfer host with its SQLite records, the renderer's steps, and the
// server's file methods over a real session. The bulk connection is in memory and served by
// the real transfer registry.

export const sha = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');

export interface PublisherWrite { directory: string; name: string; replace: boolean; mode: number | undefined }

/** Publishes the way the native helper does: a staging file, then a rename that never replaces unless asked. */
export function filePublisher(writes: PublisherWrite[] = []) {
  return {
    async select(directory: string, name: string, sourcePath: string) {
      const target = path.join(directory, name);
      const exists = await fs.lstat(target).then(() => true, (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return false;
        throw error;
      });
      return {
        exists,
        async write({ size, replace, mode }: { size: number; replace: boolean; mode?: number }) {
          writes.push({ directory, name, replace, mode });
          const staging = path.join(directory, `.abu-cloud-save.${randomUUID()}`);
          await fs.copyFile(sourcePath, staging);
          if ((await fs.stat(staging)).size !== size) throw new Error('Size mismatch');
          if (mode !== undefined) await fs.chmod(staging, mode);
          if (replace) await fs.rename(staging, target);
          else {
            await fs.link(staging, target);
            await fs.unlink(staging);
          }
        },
        release: async () => {},
      };
    },
  };
}

/** A recorder that keeps nothing: the tests that use it look at the folder alone. */
export const noRecorder: WriteBackRecorder = { begin: async () => {}, capture: async () => {}, end: async () => {} };

export interface DeskServer {
  store: ReturnType<typeof testStore>['store'];
  clock: ReturnType<typeof testStore>['clock'];
  dir: string;
  transfers: TransferRegistry;
  session: FileSession;
  /** A finished task whose folder this computer sent; `base` is what it sent, `files` what the task left. */
  task(input: { base: Record<string, string>; files: Record<string, string> }): Promise<{ conversationId: string; root: string }>;
  close(): Promise<void>;
}

export async function startDeskServer(available = 64 * 1024 ** 3): Promise<DeskServer> {
  const db = testStore();
  const transfers = new TransferRegistry(db.clock, () => available);
  const router = new MethodRouter();
  registerUploadMethods(router, createUploads(db.store, transfers, () => available));
  registerResultMethods(router, createResults(db.store, transfers));
  registerCloudFolderMethods(router, createCloudFolders(db.store, transfers));
  registerTaskMethods(router, createTasks(db.store, () => { throw new Error('No run expected'); }));
  const session = await openFileSession(db.store, { router });
  return {
    store: db.store, clock: db.clock, dir: db.dir.path, transfers, session,
    async task({ base, files }) {
      const conversationId = randomUUID();
      db.store.db.prepare(`INSERT INTO conversations (id, title, location, origin_device_id, origin_path, workspace_kind, workspace_id,
        status, write_back_pending, created_at, updated_at) VALUES (?, 'Task', 'cloud', ?, '/unused', 'upload', ?, 'finished', 1, 1, 1)`)
        .run(conversationId, session.device.deviceId, conversationId);
      for (const [file, content] of Object.entries(base)) {
        db.store.db.prepare(`INSERT INTO file_manifests (workspace_id, path, kind, size, sha256, mtime, executable)
          VALUES (?, ?, 'file', ?, ?, 1, 0)`).run(conversationId, file, Buffer.byteLength(content), sha(content));
      }
      const root = workspaceDirectory(db.store.dataDir, 'upload', conversationId);
      await fs.mkdir(root, { recursive: true });
      for (const [file, content] of Object.entries(files)) {
        await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
        await fs.writeFile(path.join(root, file), content);
      }
      return { conversationId, root };
    },
    async close() {
      await session.close();
      db.dispose();
    },
  };
}

export interface DeskApp {
  deps: CloudTaskDeps;
  host: ReturnType<typeof createTransferHost>;
  records: ReturnType<typeof createUploadRecords>;
  /** What write-backs keep for undo, under `{appData}/conversations`. */
  copies: ReturnType<typeof createWriteBackCopies>;
  /** Where the system trash takes what an undo moves there. */
  trashDir: string;
  writeBackDeps(recorder?: WriteBackRecorder): WriteBackDeps;
  /** The person picks `folder` for the task's results, as the main process's dialog keeps it. */
  chooseFor(conversationId: string, folder: string): void;
  close(): Promise<void>;
}

/** The Electron main process of this computer as it is after the app starts. */
export function startDeskApp(server: DeskServer, options: {
  appData: string;
  writes?: PublisherWrite[];
  platform?: string;
  call?: CloudTaskDeps['call'];
  /** The folder the person picks in the system dialog; null cancels. */
  chooseFolder?: () => Promise<string | null>;
}): DeskApp {
  const records = createUploadRecords(options.appData);
  const bulks: MemoryBulk[] = [];
  // The system trash, which `shell.trashItem` is in the app: a folder the moved files go into.
  const trashDir = path.join(options.appData, 'trash');
  const copies = createWriteBackCopies({
    appDataDir: options.appData,
    records,
    chooseFolder: options.chooseFolder,
    trash: async (absolute) => {
      await fs.mkdir(trashDir, { recursive: true });
      await fs.rename(absolute, path.join(trashDir, `${randomUUID()}-${path.basename(absolute)}`));
    },
  });
  const host = createTransferHost({
    dataDir: options.appData, records, copies, publisher: filePublisher(options.writes), platform: options.platform ?? process.platform,
    clock: () => 0, chooseFolder: options.chooseFolder ?? (async () => null),
    openBulk: async () => {
      const bulk = memoryBulk(server.transfers, server.session.device.deviceId);
      bulks.push(bulk);
      return bulk;
    },
    pairedServerId: () => server.session.identity.serverId,
  });
  const identity = { serverId: server.session.identity.serverId };
  const deps: CloudTaskDeps = {
    call: options.call ?? server.session.client.call.bind(server.session.client),
    // The renderer reaches the main process through IPC: requests and answers are copies.
    host: async <T,>(action: CloudAction, request: Record<string, unknown>) =>
      structuredClone(await host.dispatch(action, structuredClone(request), identity)) as T,
    serverId: identity.serverId,
    deviceId: server.session.device.deviceId,
    newRequestId: () => randomUUID(),
  };
  return {
    deps, host, records, copies, trashDir,
    writeBackDeps: (recorder = noRecorder) => ({ ...deps, recorder, join: (root, relative) => path.join(root, ...relative.split('/')) }),
    chooseFor: (conversationId, folder) => records.setFolder(identity.serverId, conversationId, folder),
    async close() {
      await host.dispose();
      records.close();
      for (const bulk of bulks) await bulk.close();
    },
  };
}

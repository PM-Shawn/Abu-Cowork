import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { onTestFinished } from 'vitest';
import type { CloudTransport } from '@/core/cloud/client';
import type { DataLine } from '@/core/cloud/dataLine';
import type { Operation, SendResult, StepResult } from '@/core/cloud/operations';

const load = createRequire(import.meta.url);
const { createConnectionReads } = load('../../electron/cloud/connectionReads.cjs');
const { createUploadRecords } = load('../../electron/cloud/uploadRecords.cjs');
type ShellHost = typeof globalThis & { __ABU_SHELL__?: unknown };

interface Bulk {
  openStream(): Promise<{ write(bytes: Uint8Array): Promise<void>; finish(): Promise<void>; read(size: number): Promise<Uint8Array | null> }>;
  closed(): Promise<{ code: number; reason: string } | null>;
  close(): Promise<void>;
}

/** The connection for bytes of a server that takes everything. */
const takesAll = (): Bulk => ({
  async openStream() {
    const answer = [Buffer.from('{"ok":true}\n')];
    return { write: async () => {}, finish: async () => {}, read: async () => answer.shift() ?? null };
  },
  closed: async () => null,
  close: async () => {},
});

/**
 * A computer with the main process's own record database: `invokeCloud('operations.…')` reaches it,
 * and `transport` writes the requests of records out as the main process does. The files of a task
 * are read and sent by the main process's own code, over the connection `openBulk` gives.
 */
export function operationDesk(line: DataLine, openBulk: () => Bulk = takesAll) {
  mkdirSync(resolve('.agent'), { recursive: true });
  const home = mkdtempSync(resolve('.agent/operation-desk-'));
  let { records, files } = open();
  /** Where the person saves a backup, and what the server sends of it. */
  const backup = { path: join(home, 'Abu.abubackup'), bytes: Buffer.from('backup') };
  const backups = load('../../electron/cloud/backup.cjs').createBackupHost(home, () => ({
    download: (_server: unknown, _transfer: unknown, write: (chunk: Buffer) => Promise<void>) => write(backup.bytes),
  }), { showSaveDialog: async () => ({ filePath: backup.path }) }, () => records.operations);
  let window = { isDestroyed: () => false };
  const shell = globalThis as ShellHost;
  const before = shell.__ABU_SHELL__;
  const plain = <T>(value: unknown): T => (value === undefined ? undefined : JSON.parse(JSON.stringify(value))) as T;
  const act = <T>(action: string, request: object = {}, sender: object = window): T => plain(records.operations.dispatch(action, request, sender));
  const invoke = async (action: string, request: object): Promise<unknown> => {
    if (action.startsWith('operations.')) return act(action, request);
    if (action.startsWith('inputs.')) return plain(records.pending(action, request));
    if (/^(upload|file)\./.test(action)) return plain(await files.dispatch(action, request, line));
    if (action.startsWith('backup.')) return plain(await backups.dispatch(action, request, line));
    return action === 'writeBack.list' ? [] : null;
  };
  shell.__ABU_SHELL__ = {
    cloud: (action: string, request: object) => invoke(action, request).then(
      value => ({ ok: true, value }),
      (error: { code?: string; message: string }) => ({ ok: false, error: { code: error.code ?? 'internal', message: error.message } }),
    ),
  };
  onTestFinished(async () => {
    shell.__ABU_SHELL__ = before;
    await files.dispose();
    await backups.close();
    records.close();
    rmSync(home, { recursive: true });
  });

  function open() {
    const { createAttachmentCopies } = load('../../electron/cloud/attachmentCopies.cjs');
    const { createPickedLocations } = load('../../electron/cloud/pickedLocations.cjs');
    const { createTemporaryNames } = load('../../electron/cloud/temporaryNames.cjs');
    const { createTransferHost } = load('../../electron/cloud/transfer.cjs');
    const { createWriteBackCopies } = load('../../electron/cloud/writeBackCopies.cjs');
    const never = (what: string) => async () => { throw new Error(`No ${what} expected`); };
    const kept = createUploadRecords(home);
    const publisher = { select: never('write') };
    const picked = createPickedLocations(home);
    const host = createTransferHost({
      dataDir: home, appDataDir: home, records: kept, publisher, picked, pairedServerId: () => line.serverId, chooseFolder: never('dialog'),
      copiesOfAttachments: createAttachmentCopies(home, () => kept.attachmentFolders()),
      copies: createWriteBackCopies({ appDataDir: home, publisher, temporaryNames: createTemporaryNames(kept), picked, trash: never('undo') }),
      openBulk: async () => openBulk(),
    });
    return { records: kept, files: host };
  }

  return {
    home, backup,
    /** A folder of this computer the test may fill. */
    folder(name: string) {
      const path = join(home, 'folders', name);
      mkdirSync(path, { recursive: true });
      return path;
    },
    act,
    open: (...operations: object[]) => act<Operation[]>('operations.open', { operations }),
    list: () => act<Operation[]>('operations.list'),
    advance: (op: Operation, change: object) => act<StepResult>('operations.advance', { opId: op.opId, version: op.version, change }),
    /** The application closed and was opened again. */
    async restart() {
      window.isDestroyed = () => true;
      window = { isDestroyed: () => false };
      await files.dispose();
      records.close();
      ({ records, files } = open());
    },
    transport: recordedTransport(() => ({ operations: records.operations, sender: window, line })),
  };
}

interface RecordHolder {
  operations: { markSent(step: object, message: unknown, at: { sender: object; server: DataLine; reads: unknown }): SendResult };
  /** The page that asks. */
  sender: object;
  line: DataLine;
}

/** Writes the requests of records out as the main process does: `holder` gives the records as they are when a request leaves. */
export function recordedTransport(holder: () => RecordHolder): (base: CloudTransport) => CloudTransport {
  /** What the server has said on each connection, as the main process notes it. */
  const reads = createConnectionReads();
  let links = 0;
  return base => ({
    async open(server) {
      const link = await base.open(server);
      const linkId = links += 1;
      reads.opened(linkId);
      return {
        ...link,
        async send(text) {
          reads.asked(linkId, JSON.parse(text));
          await link.send(text);
        },
        async sendRecorded(step, text) {
          const { operations, sender, line } = holder();
          const saved = operations.markSent({ ...step, linkId }, JSON.parse(text), { sender, server: line, reads });
          if (saved.sent) await link.send(text);
          return saved;
        },
        async read() {
          const lines = await link.read();
          if (Array.isArray(lines)) reads.received(linkId, lines);
          else reads.ended(linkId);
          return lines;
        },
      };
    },
  });
}

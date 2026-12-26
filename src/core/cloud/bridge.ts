/**
 * The renderer's side of the `abu:cloud` IPC channel (`electron/cloud/linkHost.cjs`): the
 * pairing socket and SPAKE2 keys, the iroh control stream and the paired server's record all
 * live in the main process; this module adapts them to the interfaces of `client.ts` and
 * `pairing.ts`.
 */
import { CloudDisconnectedError, CloudRpcError, type CloudLink, type CloudTransport, type CursorStorage, type PairedServer } from './client';
import { RpcErrorCode, type BulkHeader, type CompatibilityResult, type ScreencastFrameHeaderSchema } from '@abu/protocol';
import type { z } from 'zod';
import { getI18n } from '@/i18n';
import { useToastStore } from '@/stores/toastStore';

export type ScreencastFrameHeader = z.output<typeof ScreencastFrameHeaderSchema>;

export type CloudTakeoverEvent =
  | { type: 'frame'; transferId: string; header: ScreencastFrameHeader; jpeg: Uint8Array }
  | { type: 'closed'; transferId: string }
  | { type: 'error'; transferId: string; message: string };

export type CloudAction =
  | keyof typeof import('./operations').operationRequests
  | keyof typeof import('./pendingOps').pendingRequests
  | 'localStep.lookup' | 'localStep.begin' | 'localStep.complete'
  | 'interruptions.list' | 'interruptions.dismiss' | 'mirror.watch'
  | 'device.describe' | 'server.get' | 'server.forget' | 'pair.register'
  | 'link.open' | 'link.send' | 'link.read' | 'link.close' | 'bulk.download' | 'bulk.upload'
  | 'deviceSkills.list' | 'deviceSkills.upload'
  | 'backup.choose' | 'backup.receive' | 'backup.finishSaving' |'backup.remove' | 'backup.open' | 'backup.upload' | 'backup.close'
  | 'takeover.open' | 'takeover.close'
  | 'library.snapshot' | 'library.apply' | 'migration.read' | 'migration.save'
  | 'upload.scan' | 'upload.speed' | 'upload.speedTest'
  | 'upload.prepare' | 'upload.renew' | 'upload.list' | 'upload.update' | 'upload.chunk' | 'upload.forget' | 'upload.created'
  | 'upload.prepareTask' | 'upload.prepareMove' | 'upload.get' | 'upload.attachment'
  | 'writeBack.folder' | 'writeBack.list' | 'writeBack.save' | 'writeBack.forget' | 'writeBack.chooseFolder' | 'writeBack.inspect' | 'writeBack.download'
  | 'writeBack.cached' | 'writeBack.releaseDownload'
  | 'writeBack.place' | 'writeBack.link' | 'writeBack.remove' | 'file.describe' | 'file.send' | 'file.chooseFolder' | 'file.save' | 'file.keep' | 'file.keepPart' | 'file.keepResult' | 'file.copyConversation'
  | 'turnCopies.chooseFolder' | 'turnCopies.assess' | 'turnCopies.restore'
  | 'turnCopies.inspect' | 'turnCopies.restoreTurns' | 'turnCopies.restoreFile' | 'turnCopies.settle';

export function showCloudDiskFull(): string {
  const title = getI18n().diagnostic.errMap.permDiskFull;
  useToastStore.getState().addToast({ type: 'error', title });
  return title;
}

export function showCloudNoModelConfigured(): string {
  const title = getI18n().cloud.noModelConfiguredToSend;
  useToastStore.getState().addToast({ type: 'error', title });
  return title;
}

type CloudReply = { ok: true; value: unknown } | { ok: false; error: { code: string; message: string } };

interface CloudShell {
  cloud?: (action: CloudAction, request?: Record<string, unknown>) => Promise<CloudReply>;
  subscribeCloudTakeoverEvents?: (callback: (event: CloudTakeoverEvent) => void) => () => void;
}

/** A failure the main process reported, with its code (`ECONNREFUSED`, `unreachable`, `invalid`...). */
export class CloudHostError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'CloudHostError';
    this.code = code;
  }
}

/**
 * The connection could not be made or ended (`electron/cloud/linkHost.cjs` codes), or the server
 * answered `maintenance`: it is backing up, restoring, updating or stopping, carried out nothing of
 * the request and ends the connection once it is done. Either way what this computer keeps for the
 * request stays, and the next connection sends it again.
 */
export function isConnectionLoss(error: unknown): boolean {
  if (error instanceof CloudDisconnectedError) return true;
  if (error instanceof CloudRpcError && error.code === RpcErrorCode.maintenance) return true;
  return error instanceof CloudHostError && (error.code === 'unreachable' || error.code === 'closed');
}

function shell(): CloudShell | undefined {
  return (globalThis as typeof globalThis & { __ABU_SHELL__?: CloudShell }).__ABU_SHELL__;
}

/** Whether this renderer runs inside the Electron host that can reach a cloud server. */
export function isCloudAvailable(): boolean {
  return typeof shell()?.cloud === 'function';
}

export async function invokeCloud<T>(action: CloudAction, request: Record<string, unknown> = {}): Promise<T> {
  const cloud = shell()?.cloud;
  if (!cloud) throw new CloudHostError('unavailable', 'The cloud requires the Abu desktop app');
  const reply = await cloud(action, request);
  if (!reply.ok) {
    if (reply.error.code === 'ENOSPC') throw new CloudHostError(reply.error.code, getI18n().diagnostic.errMap.permDiskFull);
    if (reply.error.code === 'libraryFileError') {
      const title = getI18n().cloud.libraryFileError;
      useToastStore.getState().addToast({ type: 'error', title });
      throw new CloudHostError(reply.error.code, title);
    }
    const message = reply.error.code === 'hardLink' ? getI18n().cloud.uploadHardLink : reply.error.message;
    throw new CloudHostError(reply.error.code, message);
  }
  return reply.value as T;
}

export interface DeviceIdentity {
  publicKey: string;
  name: string;
}

export const describeDevice = () => invokeCloud<DeviceIdentity>('device.describe');
export const loadPairedServer = () => invokeCloud<PairedServer | null>('server.get');
export const forgetPairedServer = () => invokeCloud<null>('server.forget');

export type Registration = { kind: 'paired'; server: PairedServer; compatibility: CompatibilityResult } | { kind: 'expired' | 'offline' };
export const registerServer = (code: string, ownAddress: string | null) =>
  invokeCloud<Registration>('pair.register', { code, ownAddress });

export const openTakeoverStream = (serverId: string, header: BulkHeader) =>
  invokeCloud<{ transferId: string }>('takeover.open', { serverId, header });

export const closeTakeoverStream = (transferId: string) =>
  invokeCloud<null>('takeover.close', { transferId });

export function subscribeTakeoverEvents(callback: (event: CloudTakeoverEvent) => void): () => void {
  const subscribe = shell()?.subscribeCloudTakeoverEvents;
  if (!subscribe) throw new CloudHostError('unavailable', 'The cloud requires the Abu desktop app');
  return subscribe(callback);
}

export const ipcTransport: CloudTransport = {
  async open(server): Promise<CloudLink> {
    const linkId = await invokeCloud<number>('link.open', { serverId: server.serverId });
    return {
      send: (line) => invokeCloud<void>('link.send', { linkId, line }),
      sendRecorded: (step, line) => invokeCloud('operations.send', { ...step, linkId, line }),
      read: () => invokeCloud<string[] | { closeCode: number | null }>('link.read', { linkId }),
      close: () => void invokeCloud<void>('link.close', { linkId }),
    };
  },
};

const CURSOR_KEY = 'abu-cloud-event-cursor';

/** The event position, kept per server so pairing another server starts over. */
export function localCursorStorage(serverId: string): CursorStorage {
  const key = `${CURSOR_KEY}:${serverId}`;
  return {
    load() {
      const text = localStorage.getItem(key);
      if (text === null) return null;
      const value = JSON.parse(text) as { dataEpoch?: unknown; since?: unknown };
      if (typeof value.dataEpoch !== 'string' || !Number.isSafeInteger(value.since)) return null;
      return { dataEpoch: value.dataEpoch, since: value.since as number };
    },
    save(cursor) {
      localStorage.setItem(key, JSON.stringify(cursor));
    },
  };
}

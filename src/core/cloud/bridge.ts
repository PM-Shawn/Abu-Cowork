/**
 * The renderer's side of the `abu:cloud` IPC channel (`electron/cloud/linkHost.cjs`): the
 * pairing socket and SPAKE2 keys, the iroh control stream and the paired server's record all
 * live in the main process; this module adapts them to the interfaces of `client.ts` and
 * `pairing.ts`.
 */
import type { CloudLink, CloudTransport, CursorStorage, PairedServer } from './client';
import type { PairingSocketHost } from './pairing';
import { getI18n } from '@/i18n';
import { useToastStore } from '@/stores/toastStore';

export type CloudAction =
  | 'device.describe' | 'server.get' | 'server.save' | 'server.forget'
  | 'pair.connect' | 'pair.write' | 'pair.read' | 'pair.close' | 'pair.spake2Start' | 'pair.spake2Finish'
  | 'pair.checkConfirmation' | 'pair.seal' | 'pair.unseal' | 'pair.dispose'
  | 'link.open' | 'link.send' | 'link.read' | 'link.close' | 'bulk.download' | 'bulk.upload'
  | 'library.snapshot' | 'library.apply' | 'migration.read' | 'migration.save';

type CloudReply = { ok: true; value: unknown } | { ok: false; error: { code: string; message: string } };

interface CloudShell {
  cloud?: (action: CloudAction, request?: Record<string, unknown>) => Promise<CloudReply>;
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
    if (reply.error.code === 'libraryFileError') {
      const title = getI18n().cloud.libraryFileError;
      useToastStore.getState().addToast({ type: 'error', title });
      throw new CloudHostError(reply.error.code, title);
    }
    throw new CloudHostError(reply.error.code, reply.error.message);
  }
  return reply.value as T;
}

export interface DeviceIdentity {
  publicKey: string;
  name: string;
}

export const describeDevice = () => invokeCloud<DeviceIdentity>('device.describe');
export const loadPairedServer = () => invokeCloud<PairedServer | null>('server.get');
export const savePairedServer = (server: PairedServer) => invokeCloud<PairedServer>('server.save', { server });
export const forgetPairedServer = () => invokeCloud<null>('server.forget');

export const ipcPairingHost: PairingSocketHost = {
  connect: (target) => invokeCloud<number>('pair.connect', { ...target }),
  write: (socketId, bytes) => invokeCloud<void>('pair.write', { socketId, bytes }),
  read: (socketId) => invokeCloud<Uint8Array | null>('pair.read', { socketId }),
  close: (socketId) => invokeCloud<void>('pair.close', { socketId }),
  spake2Start: (password, channel) => invokeCloud('pair.spake2Start', { password, channel }),
  spake2Finish: (handshakeId, peerMessage) => invokeCloud('pair.spake2Finish', { handshakeId, peerMessage }),
  checkConfirmation: (handshakeId, peerConfirmation) => invokeCloud('pair.checkConfirmation', { handshakeId, peerConfirmation }),
  seal: (handshakeId, plaintext) => invokeCloud('pair.seal', { handshakeId, plaintext }),
  unseal: (handshakeId, nonce, ciphertext) => invokeCloud('pair.unseal', { handshakeId, nonce, ciphertext }),
  dispose: (handshakeId) => invokeCloud<void>('pair.dispose', { handshakeId }),
};

export const ipcTransport: CloudTransport = {
  async open(server): Promise<CloudLink> {
    const linkId = await invokeCloud<number>('link.open', { server: { ...server } });
    return {
      send: (line) => invokeCloud<void>('link.send', { linkId, line }),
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

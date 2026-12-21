import { randomUUID } from 'node:crypto';
import type { FileHandle } from 'node:fs/promises';
import { createRequire } from 'node:module';
import * as native from '@abu/link-native';
import type { CloudLink, CloudTransport, PairedServer } from '@/core/cloud/client';
import { registerDevice, type Device } from '../store/devices';
import type { ServerIdentity } from '../store/identity';
import type { Store } from '../store/store';
import { endpointIdOf, generateEd25519 } from '../link/keys';

const require = createRequire(import.meta.url);

interface LinkHost {
  open(server: PairedServer): Promise<number>;
  send(linkId: number, line: string): Promise<void>;
  read(linkId: number): Promise<string[] | { closeCode: number | null }>;
  close(linkId: number): Promise<void>;
  download(server: PairedServer, header: { transferId: string; kind: string; offset: number }): Promise<Uint8Array>;
  upload(server: PairedServer, header: { transferId: string; kind: string; offset: number }, openFile: () => Promise<FileHandle>,
    expectedDigest?: string): Promise<{ ok: true } | { ok: false; reason: string }>;
  closeAll(): Promise<void>;
}

const { createLinkHost } = require('../../../electron/cloud/linkHost.cjs') as {
  createLinkHost(nativeModule: typeof native, options: { deviceSeed(): Uint8Array }): LinkHost;
};

export interface TestDevice {
  device: Device;
  seed: Uint8Array;
  host: LinkHost;
  server: PairedServer;
  transport: CloudTransport;
}

/** A paired desktop that dials through the same main-process code the app uses. */
export function pairTestDevice(store: Store, identity: ServerIdentity, port: number, name = 'Office computer'): TestDevice {
  const key = generateEd25519();
  const device = registerDevice(store, {
    publicKey: endpointIdOf(key.publicKey), name, type: 'desktop', appVersion: '0.63.0', protocolVersion: 2,
  });
  return deviceWithKey(device, key.seed, identity, port);
}

export function deviceWithKey(
  device: Device, seed: Uint8Array, identity: ServerIdentity, port: number, nativeModule: typeof native = native,
): TestDevice {
  const host = createLinkHost(nativeModule, { deviceSeed: () => seed });
  const server: PairedServer = {
    deviceId: device.deviceId,
    serverId: identity.serverId,
    serverName: identity.name,
    serverEndpointId: identity.endpointId,
    ownAddress: `127.0.0.1:${port}`,
  };
  const transport: CloudTransport = {
    async open(target): Promise<CloudLink> {
      const linkId = await host.open(target);
      return {
        send: (line) => host.send(linkId, line),
        read: () => host.read(linkId),
        close: () => void host.close(linkId),
      };
    },
  };
  return { device, seed, host, server, transport };
}

export function memoryCursor(initial: { dataEpoch: string; since: number } | null = null) {
  let value = initial;
  return {
    load: () => value,
    save: (cursor: { dataEpoch: string; since: number }) => { value = cursor; },
    get value() { return value; },
  };
}

export const newRequestId = (): string => randomUUID();

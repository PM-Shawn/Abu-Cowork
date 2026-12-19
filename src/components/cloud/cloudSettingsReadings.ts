import type { methods } from '@abu/protocol';
import type { z } from 'zod';
import type { PairedServer } from '@/core/cloud/client';
import type { BrowserLoginItem, DeviceItem } from '@/core/cloud/connection';
import type { CloudFolderSummary } from '@/stores/cloudTaskStore';

type Pairing = Pick<PairedServer, 'serverId' | 'deviceId'>;
interface Readings {
  devices?: DeviceItem[];
  logins?: BrowserLoginItem[];
  folders?: CloudFolderSummary[];
  settings?: z.output<typeof methods['settings.get']['result']>;
  usage?: z.output<typeof methods['storage.usage']['result']>;
  update?: z.output<typeof methods['update.status']['result']>;
}

// A reconnect keeps the pairing object. Pairing again, even with the same server, replaces it.
const readings = new WeakMap<Pairing, Readings>();

export function lastReadings(server: Pairing) {
  return readings.get(server);
}

export function rememberReadings(server: Pairing, values: Readings) {
  readings.set(server, { ...readings.get(server), ...values });
}

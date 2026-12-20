import type { PairedServer } from './client';
import type { CloudSnapshot } from './connection';

export function isCurrentCloudConnection(now: CloudSnapshot, server: Pick<PairedServer, 'serverId' | 'deviceId'> | null, revision: number) {
  return now.status === 'connected' && !!server && now.revision === revision
    && now.server?.serverId === server.serverId && now.server.deviceId === server.deviceId;
}

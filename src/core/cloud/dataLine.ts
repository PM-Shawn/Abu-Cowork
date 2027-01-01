import type { CloudSnapshot } from './connection';

/**
 * The server data something this computer read came from. A restored backup, an undone restore and a
 * new pairing each begin another one, and what was decided on one is never sent to another.
 */
export interface DataLine {
  serverId: string;
  deviceId: string;
  dataEpoch: string;
}

/** The line of the paired server's data as last greeted; null before the first greeting of a pairing. */
export function lineOf({ server, dataEpoch }: Pick<CloudSnapshot, 'server' | 'dataEpoch'>): DataLine | null {
  return server && dataEpoch !== undefined ? { serverId: server.serverId, deviceId: server.deviceId, dataEpoch } : null;
}

export function sameLine(a: DataLine, b: DataLine): boolean {
  return a.serverId === b.serverId && a.deviceId === b.deviceId && a.dataEpoch === b.dataEpoch;
}

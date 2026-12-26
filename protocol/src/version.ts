import { ProtocolError } from './errors.ts';

export const PROTOCOL_VERSION = 2;
export const MIN_CLIENT_PROTOCOL = 2;
export const MIN_SERVER_PROTOCOL = 2;

export const CAPABILITIES = [
  'tasks', 'goals', 'uploads', 'writeBack', 'handoff', 'localStep',
  'schedules', 'triggers', 'library', 'cloudFolders', 'storage', 'update',
  'backup', 'devices', 'browserTakeover', 'remoteControl', 'conversationMirror', 'liveOutput',
  'images', 'conversationTools', 'deviceSkills', 'teams', 'inputs', 'rerun',
] as const;

export type Capability = typeof CAPABILITIES[number];
export type VersionInfo = {
  protocolVersion: number;
  minServerProtocol?: number;
  minClientProtocol?: number;
};
export type CompatibilityResult = 'ok' | 'serverTooOld' | 'clientTooOld';

export function checkCompatibility(client: VersionInfo, server: VersionInfo): CompatibilityResult {
  if (client.minServerProtocol === undefined || server.minClientProtocol === undefined) {
    throw new ProtocolError('Both peers must advertise their minimum supported protocol');
  }
  if (server.protocolVersion < client.minServerProtocol) return 'serverTooOld';
  if (client.protocolVersion < server.minClientProtocol) return 'clientTooOld';
  return 'ok';
}

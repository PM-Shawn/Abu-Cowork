import { z } from 'zod';
import { pairChannel } from '../pairing.ts';
import { ack, base64, empty, id, jsonObject, mutation, name, timestamp, uint, versionNumber } from './common.ts';

const capabilities = z.array(id);
const deviceType = z.enum(['desktop', 'mobile', 'web']);
const platform = z.enum(['darwin', 'win32', 'linux', 'ios', 'android', 'web']);
const device = z.strictObject({
  deviceId: id, name, type: deviceType, model: name.optional(),
  pairedAt: timestamp, lastSeenAt: timestamp.nullable(),
  // The `seq` of the latest update rollback (`update.status` `lastRollback`) when the device
  // paired, 0 when there was none: the device lived through the later rollbacks only.
  rollbackAtPairing: uint,
});
const versionFields = {
  protocolVersion: versionNumber, minClientProtocol: versionNumber,
};
const registerResult = z.strictObject({
  deviceId: id, serverEndpointId: id, primaryRelay: z.url().optional(),
  serverId: id, serverName: name, serverVersion: id, ...versionFields,
});

export const sessionMethods = {
  'session.hello': {
    params: z.strictObject({
      deviceId: id, appVersion: id, protocolVersion: versionNumber,
      minServerProtocol: versionNumber, platform, capabilities,
    }),
    result: z.strictObject({
      serverId: id, serverVersion: id, ...versionFields, capabilities,
      serverTime: timestamp, dataEpoch: id,
    }),
  },
  'session.presence': {
    params: z.strictObject({
      active: z.boolean(), foregroundConversationId: id.nullable().optional(),
      allowRemoteControl: z.boolean().optional(),
      computerTool: z.strictObject({ description: z.string(), inputSchema: jsonObject }).optional(),
    }),
    result: ack,
  },
  'events.subscribe': {
    params: z.strictObject({ since: uint }),
    result: z.strictObject({ currentSeq: uint }),
  },
  'pair.spake2': {
    params: z.strictObject({ channel: pairChannel, message: base64, confirmation: base64.optional() }),
    result: z.strictObject({ message: base64, confirmation: base64.optional() }),
  },
  'pair.register': {
    params: mutation({
      devicePublicKey: id, name, type: deviceType, model: name.optional(),
      appVersion: id, protocolVersion: versionNumber,
    }),
    result: registerResult,
  },
  'devices.list': { params: empty, result: z.strictObject({ items: z.array(device) }) },
  'devices.rename': { params: mutation({ deviceId: id, name }), result: ack },
  'devices.remove': { params: mutation({ deviceId: id }), result: ack },
  'devices.removeOthers': { params: mutation({}), result: ack },
  'devices.signOut': { params: mutation({}), result: ack },
};

export const futurePairMethods = {
  'pair.mobileInvite': {
    params: mutation({}),
    result: z.strictObject({ qrPayload: z.string().startsWith('ABU1.').min(6), expiresAt: timestamp }),
  },
  'pair.webApprove': {
    params: mutation({
      code: z.string().regex(/^[0-9A-HJKMNP-TV-Z]{8}$/),
      publicKeyFingerprint: id.optional(),
    }),
    result: ack,
  },
};

export const sessionEvents = {
  'pair.mobileRegistered': z.strictObject({ deviceId: id, name, model: name }),
  // A computer started or stopped accepting remote control (「允许远程控制这台电脑」), or went
  // offline: the `remoteControl` that `conversations.list` gives its conversations from now on. Sent
  // to the devices connected at that moment and not kept; its `seq` is that of the last kept event.
  'device.remoteControlChanged': z.strictObject({ deviceId: id, remoteControl: z.enum(['allowed', 'disabled', 'offline']) }),
};

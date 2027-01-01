import { z } from 'zod';
import { ack, base64, empty, id, mutation, name, timestamp } from './common.ts';
import { filePath } from './files.ts';

const androidPushPlatform = z.enum(['fcm', 'huawei', 'honor', 'xiaomi', 'oppo', 'vivo']);
const httpsUrl = z.url({ protocol: /^https$/u });
const notifyKey = base64.length(44).regex(/[^=]=$/u);
const signature = base64.length(88).regex(/==$/u);
const pushRegister = {
  relayRegistrationId: id,
  sendBaseUrl: httpsUrl,
  notifyKey,
  locale: name,
};
const relayRegister = { pushToken: name, serverPublicKey: id };
const shareItem = z.strictObject({ shareId: id, conversationId: id, path: filePath, expiresAt: timestamp.nullable() });

export const futureMethods = {
  'push.register': {
    params: z.discriminatedUnion('platform', [
      mutation({ ...pushRegister, platform: z.literal('apns'), retractMode: z.enum(['remove', 'replace']) }),
      mutation({ ...pushRegister, platform: androidPushPlatform }),
    ]),
    result: ack,
  },
  'push.unregister': { params: mutation({ relayRegistrationId: id }), result: ack },
  'push.preferences': {
    params: mutation({ onDone: z.boolean(), onAction: z.boolean(), systemPermission: z.boolean() }),
    result: ack,
  },
  'shares.create': {
    params: mutation({ conversationId: id, path: filePath, expiresIn: z.enum(['7d', '30d', 'never']).default('7d') }),
    result: z.strictObject({ shareId: id, url: httpsUrl, expiresAt: timestamp.nullable() }),
  },
  'shares.revoke': { params: mutation({ shareId: id }), result: ack },
  'shares.list': { params: empty, result: z.strictObject({ items: z.array(shareItem) }) },
};

export const futureHttp = {
  'pushRelay.registrations.create': {
    method: 'POST',
    path: '/v1/registrations',
    params: z.discriminatedUnion('platform', [
      z.strictObject({
        ...relayRegister,
        platform: z.literal('apns'),
        appAttest: z.strictObject({ keyId: base64, attestation: base64 }),
      }),
      z.strictObject({ ...relayRegister, platform: androidPushPlatform }),
    ]),
    result: z.strictObject({ registrationId: id, sendBaseUrl: httpsUrl }),
  },
  'pushRelay.registrations.delete': {
    method: 'DELETE',
    path: '/v1/registrations/<registrationId>',
    params: z.strictObject({ registrationId: id, timestamp, signature }),
    result: ack,
  },
  'pushRelay.send': {
    method: 'POST',
    path: '/v1/send',
    params: z.strictObject({
      registrationId: id,
      collapseId: id,
      kind: z.enum(['alert', 'retract']),
      category: z.enum(['done', 'action', 'failed', 'scheduleDone']),
      locale: name,
      ciphertext: base64,
      timestamp,
      signature,
    }),
    result: z.strictObject({ status: z.enum(['delivered', 'gone', 'rateLimited']) }),
  },
} as const;

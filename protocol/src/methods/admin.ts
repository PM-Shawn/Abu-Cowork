import { z } from 'zod';
import { ack, base64, empty, id, mutation, name, sha256, timestamp, transfer, uint } from './common.ts';

/** Why the last update attempt did not finish; the server log holds the details. */
const updateErrorCodes = [
  'signatureInvalid', 'manifestOutdated', 'downloadFailed', 'artifactMismatch', 'notEnoughSpace', 'installFailed', 'healthCheckFailed',
  // The release needs server components that only the install command updates.
  'installCommandRequired',
] as const;
const updateStatus = z.strictObject({
  state: z.enum(['idle', 'available', 'waitingForTasks', 'downloading', 'installing', 'rolledBack']),
  fromVersion: name.optional(),
  toVersion: name.optional(),
  error: z.enum(updateErrorCodes).optional(),
  // The newest release manifest the server accepted was issued more than 30 days ago.
  stale: z.literal(true).optional(),
  // The latest update that did not start and was rolled back, whatever the state is now: the server
  // went back to `fromVersion` from `toVersion` at `at`. `seq` grows with each rollback, whatever the
  // clock says, and a restore keeps it: each computer tells the person once per rollback, by `seq`.
  lastRollback: z.strictObject({ fromVersion: name, toVersion: name, at: timestamp, seq: z.int().positive() }).optional(),
});
// `sequence` grows with each backup the server makes, across removed backups and a clock set
// back: the highest is the newest. `createdAt` is when the backup was made, as the clock read.
const backupItem = z.strictObject({ id, createdAt: timestamp, sequence: z.int().positive(), size: uint, sha256 });
const backupDownload = transfer.extend({ kind: z.literal('backup'), ...backupItem.shape, fileName: name });
const restored = z.strictObject({ restored: z.literal(true), dataEpoch: id });
const takeover = { conversationId: id, transferId: id };
const backupKey = { recipient: z.string().startsWith('age1').min(5), identityFile: base64.max(21848) };
// A change of the backup password, or of the computer automatic backups are saved to, made on the
// computer `deviceId`; `deviceName` is that computer's name in the device list, kept after it is removed.
const backupChange = z.strictObject({
  id: uint, kind: z.enum(['passphrase', 'autoBackupLocation']), deviceId: id, deviceName: name, changedAt: timestamp,
});

// A site key is a host name exactly as the WHATWG URL parser returns it; an IPv6 address keeps its brackets.
export const BrowserLoginSiteSchema = z.string().refine(host =>
  host !== '' && URL.canParse('http://' + host) && new URL('http://' + host).hostname === host);

const browserInput = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('frameAck'), frameId: uint }),
  z.strictObject({
    kind: z.literal('mouse'), frameId: uint,
    type: z.enum(['mousePressed', 'mouseReleased', 'mouseMoved', 'mouseWheel']),
    x: z.number(), y: z.number(),
    button: z.enum(['none', 'left', 'middle', 'right', 'back', 'forward']).optional(),
    buttons: uint.optional(), clickCount: uint.optional(), modifiers: uint.max(15).optional(),
    deltaX: z.number().optional(), deltaY: z.number().optional(),
  }),
  z.strictObject({
    kind: z.literal('key'), frameId: uint,
    type: z.enum(['keyDown', 'keyUp', 'rawKeyDown', 'char']),
    key: name, code: name.optional(),
    text: z.string().optional(), windowsVirtualKeyCode: uint.optional(),
    autoRepeat: z.boolean().optional(), modifiers: uint.max(15).optional(),
  }),
  z.strictObject({ kind: z.literal('text'), frameId: uint, text: z.string().min(1) }),
]);

// The screencast stream repeats one JSON header line followed by size bytes of JPEG data.
export { MAX_SCREEN_FRAME_BYTES, ScreencastFrameHeaderSchema } from '../screencast.ts';

export const adminMethods = {
  'storage.usage': {
    params: empty,
    result: z.strictObject({
      conversations: z.array(z.strictObject({ conversationId: id, title: z.string(), bytes: uint })),
      cloudFolders: uint,
      backups: uint,
      freeBytes: uint,
      totalBytes: uint,
      capacityKind: z.enum(['disk', 'plan']),
    }),
  },
  'update.status': { params: empty, result: updateStatus },
  'update.start': { params: mutation({ mode: z.enum(['whenIdle', 'now']) }), result: updateStatus },
  'update.cancel': { params: mutation({}), result: updateStatus },
  'backup.setKey': {
    params: z.union([
      mutation({ ...backupKey, stage: z.literal('challenge') }),
      mutation({ ...backupKey, proof: base64.length(44).optional() }),
    ]),
    result: z.union([ack, z.strictObject({ challenge: base64, identityFile: base64 })]),
  },
  'backup.create': { params: mutation({}), result: backupDownload },
  'backup.autoSet': {
    params: z.discriminatedUnion('enabled', [
      mutation({ enabled: z.literal(true), copyToDeviceId: id }),
      mutation({ enabled: z.literal(false) }),
    ]),
    result: ack,
  },
  // The backup setting changes made on other computers since this computer paired that it has not marked as seen, oldest first.
  'backup.changes.list': { params: empty, result: z.strictObject({ items: z.array(backupChange) }) },
  // Marks every change up to the id `through` as told on this computer.
  'backup.changes.seen': { params: mutation({ through: uint }), result: ack },
  'backup.list': { params: empty, result: z.strictObject({ items: z.array(backupItem) }) },
  'backup.download': { params: z.strictObject({ id }), result: backupDownload },
  // The computer wrote the manual backup `id` where its user chose; the server removes its archive.
  // Until then the computer may download it again. Sending it again answers the same.
  'backup.saved': { params: z.strictObject({ id }), result: ack },
  'backup.restore': {
    params: z.discriminatedUnion('stage', [
      mutation({ stage: z.literal('prepare'), size: uint.min(1), originalSize: uint }),
      mutation({ stage: z.literal('commit'), transferId: id, identity: z.string().startsWith('AGE-SECRET-KEY-1').min(17) }),
    ]),
    result: z.discriminatedUnion('stage', [
      transfer.extend({ stage: z.literal('prepare'), kind: z.literal('restore') }),
      restored.extend({ stage: z.literal('commit'), verified: z.literal(true) }),
    ]),
  },
  'backup.undoRestore': { params: mutation({}), result: restored },
  'browserLogins.list': {
    params: empty,
    result: z.strictObject({
      items: z.array(z.strictObject({ site: BrowserLoginSiteSchema, updatedAt: timestamp, invalidAt: timestamp.optional() })),
    }),
  },
  'browserLogins.delete': { params: mutation({ site: BrowserLoginSiteSchema }), result: ack },
  // 「重新登录」: the cloud browser opens a site of the saved logins for the person, outside any task. `done` saves
  // the sign-in back to that site's entry; `browser.takeover.cancel` ends the browser without saving.
  'browserLogins.relogin.open': {
    params: mutation({ site: BrowserLoginSiteSchema }),
    result: transfer.extend({ kind: z.literal('screencast') }),
  },
  'browserLogins.relogin.input': { params: mutation({ transferId: id, input: browserInput }), result: ack },
  'browserLogins.relogin.done': { params: mutation({ transferId: id }), result: ack },
  'browser.takeover.open': {
    params: mutation({ conversationId: id }),
    result: transfer.extend({ kind: z.literal('screencast') }),
  },
  'browser.takeover.input': { params: mutation({ ...takeover, input: browserInput }), result: ack },
  'browser.takeover.done': { params: mutation(takeover), result: ack },
  // Withdraws an offer whose screen the desktop closed before it started; the page can be opened again at once.
  // The screen of a 「重新登录」 browser is withdrawn at any time, which closes that browser.
  'browser.takeover.cancel': { params: mutation({ transferId: id }), result: ack },
};

export const adminEvents = {
  'storage.low': z.strictObject({ freeBytes: uint }),
  // The server removed the files of a deleted conversation: `storage.usage` answers differently now.
  'storage.changed': z.strictObject({}),
  // The day's last automatic backup attempt failed; the next attempt is on the following day.
  'backup.autoFailed': z.strictObject({ failedAt: timestamp }),
  'update.status': updateStatus,
};

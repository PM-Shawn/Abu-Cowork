import { z } from 'zod';
import { browserPermissionConfigSchema } from '../browserPermissions.ts';
import { ack, empty, id, jsonObject, name, mutation, sha256, timestamp, transfer, uint } from './common.ts';
import { filePath } from './files.ts';
import { permissionMode } from './tasks.ts';
import { MAX_LIBRARY_FILE_BYTES } from '../libraryFiles.mjs';

export const hlc = z.strictObject({ time: timestamp, counter: uint, deviceId: id });
const syncEntry = { id, hlc };
const libraryChange = z.discriminatedUnion('deleted', [
  z.strictObject({ path: filePath, hlc, deleted: z.literal(false), sha256, size: uint, transferId: id }),
  z.strictObject({ path: filePath, hlc, deleted: z.literal(true), sha256: sha256.optional() }),
]);
const migrationFile = z.strictObject({ path: filePath, sha256, size: uint, transferId: id });
const deviceConnector = z.strictObject({
  connectorId: id, name, reason: z.enum(['localOnly', 'userExcluded']),
  tools: z.array(z.strictObject({ name, description: z.string(), inputSchema: jsonObject })),
});
const provider = z.discriminatedUnion('deleted', [
  z.strictObject({ ...syncEntry, deleted: z.literal(false).optional(), config: jsonObject, secrets: z.record(z.string(), z.string()) }),
  z.strictObject({ ...syncEntry, deleted: z.literal(true) }),
]);
const connector = z.discriminatedUnion('transport', [
  z.strictObject({
    transport: z.literal('stdio'), name, command: id, args: z.array(z.string()).optional(),
    env: z.record(z.string(), z.string()).optional(), enabled: z.boolean().optional(),
    timeout: uint.optional(),
  }),
  z.strictObject({
    transport: z.literal('http'), name, url: z.url(),
    headers: z.record(z.string(), z.string()).optional(), enabled: z.boolean().optional(),
    timeout: uint.optional(),
  }),
]);
const connectorOutcome = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('ready') }),
  z.strictObject({ status: z.literal('localOnly'), reason: id }),
]);
const connectorChange = z.discriminatedUnion('deleted', [
  z.strictObject({ ...syncEntry, deleted: z.literal(false).optional(), connector }),
  z.strictObject({ ...syncEntry, deleted: z.literal(true) }),
]);
const permissionChange = z.discriminatedUnion('deleted', [
  z.strictObject({ ...syncEntry, deleted: z.literal(false).optional(), site: id, verdict: z.enum(['allowed', 'denied']) }),
  z.strictObject({ ...syncEntry, deleted: z.literal(true) }),
]);
const itemRef = z.union([z.strictObject({ id }), z.strictObject({ path: filePath })]);
const migrationOutcome = z.discriminatedUnion('status', [
  z.strictObject({ category: id, item: itemRef, status: z.enum(['applied', 'unchanged', 'ready']) }),
  z.strictObject({ category: id, item: itemRef, status: z.enum(['localOnly', 'failed']), reason: id }),
]);
const settings = z.strictObject({
  concurrency: z.int().positive(), autoUpdate: z.boolean(), autoBackup: z.boolean(),
  allowRemoteControl: z.boolean(),
});
const serverSettings = settings.extend({
  backupKeySet: z.boolean(),
  // When the data an undo returns to was taken; absent when no restore can be undone.
  undoRestoreAt: timestamp.optional(),
});

/**
 * The settings that shape how a task runs, as `readTaskPreferences` reads them on the
 * desktop: the language resolved, values left unset absent. The server takes no other key.
 */
export const taskPreferences = z.strictObject({
  browserPermissionConfigV2: browserPermissionConfigSchema.optional(),
  language: z.enum(['zh-CN', 'en-US']),
  activeModel: z.strictObject({ providerId: z.string(), modelId: z.string() }).optional(),
  maxOutputTokens: z.number().optional(),
  contextWindowSize: z.number().optional(),
  agentMaxTurns: z.number().optional(),
  disabledSkills: z.array(z.string()).optional(),
  disabledAgents: z.array(z.string()).optional(),
  labs: z.record(z.string(), z.boolean()).optional(),
  permissionMode: permissionMode.optional(),
  soul: z.strictObject({ proactivity: z.enum(['shy', 'companion', 'butler']) }).optional(),
  soulInitialized: z.boolean().optional(),
  safety: z.strictObject({ enableContentGuard: z.boolean(), bypass: z.array(z.string()) }).optional(),
});
export const TASK_PREFERENCE_KEYS = Object.keys(taskPreferences.shape) as Array<keyof z.output<typeof taskPreferences>>;

export const libraryMethods = {
  'migration.apply': {
    params: mutation({
      selection: z.strictObject({
        migrationId: z.uuidv4(), revision: z.int().positive(), providers: z.array(id), connectors: z.array(id), sitePermissions: z.array(id),
      }).optional(),
      memory: z.array(migrationFile).optional(), skills: z.array(migrationFile).optional(),
      agents: z.array(migrationFile).optional(), providers: z.array(provider).optional(),
      connectors: z.array(connectorChange).optional(), sitePermissions: z.array(permissionChange).optional(),
      deviceTools: z.array(deviceConnector).optional(),
      // The settings that shape how a task runs, resolved on the desktop; always carried.
      // The server checks `values` against `taskPreferences` and fails this item alone.
      preferences: z.strictObject({ hlc, values: jsonObject }).optional(),
    }),
    result: z.strictObject({ items: z.array(migrationOutcome) }),
  },
  'connectors.probe': { params: mutation({ connector }), result: connectorOutcome },
  'library.files.put': {
    params: mutation({ path: filePath, sha256, size: uint.max(MAX_LIBRARY_FILE_BYTES) }),
    result: transfer.extend({ kind: z.literal('upload'), offset: uint.max(MAX_LIBRARY_FILE_BYTES) }),
  },
  'library.pull': {
    params: z.strictObject({ since: hlc.nullable() }),
    result: z.strictObject({ changes: z.array(libraryChange), cursor: hlc.nullable(), transfers: z.array(transfer) }),
  },
  'library.push': {
    params: mutation({ changes: z.array(libraryChange) }),
    result: ack.extend({
      failed: z.array(z.strictObject({ path: filePath, status: z.literal('failed'), reason: id })).optional(),
    }),
  },
  'settings.get': { params: empty, result: serverSettings },
  'settings.pull': {
    params: z.strictObject({ since: uint.nullable() }),
    result: z.strictObject({ cursor: uint, changes: z.array(z.strictObject({
      ...syncEntry, category: z.enum(['providers', 'connectors', 'sitePermissions']), ownerDeviceId: id, deleted: z.boolean(),
    })) }),
  },
  'settings.patch': { params: mutation(settings.partial().shape), result: serverSettings },
};

export const libraryEvents = {
  'library.changed': z.strictObject({ cursor: hlc }),
  'settings.changed': z.strictObject({ cursor: uint }),
};

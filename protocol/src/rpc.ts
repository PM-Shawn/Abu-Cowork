import { z } from 'zod';
import { ProtocolError } from './errors.ts';
import { id, jsonObject, jsonValue, transfer, uint } from './methods/common.ts';
import { futurePairMethods, sessionEvents, sessionMethods } from './methods/session.ts';
import { libraryEvents, libraryMethods } from './methods/library.ts';
import { taskEvents, taskMethods } from './methods/tasks.ts';
import { inputMethods } from './methods/inputs.ts';
import { fileMethods } from './methods/files.ts';
import { handoffEvents, handoffMethods } from './methods/handoff.ts';
import { schedulerEvents, schedulerMethods } from './methods/scheduler.ts';
import { adminEvents, adminMethods } from './methods/admin.ts';
import { todoEvents, todoMethods } from './methods/todos.ts';
import { deviceSkillMethods } from './methods/deviceSkills.ts';
import { teamMethods } from './methods/teams.ts';
import { futureMethods as futurePhaseMethods } from './methods/future.ts';

type MethodSchemas = { params: z.ZodType; result: z.ZodType };

export const methods = {
  ...sessionMethods,
  ...libraryMethods,
  ...taskMethods,
  ...inputMethods,
  ...fileMethods,
  ...handoffMethods,
  ...schedulerMethods,
  ...adminMethods,
  ...todoMethods,
  ...deviceSkillMethods,
  ...teamMethods,
} satisfies Record<string, MethodSchemas>;

export type RpcMethod = keyof typeof methods;

export const futureMethods = { ...futurePairMethods, ...futurePhaseMethods } satisfies Record<string, MethodSchemas>;

export const events = {
  ...sessionEvents,
  ...libraryEvents,
  ...taskEvents,
  ...handoffEvents,
  ...schedulerEvents,
  ...adminEvents,
  ...todoEvents,
} satisfies Record<string, z.ZodType>;

export const ALPN = { session: 'abu/1', pair: 'abu-pair/1', bulk: 'abu-bulk/1', http: 'abu-http/1' } as const;
export interface BulkHeader {
  transferId: string;
  kind: 'upload' | 'download' | 'writeBack' | 'backup' | 'restore' | 'screencast' | 'toolResult';
  offset: number;
}
export const bulkHeaderSchema: z.ZodType<BulkHeader> = transfer;
/**
 * Why the server closed an `abu-bulk/1` connection in the middle of a download: the file no
 * longer holds the content it had when it was offered. The computer asks for the list of
 * results again.
 */
export const BULK_CLOSE_CHANGED = { code: 1, reason: 'changed' } as const;
/**
 * Why the server closed an `abu-bulk/1` connection in the middle of a download: the offer ended
 * on the way (its device was removed). The stream is never finished, so the computer keeps none
 * of what arrived.
 */
export const BULK_CLOSE_ENDED = { code: 1, reason: 'ended' } as const;
/**
 * The server's one-line answer to an `abu-bulk/1` upload stream or speed test. `refused`: the
 * bytes arrived whole and the server would not keep them; `error` is that refusal as the
 * JSON-RPC error it is, and the computer handles it as it handles that error answering a request.
 */
export const bulkUploadAckSchema = z.union([
  z.strictObject({ ok: z.literal(true) }),
  z.strictObject({
    ok: z.literal(false),
    reason: z.enum(['unknownTransfer', 'transferInProgress', 'offsetMismatch', 'sizeMismatch', 'digestMismatch', 'cancelled', 'expired']),
  }),
  z.strictObject({ ok: z.literal(false), reason: z.literal('refused'), error: z.strictObject({ code: z.int(), message: z.string() }) }),
]);
export type BulkUploadAck = z.infer<typeof bulkUploadAckSchema>;

const rpcMethods = new Map<string, MethodSchemas>(Object.entries({ ...methods, ...futureMethods }));
const eventSchemas = new Map<string, z.ZodType>(Object.entries(events));
export const notificationMethods: ReadonlySet<string> = new Set<RpcMethod>(['session.presence']);
/**
 * Events the server sends to the devices connected now and does not keep: a device that connects
 * later reads the lists. Each carries the `seq` of the last kept event, which it does not advance.
 */
export const unkeptEvents: ReadonlySet<string> = new Set<keyof typeof events>([
  'conversation.output', 'conversation.usage', 'library.changed', 'settings.changed', 'device.remoteControlChanged',
  'automations.changed', 'todos.changed',
]);

const jsonrpc = z.literal('2.0');
const requestId = z.union([z.string(), z.int(), z.null()]);
/**
 * `dataEpoch`: the server data the request belongs to (`session.hello`). Every request of a
 * device and of the server to a computer carries it from the greeting on, and one that names other
 * data is refused with `dataEpochChanged` before anything is read or written.
 */
const request = z.strictObject({ jsonrpc, id: requestId, method: id, dataEpoch: id.optional(), params: jsonObject.optional() });
const presenceNotification = z.strictObject({
  jsonrpc, method: z.literal('session.presence'), params: sessionMethods['session.presence'].params,
});
const eventNotification = z.strictObject({
  jsonrpc, method: z.literal('event'), params: z.strictObject({
    seq: uint, type: id, conversationId: id.optional(), payload: jsonValue,
  }),
});
const result = z.strictObject({ jsonrpc, id: requestId, result: jsonValue });
const error = z.strictObject({
  jsonrpc, id: requestId, error: z.strictObject({
    code: z.int(), message: z.string(), data: jsonValue.optional(),
  }),
});
const envelope = z.union([request, presenceNotification, eventNotification, result, error]);
export type RpcMessage = z.input<typeof envelope>;

export function encodeLine(message: RpcMessage): string {
  return JSON.stringify(message) + '\n';
}

export function decodeLine(line: string, isolateInvalidOutput = false): RpcMessage {
  const content = line.replace(/\r?\n$/, '');
  if (/[\r\n]/.test(content)) throw new ProtocolError('Expected one NDJSON message');

  let raw: unknown;
  try {
    raw = JSON.parse(content);
  } catch (cause) {
    throw new ProtocolError('Invalid JSON-RPC JSON', { cause });
  }
  const parsed = envelope.safeParse(raw);
  if (!parsed.success) throw new ProtocolError('Invalid JSON-RPC message', { cause: parsed.error });

  const message = parsed.data;
  if ('method' in message && 'id' in message) {
    const schemas = rpcMethods.get(message.method);
    if (!schemas || notificationMethods.has(message.method)) {
      throw new ProtocolError(`Unknown RPC request method: ${message.method}`);
    }
    const params = schemas.params.safeParse(message.params);
    if (!params.success) throw new ProtocolError(`Invalid params for ${message.method}`, { cause: params.error });
  } else if ('method' in message && message.method === 'event') {
    const schema = eventSchemas.get(message.params.type);
    if (!schema) throw new ProtocolError(`Unknown event type: ${message.params.type}`);
    const payload = schema.safeParse(message.params.payload);
    if (!payload.success && isolateInvalidOutput && message.params.type === 'conversation.output') {
      return { ...message, params: { ...message.params, payload: null } };
    }
    if (!payload.success) throw new ProtocolError(`Invalid payload for ${message.params.type}`, { cause: payload.error });
  }
  // Keep wire key order and optional fields. Handlers can apply method defaults at dispatch.
  return raw as RpcMessage;
}

import { z } from 'zod';
import { id, uint } from './methods/common.ts';

export const OUTPUT_BYTES = 64 * 1024;
export const OUTPUT_MESSAGE_BYTES = 1024 * 1024;
export const OUTPUT_SNAPSHOT_BYTES = 8 * 1024 * 1024;
const key = id.max(256).refine(value => !Object.hasOwn(Object.prototype, value));
const edit = z.strictObject({ at: uint, text: z.string() });
const message = z.strictObject({
  id: key, loopId: key, timestamp: uint, content: edit, isStreaming: z.boolean(),
  thinking: edit.optional(), thinkingDuration: z.number().nonnegative().optional(),
});
const step = z.strictObject({
  id: key, messageId: key.optional(), toolCallId: key.optional(), label: z.string(), toolName: z.string(),
  type: z.enum(['thinking', 'tool', 'skill', 'file-read', 'file-write', 'file-create', 'command', 'search', 'mcp', 'delegate']),
  status: z.enum(['pending', 'running', 'completed', 'error']), source: z.enum(['agent', 'skill', 'mcp']),
  startTime: uint.optional(), detail: z.string().optional(),
  /** What a command step's title is built from, as a saved step keeps it. */
  purpose: z.string().optional(), background: z.literal(true).optional(),
});
const status = z.enum(['idle', 'thinking', 'tool-calling', 'streaming', 'rate-limited']);
export const liveFrame = z.discriminatedUnion('m', [
  z.strictObject({ p: z.literal('chat'), m: z.literal('message'), a: z.tuple([key, message]) }),
  z.strictObject({ p: z.literal('chat'), m: z.literal('deleteMessagesFrom'), a: z.tuple([key, key]) }),
  z.strictObject({ p: z.literal('chat'), m: z.literal('setAgentStatus'), a: z.tuple([key, status]) }),
  z.strictObject({ p: z.literal('chat'), m: z.literal('setRetryInfo'), a: z.tuple([key, z.strictObject({
    attempt: z.int().positive(), maxAttempts: z.int().positive(), delayMs: z.number().nonnegative(),
  }).refine(info => info.attempt <= info.maxAttempts).nullable()]) }),
  z.strictObject({ p: z.literal('exec'), m: z.literal('step'), a: z.tuple([key, key, step]) }),
  z.strictObject({ p: z.literal('chat'), m: z.literal('deferred'), a: z.tuple([key]) }),
]);
export const liveOutput = z.strictObject({
  conversationId: key, runId: key, attemptId: key, number: uint, frames: z.array(liveFrame),
});
export const liveEvent = liveOutput.refine(value => new TextEncoder().encode(JSON.stringify(value)).length <= OUTPUT_BYTES);
const snapshot = liveOutput.refine(value => value.frames.every(frame =>
  frame.m !== 'deleteMessagesFrom' && (frame.m !== 'message' ||
    (frame.a[1].content.at === 0 && !frame.a[1].thinking?.at)))
  && new TextEncoder().encode(JSON.stringify(value)).length <= OUTPUT_SNAPSHOT_BYTES);
export const watchResult = z.strictObject({ output: snapshot.nullable() });
export type LiveFrame = z.output<typeof liveFrame>;
export type LiveOutput = z.output<typeof liveOutput>;

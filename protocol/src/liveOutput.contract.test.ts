import { describe, expect, it } from 'vitest';
import { events, methods } from './rpc.ts';
import { workerMethods, workerNotifications } from './worker.ts';
import { OUTPUT_SNAPSHOT_BYTES, watchResult } from './liveOutput.ts';

const output = { conversationId: 'c', runId: 'r', attemptId: 'a', number: 1, frames: [] };
const frames = [
  { p: 'chat', m: 'message', a: ['c', { id: 'm', loopId: 'r', timestamp: 1, content: { at: 0, text: 'hello' }, isStreaming: true }] },
  { p: 'chat', m: 'deleteMessagesFrom', a: ['c', 'm'] },
  { p: 'chat', m: 'setAgentStatus', a: ['c', 'streaming'] },
  { p: 'exec', m: 'step', a: ['c', 'r', { id: 's', type: 'tool', label: 'Work', toolName: 'tool', status: 'running', source: 'agent' }] },
  { p: 'chat', m: 'deferred', a: ['c'] },
];

describe('live output wire format', () => {
  it('checks text offsets, snapshot origins and distinct byte limits', () => {
    const value = (content: unknown, thinking = { at: 0, text: '' }) => ({ ...output, frames: [
      { p: 'chat', m: 'message', a: ['c', { id: 'm', loopId: 'r', timestamp: 1, content, thinking, isStreaming: true }] },
    ] });
    const valid = { at: 2, text: 'hi' };
    const event = events['conversation.output'];
    expect(event.parse(value(valid))).toBeDefined();
    expect(watchResult.safeParse({ output: value(valid) }).success).toBe(false);
    for (const part of [{ ...valid, at: -1 }, { ...valid, at: 0.2 }, { ...valid, extra: true }]) {
      expect(event.safeParse(value(part)).success).toBe(false);
      expect(event.safeParse(value(valid, part)).success).toBe(false);
    }
    const big = value({ at: 0, text: 'x'.repeat(80_000) });
    expect(event.safeParse(big).success).toBe(false);
    expect(watchResult.parse({ output: big })).toEqual({ output: big });
    const frames = Array(Math.ceil(OUTPUT_SNAPSHOT_BYTES / 80_000)).fill(big.frames[0]);
    expect(watchResult.safeParse({ output: { ...output, frames } }).success).toBe(false);
  });
  it('requires a conversation to watch and an empty stop request', () => {
    expect(methods['conversations.watch'].params.parse({ id: 'c' })).toEqual({ id: 'c' });
    expect(methods['conversations.watch'].params.safeParse({}).success).toBe(false);
    expect(methods['conversations.unwatch'].params.parse({})).toEqual({});
    expect(methods['conversations.unwatch'].params.safeParse({ id: 'c' }).success).toBe(false);
    expect(workerMethods['worker.watch'].params.safeParse({ watching: 1 }).success).toBe(false);
    expect(workerMethods['worker.watch'].params.parse({ watching: true })).toEqual({ watching: true });
    for (const value of [null, output]) expect(methods['conversations.watch'].result.parse({ output: value }).output).toEqual(value);
  });
  it.each(frames)('checks the exact arguments of $m at both boundaries', frame => {
    for (const schema of [events['conversation.output'], workerNotifications['run.output']]) {
      expect(schema.parse({ ...output, frames: [frame] }).frames).toEqual([frame]);
      for (const a of [[], [...frame.a, 'extra'], [...frame.a.slice(0, -1), false]]) {
        expect(schema.safeParse({ ...output, frames: [{ ...frame, a }] }).success).toBe(false);
      }
      expect(schema.safeParse({ ...output, number: -1 }).success).toBe(false);
    }
  });
});

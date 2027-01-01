import { describe, expect, it } from 'vitest';
import { SubagentPresentation } from './subagentPresentation';
import type { SubagentTurnState } from './subagentContinuation';
import { ACTIVE_TOOL_RESULT_MAX_IMAGES_PER_RUN } from './activeToolResultContent';

function turn(assistantMessageId: string): SubagentTurnState {
  return { index: 0, assistantMessageId, modelCompleted: true,
    calls: [{ id: 'call_1', name: 'write_file', input: { path: 'report.txt', content: 'report' } },
      { id: 'call_2', name: 'read_file', input: { path: 'source.txt' } }],
    records: {}, compactionReads: {}, instructions: [], text: '', shouldContinue: true, stopReason: 'tool_use',
    sawThinking: false, malformedToolCallSeen: false };
}

describe('SubagentPresentation', () => {
  it('retains a completed operation across a suspended batch and later context compaction', () => {
    const first = turn('assistant-1');
    const presentation = new SubagentPresentation();
    expect(presentation.snapshot(first)).toHaveLength(2);
    first.records.call_1 = { input: { path: '/workspace/report.txt', content: 'report' },
      result: { id: 'call_1', result: 'Written', error: false, duration: 1 } };
    const restored = new SubagentPresentation(presentation.snapshot(first));
    expect(restored.snapshot()[0]).toMatchObject({ input: { path: '/workspace/report.txt' }, result: 'Written' });
    first.records.call_2 = { result: { id: 'call_2', result: 'Source', error: false, duration: 1 } };
    expect(restored.snapshot(first)).toHaveLength(2);
    const second = turn('assistant-2');
    second.calls = [second.calls[0]];
    second.records.call_1 = { result: { id: 'call_1', result: 'Revised', error: false, duration: 1 } };
    const complete = restored.snapshot(second);
    expect(complete.map(call => call.result)).toEqual(['Written', 'Source', 'Revised']);
    expect(new Set(complete.map(call => call.id)).size).toBe(3);
    complete[0].input.path = 'changed-by-caller';
    expect(restored.snapshot()[0].input.path).toBe('/workspace/report.txt');
  });

  it('rejects duplicate identities in saved presentation records', () => {
    const call = { id: 'duplicate', name: 'read_file', input: {} };
    expect(() => new SubagentPresentation([call, call])).toThrow('Duplicate subagent presentation identity');
  });

  it('bounds retained images across restored and newly completed tools while preserving every operation', () => {
    const presentation = new SubagentPresentation(Array.from({ length: ACTIVE_TOOL_RESULT_MAX_IMAGES_PER_RUN }, (_, index) => ({
      id: `saved-${index}`, name: 'read_file', input: { path: `image-${index}.png` }, result: `Image ${index}`,
      resultContent: [{ type: 'image' as const, source: { type: 'base64' as const, media_type: 'image/png', data: 'AAAA' } }],
    })));
    const current = turn('assistant-current');
    current.calls = [current.calls[0]];
    current.records.call_1 = { result: { id: 'call_1', result: 'Latest image', duration: 1, error: false,
      resultContent: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }] } };
    const saved = presentation.snapshot(current);
    expect(saved).toHaveLength(ACTIVE_TOOL_RESULT_MAX_IMAGES_PER_RUN + 1);
    expect(saved.filter(call => call.resultContent?.some(block => block.type === 'image'))).toHaveLength(ACTIVE_TOOL_RESULT_MAX_IMAGES_PER_RUN);
    expect(saved[0]).toEqual({ id: 'saved-0', name: 'read_file', input: { path: 'image-0.png' }, result: 'Image 0' });
    expect(saved.at(-1)).toMatchObject({ result: 'Latest image', resultContent: [{ type: 'image' }] });
    expect(new SubagentPresentation(saved).snapshot()).toEqual(saved);
  });
});

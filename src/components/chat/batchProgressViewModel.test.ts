import { beforeEach, describe, expect, it } from 'vitest';
import { getI18n, initLanguage } from '@/i18n';
import { TOOL_NAMES } from '@/core/tools/toolNames';
import type { ToolCall } from '@/types';
import {
  rowsFromCloudBatch,
  rowsFromLegacyResult,
  savedMemberSteps,
  shouldRenderBatchProgressCard,
} from './batchProgressViewModel';

describe('a batch that works on the server', () => {
  const identity = { conversationId: 'c', assistantMessageId: 'a', batchToolCallId: 'batch' };
  const call: ToolCall = {
    id: 'batch', name: TOOL_NAMES.RUN_AGENT_BATCH,
    input: { concurrency: 2, tasks: ['One', 'Two', 'Three', 'Four'].map(task => ({ task })) },
  };
  const statuses = (toolCall: ToolCall) => rowsFromCloudBatch(identity, toolCall, [], getI18n()).map(row => row.status);

  it('shows as many tasks at work as the call allows and the rest waiting', () => {
    expect(statuses(call)).toEqual(['running', 'running', 'queued', 'queued']);
    expect(statuses({ ...call, input: { tasks: call.input.tasks } })).toEqual(['running', 'running', 'running', 'running']);
  });

  it('gives the place of a task that ended to the next one', () => {
    expect(statuses({ ...call, batchTerminalSummary: {
      version: 1, batch: identity, taskCount: 4, counts: { succeeded: 1, failed: 0, stopped: 0, incomplete: 0 },
      tasks: [{ taskIndex: 1, status: 'succeeded', terminalReason: 'completed' }],
    } })).toEqual(['running', 'succeeded', 'running', 'queued']);
  });

  it('reads what each expert did from the saved steps of the call', () => {
    const child = (index: number, toolName: string) => ({ id: `${index}-${toolName}`, toolCallId: toolName, type: 'tool' as const, label: toolName,
      status: 'completed' as const, toolName, batchTask: { index, label: 'x' } });
    const steps = savedMemberSteps([
      { id: 'a', role: 'assistant', content: '', timestamp: 1, executionSteps: [{ id: 's', toolCallId: 'batch', type: 'delegate', label: 'batch',
        status: 'completed', childSteps: [child(0, 'read_file'), child(1, 'web_search'), child(0, 'write_file')] }] },
      { id: 'b', role: 'assistant', content: '', timestamp: 2 },
    ], 'batch');
    expect(rowsFromCloudBatch(identity, call, steps, getI18n()).map(row => [row.toolCallCount, row.lastToolName]))
      .toEqual([[2, 'write_file'], [1, 'web_search'], [0, undefined], [0, undefined]]);
  });
});

function legacyToolCall(result: string, extra: Partial<ToolCall> = {}): ToolCall {
  return {
    id: 'legacy-batch',
    name: TOOL_NAMES.RUN_AGENT_BATCH,
    input: { tasks: [{ task: 'Inspect page' }, { task: 'Write summary' }] },
    result,
    ...extra,
  };
}

describe('legacy batch progress inference', () => {
  beforeEach(() => {
    initLanguage('en-US');
  });

  it('infers all succeeded rows from the historical English aggregate header', () => {
    const toolCall = legacyToolCall('2 sub-tasks total: 2 succeeded, 0 failed');

    expect(rowsFromLegacyResult(toolCall, getI18n())?.map((row) => row.status)).toEqual([
      'succeeded',
      'succeeded',
    ]);
    expect(shouldRenderBatchProgressCard(toolCall)).toBe(true);
  });

  it('infers mixed terminal rows from historical Chinese aggregate sections', () => {
    const toolCall = legacyToolCall([
      '共 2 个子任务，成功 1，失败 1',
      '',
      '### 子任务 1: Inspect page',
      'page result',
      '',
      '### 子任务 2: Write summary',
      '[失败] worker error',
    ].join('\n'));

    expect(rowsFromLegacyResult(toolCall, getI18n())?.map((row) => row.status)).toEqual([
      'succeeded',
      'failed',
    ]);
  });

  it('infers structured legacy rows only from a complete boolean ok projection', () => {
    const toolCall = legacyToolCall(JSON.stringify([
      { task: 'Inspect page', ok: true, data: { title: 'A' } },
      { task: 'Write summary', ok: false, error: 'invalid output' },
    ]));

    expect(rowsFromLegacyResult(toolCall, getI18n())?.map((row) => row.status)).toEqual([
      'succeeded',
      'failed',
    ]);
  });

  it('rejects unrecognized or count-mismatched terminal output so the generic result can render', () => {
    const unrecognized = legacyToolCall('ok');
    const mismatched = legacyToolCall('3 sub-tasks total: 3 succeeded, 0 failed');

    expect(rowsFromLegacyResult(unrecognized, getI18n())).toBeUndefined();
    expect(rowsFromLegacyResult(mismatched, getI18n())).toBeUndefined();
    expect(shouldRenderBatchProgressCard(unrecognized)).toBe(false);
    expect(shouldRenderBatchProgressCard(mismatched)).toBe(false);
  });
});

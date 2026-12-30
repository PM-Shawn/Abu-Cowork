import { describe, it, expect } from 'vitest';
import { makeBatchKey, type BatchIdentity, type BatchTerminalSummary, type Message, type ToolCall } from '@/types';
import type { ExecutionStep, TaskExecution } from '@/types/execution';
import { useBatchProgressStore, type BatchEntry } from '@/stores/batchProgressStore';
import { collectMemberDispatches, findRunningDispatch, parseMemberAddress, stopTargetOf, summarizeByMember, type MemberDispatch } from './teamDispatches';

function step(over: Partial<ExecutionStep>): ExecutionStep {
  return { id: 's', executionId: 'e', type: 'tool', label: 'x', status: 'completed', toolName: 'read_file', toolInput: {}, source: 'agent', detailBlocks: [], ...over };
}

describe('parseMemberAddress / findRunningDispatch (direct instruction to a running member)', () => {
  it('reads the agent chip or a leading @name and requires a body', () => {
    expect(parseMemberAddress('@zz取数员 先看 Q3', 'zz取数员')).toEqual({ member: 'zz取数员', body: '先看 Q3' });
    expect(parseMemberAddress('先看 Q3', 'zz取数员')).toEqual({ member: 'zz取数员', body: '先看 Q3' });
    expect(parseMemberAddress('@zz取数员', 'zz取数员')).toBeNull();
    expect(parseMemberAddress('  @zz撰写员   改成三段  ')).toEqual({ member: 'zz撰写员', body: '改成三段' });
    expect(parseMemberAddress('@zz撰写员')).toBeNull();
    expect(parseMemberAddress('顺便改一下')).toBeNull();
  });

  it('picks the member\'s newest live running hand-off only', () => {
    const base = { kind: 'delegate' as const, identity: { conversationId: 'c1', batchToolCallId: 'x' }, taskIndex: 0, label: 'l', stepCount: 0 };
    const dispatches: MemberDispatch[] = [
      { ...base, key: 'a:0', agent: 'zz取数员', status: 'running', live: true },
      { ...base, key: 'b:0', agent: 'zz取数员', status: 'completed', live: true },
      { ...base, key: 'c:0', agent: 'zz撰写员', status: 'running', live: false },
      { ...base, key: 'd:0', agent: 'zz取数员', status: 'running', live: true },
    ];
    expect(findRunningDispatch(dispatches, 'zz取数员')?.key).toBe('d:0');
    expect(findRunningDispatch(dispatches, 'zz撰写员')).toBeNull();
    expect(findRunningDispatch(dispatches, 'zz队长')).toBeNull();
  });
});

describe('collectMemberDispatches', () => {
  it('reads live delegate steps (with children) and batch children grouped by task', () => {
    const exec: TaskExecution = {
      id: 'e1', conversationId: 'c1', loopId: 'l1', status: 'running', startTime: 10, plannedSteps: [], planParsed: false,
      steps: [
        step({ id: 'd1', type: 'delegate', toolName: 'delegate_to_agent', toolCallId: 'tc-d', agentName: 'zz取数员', status: 'running', startTime: 11,
          toolInput: { agent_name: 'zz取数员', task: '整理数据' }, childSteps: [step({ id: 'c1', status: 'running' })] }),
        step({ id: 'b1', type: 'delegate', toolName: 'run_agent_batch', toolCallId: 'tc-b', status: 'completed', startTime: 20, childSteps: [
          step({ id: 'c2', batchTask: { index: 0, label: '任务A', agent: 'zz取数员' } }),
          step({ id: 'c3', batchTask: { index: 1, label: '任务B', agent: 'zz撰写员' }, status: 'error' }),
          step({ id: 'c4', batchTask: { index: 1, label: '任务B', agent: 'zz撰写员' } }),
        ] }),
      ],
    } as TaskExecution;
    const result = collectMemberDispatches({ conversationId: 'c1', executions: [exec], messages: [] });
    expect(result.map((d) => [d.agent, d.kind, d.taskIndex, d.status, d.stepCount, d.label])).toEqual([
      ['zz取数员', 'delegate', 0, 'running', 1, '整理数据'],
      ['zz取数员', 'batch', 0, 'completed', 1, '任务A'],
      ['zz撰写员', 'batch', 1, 'error', 2, '任务B'],
    ]);
    expect(result[0].identity).toEqual({ conversationId: 'c1', batchToolCallId: 'tc-d' });
    expect(result[1].identity).toEqual({ conversationId: 'c1', batchToolCallId: 'tc-b' });
  });

  it('falls back to persisted message snapshots and prefers the live copy of the same call', () => {
    const messages: Message[] = [{
      id: 'a1', role: 'assistant', content: '', timestamp: 5,
      executionSteps: [
        { id: 'd1', toolCallId: 'tc-d', type: 'delegate', label: '委派给 zz取数员', status: 'completed', toolName: 'delegate_to_agent', agentName: 'zz取数员',
          childSteps: [{ id: 'c1', type: 'tool', label: 'read', status: 'completed', toolName: 'read_file' }] },
        { id: 'd2', toolCallId: 'tc-old', type: 'delegate', label: '委派给 zz撰写员', status: 'completed', toolName: 'delegate_to_agent', agentName: 'zz撰写员' },
      ],
    }];
    const liveExec = {
      id: 'e1', conversationId: 'c1', loopId: 'l1', status: 'running', startTime: 10, plannedSteps: [], planParsed: false,
      steps: [step({ id: 'd1', type: 'delegate', toolName: 'delegate_to_agent', toolCallId: 'tc-d', agentName: 'zz取数员', status: 'running' })],
    } as TaskExecution;
    const result = collectMemberDispatches({ conversationId: 'c1', executions: [liveExec], messages });
    const byKey = Object.fromEntries(result.map((d) => [d.key, d]));
    expect(byKey['tc-d:0'].live).toBe(true);
    expect(byKey['tc-d:0'].status).toBe('running');
    expect(byKey['tc-old:0']).toMatchObject({ live: false, agent: 'zz撰写员', identity: { conversationId: 'c1', assistantMessageId: 'a1', batchToolCallId: 'tc-old' } });
  });

  it('counts every task of a started batch, even members that never called a tool (live)', () => {
    const tasks = [
      { agent_name: 'zz取数员', task: '做个自我介绍' },
      { agent_name: 'zz撰写员', task: '做个自我介绍' },
      { type: 'research', task: '预设角色任务' },
    ];
    const exec = {
      id: 'e1', conversationId: 'c1', loopId: 'l1', status: 'running', startTime: 10, plannedSteps: [], planParsed: false,
      steps: [step({ id: 'b1', type: 'delegate', toolName: 'run_agent_batch', toolCallId: 'tc-b', status: 'running', toolInput: { tasks }, childSteps: [] })],
    } as TaskExecution;
    const progress = (status: BatchEntry['tasks'][number]['status']) => ({ label: '做个自我介绍', status, toolCallCount: 0, steps: [] });
    const entry = {
      identity: { conversationId: 'c1', assistantMessageId: 'a1', batchToolCallId: 'tc-b' },
      startedAt: 10, tasks: [progress('succeeded'), progress('running'), progress('running')],
      runLeaseCount: 1, viewLeaseCount: 0, retainedRichBytes: 0, lastRichAccessTick: 0,
    } as BatchEntry;
    const result = collectMemberDispatches({ conversationId: 'c1', executions: [exec], messages: [], batches: [entry] });
    expect(result.map((d) => [d.agent, d.kind, d.taskIndex, d.status, d.stepCount, d.label])).toEqual([
      ['zz取数员', 'batch', 0, 'completed', 0, '做个自我介绍'],
      ['zz撰写员', 'batch', 1, 'running', 0, '做个自我介绍'],
    ]);
  });

  // The batch tool stores its progress under the identity it was called with,
  // which names the dispatching assistant message. A live step does not carry
  // that message id, so the hand-off takes the identity from the entry itself.
  it('gives a live batch hand-off the identity its progress entry is stored under', () => {
    const stored: BatchIdentity = { conversationId: 'c1', assistantMessageId: 'a1', batchToolCallId: 'tc-b' };
    const store = useBatchProgressStore.getState();
    store.initBatch(stored, ['任务A', '任务B']);
    store.setTaskRunning(stored, 0);
    store.setTaskRunning(stored, 1);
    store.setTaskTerminal(stored, 0, { status: 'stopped', reason: 'aborted' });
    const exec = {
      id: 'e1', conversationId: 'c1', loopId: 'l1', status: 'running', startTime: 10, plannedSteps: [], planParsed: false,
      steps: [step({ id: 'b1', type: 'delegate', toolName: 'run_agent_batch', toolCallId: 'tc-b', status: 'running',
        toolInput: { tasks: [{ agent_name: 'zz取数员', task: '任务A' }, { agent_name: 'zz撰写员', task: '任务B' }] }, childSteps: [] })],
    } as TaskExecution;
    try {
      const batches = useBatchProgressStore.getState().batches;
      const result = collectMemberDispatches({ conversationId: 'c1', executions: [exec], messages: [], batches: Object.values(batches) });
      expect(result.map((d) => [d.agent, d.status])).toEqual([['zz取数员', 'interrupted'], ['zz撰写员', 'running']]);
      for (const d of result) {
        expect(makeBatchKey(d.identity)).toBe(makeBatchKey(stored));
        expect(batches[makeBatchKey(d.identity)]?.tasks[d.taskIndex].label).toBe(d.label);
      }
    } finally {
      store.clearBatch(stored);
    }
  });

  it('does not count a batch that never started (rejected before any task ran)', () => {
    const exec = {
      id: 'e1', conversationId: 'c1', loopId: 'l1', status: 'completed', startTime: 10, plannedSteps: [], planParsed: false,
      steps: [step({ id: 'b1', type: 'delegate', toolName: 'run_agent_batch', toolCallId: 'tc-b', status: 'completed',
        toolInput: { tasks: [{ agent_name: 'zz取数员', task: 'x' }] }, childSteps: [] })],
    } as TaskExecution;
    expect(collectMemberDispatches({ conversationId: 'c1', executions: [exec], messages: [] })).toEqual([]);
  });

  it('restores zero-tool batch hand-offs from the persisted call and its terminal summary', () => {
    const summary: BatchTerminalSummary = {
      version: 1,
      batch: { conversationId: 'c1', assistantMessageId: 'a1', batchToolCallId: 'tc-b' },
      taskCount: 2,
      counts: { succeeded: 1, failed: 1, stopped: 0, incomplete: 0 },
      tasks: [
        { taskIndex: 0, status: 'succeeded', terminalReason: 'completed' },
        { taskIndex: 1, status: 'failed', terminalReason: 'error' },
      ],
    };
    const call: ToolCall = {
      id: 'tc-b', name: 'run_agent_batch', batchTerminalSummary: summary,
      input: { tasks: [{ agent_name: 'zz取数员', task: '做个自我介绍' }, { agent_name: 'zz撰写员', task: 'a'.repeat(70) }] },
    };
    const messages: Message[] = [{
      id: 'a1', role: 'assistant', content: '', timestamp: 5, toolCalls: [call],
      // Snapshots drop toolInput, and a text-only member leaves no child steps.
      executionSteps: [{ id: 'b1', toolCallId: 'tc-b', type: 'delegate', label: '批量', status: 'completed', toolName: 'run_agent_batch' }],
    }];
    const result = collectMemberDispatches({ conversationId: 'c1', executions: [], messages });
    expect(result.map((d) => [d.agent, d.taskIndex, d.status, d.stepCount, d.live, d.label])).toEqual([
      ['zz取数员', 0, 'completed', 0, false, '做个自我介绍'],
      ['zz撰写员', 1, 'error', 0, false, `${'a'.repeat(60)}…`],
    ]);
    expect(summarizeByMember(['zz取数员', 'zz撰写员'], result).map((m) => [m.agent, m.status, m.dispatches.length])).toEqual([
      ['zz取数员', 'completed', 1],
      ['zz撰写员', 'error', 1],
    ]);
  });

  it('falls back to the finished calls when a reload lost the execution-step snapshot', () => {
    const summary: BatchTerminalSummary = {
      version: 1,
      batch: { conversationId: 'c1', assistantMessageId: 'a1', batchToolCallId: 'tc-b' },
      taskCount: 2,
      counts: { succeeded: 1, failed: 0, stopped: 1, incomplete: 0 },
      tasks: [
        { taskIndex: 0, status: 'succeeded', terminalReason: 'completed' },
        { taskIndex: 1, status: 'stopped', terminalReason: 'aborted' },
      ],
    };
    const messages: Message[] = [
      { id: 'a1', role: 'assistant', content: '', timestamp: 5, toolCalls: [
        { id: 'tc-b', name: 'run_agent_batch', startTime: 6, batchTerminalSummary: summary,
          input: { tasks: [{ agent_name: 'zz取数员', task: '取数' }, { agent_name: 'zz撰写员', task: '写稿' }] } },
        // Rejected before running: no terminal metadata, not a hand-off.
        { id: 'tc-rejected', name: 'run_agent_batch', input: { tasks: [{ agent_name: 'zz取数员', task: 'x' }] }, result: 'error' },
      ] },
      { id: 'a2', role: 'assistant', content: '', timestamp: 7, toolCalls: [
        { id: 'tc-d', name: 'delegate_to_agent', startTime: 8, subagentStopReason: 'completed', input: { agent_name: 'zz撰写员', task: '验收' } },
        { id: 'tc-pending', name: 'delegate_to_agent', input: { agent_name: 'zz取数员', task: '未跑完' } },
      ] },
    ];
    const result = collectMemberDispatches({ conversationId: 'c1', executions: [], messages });
    expect(result.map((d) => [d.key, d.agent, d.kind, d.status, d.label, d.identity.assistantMessageId])).toEqual([
      ['tc-b:0', 'zz取数员', 'batch', 'completed', '取数', 'a1'],
      ['tc-b:1', 'zz撰写员', 'batch', 'interrupted', '写稿', 'a1'],
      ['tc-d:0', 'zz撰写员', 'delegate', 'completed', '验收', 'a2'],
    ]);
  });

  it('tracks last activity for live dispatches and marks hand-offs of an interrupted run', () => {
    const exec: TaskExecution = {
      id: 'e1', conversationId: 'c1', loopId: 'l1', status: 'running', startTime: 10, plannedSteps: [], planParsed: false,
      steps: [step({ id: 'd1', type: 'delegate', toolName: 'delegate_to_agent', toolCallId: 'tc-d', agentName: 'a', status: 'running', startTime: 11,
        childSteps: [step({ id: 'c1', startTime: 20, endTime: 25 }), step({ id: 'c2', status: 'running', startTime: 40 })] })],
    } as TaskExecution;
    const live = collectMemberDispatches({ conversationId: 'c1', executions: [exec], messages: [] });
    expect(live[0].lastActivityAt).toBe(40);
    const messages: Message[] = [
      { id: 'u1', role: 'user', content: 'go', timestamp: 4, loopId: 'loop-x', runState: 'interrupted' },
      { id: 'a1', role: 'assistant', content: '', timestamp: 5, loopId: 'loop-x',
        executionSteps: [{ id: 'd2', toolCallId: 'tc-x', type: 'delegate', label: 'x', status: 'completed', toolName: 'delegate_to_agent', agentName: 'b' }] },
    ];
    const persisted = collectMemberDispatches({ conversationId: 'c1', executions: [], messages });
    expect(persisted[0].status).toBe('interrupted');
    expect(persisted[0].lastActivityAt).toBeUndefined();
  });

  it('reads the hand-offs of a cloud run from its calls, whose saved steps read as completed', () => {
    const child = (id: string, index?: number) => ({ id, type: 'tool' as const, label: 'x', status: 'completed' as const, toolName: 'read_file',
      ...(index !== undefined && { batchTask: { index, label: 'l' } }) });
    const batch = { conversationId: 'c1', assistantMessageId: 'a1', batchToolCallId: 't-batch' };
    const messages: Message[] = [
      { id: 'a1', role: 'assistant', content: '', loopId: 'run-1', timestamp: 5, toolCalls: [
        { id: 't-one', name: 'delegate_to_agent', input: { agent_name: 'a', task: 'North' } },
        { id: 't-done', name: 'delegate_to_agent', input: { agent_name: 'a', task: 'East' }, result: 'ok', subagentStopReason: 'completed' },
        { id: 't-batch', name: 'run_agent_batch', input: { concurrency: 1, tasks: [
          { agent_name: 'a', task: 'One' }, { agent_name: 'b', task: 'Two' }, { agent_name: 'a', task: 'Three' },
        ] }, batchTerminalSummary: { version: 1, batch, taskCount: 3, tasks: [{ taskIndex: 0, status: 'succeeded', terminalReason: 'completed' }],
          counts: { succeeded: 1, failed: 0, stopped: 0, incomplete: 0 } } },
      ], executionSteps: [
        { id: 's1', toolCallId: 't-one', type: 'delegate', label: 'x', status: 'completed', toolName: 'delegate_to_agent', agentName: 'a', childSteps: [child('c1'), child('c2')] },
        { id: 's2', toolCallId: 't-batch', type: 'delegate', label: 'x', status: 'completed', toolName: 'run_agent_batch', childSteps: [child('c3', 1)] },
      ] },
    ];
    const read = (active: boolean) => collectMemberDispatches({ conversationId: 'c1', executions: [], messages, cloudTurnActive: (loopId) => active && loopId === 'run-1' });

    const working = read(true).map((d) => [d.key, d.agent, d.status, d.stepCount, stopTargetOf(d)]);
    expect(working).toEqual(expect.arrayContaining([
      ['t-one:0', 'a', 'running', 2, { runId: 'run-1', expert: 't-one' }],
      ['t-done:0', 'a', 'completed', 0, undefined],
      ['t-batch:0', 'a', 'completed', 0, undefined],
      ['t-batch:1', 'b', 'running', 1, { runId: 'run-1', expert: 't-batch:1' }],
      ['t-batch:2', 'a', 'running', 0, { runId: 'run-1', expert: 't-batch:2' }],
    ]));
    expect(working).toHaveLength(5);
    // Once the run has ended nothing of it can be stopped.
    expect(read(false).map(stopTargetOf).filter(Boolean)).toEqual([]);
  });

  it('summarizes per roster member with running > latest > idle', () => {
    const dispatches = collectMemberDispatches({ conversationId: 'c1', executions: [], messages: [{
      id: 'a1', role: 'assistant', content: '', timestamp: 5,
      executionSteps: [
        { id: 'd1', toolCallId: 't1', type: 'delegate', label: 'x', status: 'error', toolName: 'delegate_to_agent', agentName: 'a' },
        { id: 'd2', toolCallId: 't2', type: 'delegate', label: 'y', status: 'completed', toolName: 'delegate_to_agent', agentName: 'a' },
      ],
    }] });
    const summary = summarizeByMember(['a', 'b'], dispatches);
    expect(summary.map((m) => [m.agent, m.status, m.dispatches.length])).toEqual([['a', 'completed', 2], ['b', 'idle', 0]]);
  });
});

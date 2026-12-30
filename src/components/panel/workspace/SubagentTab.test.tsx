// @vitest-environment happy-dom
/// <reference types="@testing-library/jest-dom" />
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initLanguage } from '@/i18n';
import { requestDispatchCancel } from '@/core/agent/dispatchCancel';
import {
  BATCH_PROGRESS_GLOBAL_RICH_CONTENT_BYTES,
  BATCH_PROGRESS_MAX_RICH_CONTENT_BYTES,
  useBatchProgressStore,
} from '@/stores/batchProgressStore';
import { showCloudRun } from '@/test/cloudRun';
import { useChatStore } from '@/stores/chatStore';
import { useTaskExecutionStore } from '@/stores/taskExecutionStore';
import { makeBatchKey, type BatchIdentity } from '@/types';
import { collectMemberDispatches } from '@/components/team/teamDispatches';
import SubagentTab from './SubagentTab';

vi.mock('@/core/agent/dispatchCancel', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/core/agent/dispatchCancel')>()),
  requestDispatchCancel: vi.fn(),
}));

const identity: BatchIdentity = { conversationId: 'conv-subagent-tab', batchToolCallId: 'batch-1' };

/** The header card of the tab: title, status and counters. */
function headerOf(container: HTMLElement): HTMLElement {
  const header = container.querySelector('header');
  if (!header) throw new Error('The tab has no header card');
  return header;
}

function resetBatchStore() {
  useBatchProgressStore.setState({
    batches: {},
    activeVisibleBatchKey: undefined,
    richAccessClock: 0,
    richContentDiagnostics: {
      totalRetainedRichBytes: 0,
      retainedRichBytesCap: BATCH_PROGRESS_GLOBAL_RICH_CONTENT_BYTES,
      overageBytes: 0,
      evictionCount: 0,
      releasedBatchCount: 0,
      lastEvictedKey: undefined,
    },
  });
}

function seedRichStep() {
  const store = useBatchProgressStore.getState();
  store.initBatch(identity, ['Worker']);
  store.setTaskRunning(identity, 0);
  store.startTaskStep(identity, 0, {
    id: 'screenshot-step',
    toolName: 'abu-browser__screenshot',
    toolInput: { fullPage: true },
  });
  store.finishTaskStep(identity, 0, {
    id: 'screenshot-step',
    toolName: 'abu-browser__screenshot',
    result: 'Screenshot captured',
    resultContent: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aW1hZ2U=' } }],
    error: false,
  });
  store.setTaskTokenUsage(identity, 0, { inputTokens: 10, outputTokens: 5 });
}

describe('SubagentTab', () => {
  beforeEach(() => {
    initLanguage('en-US');
    resetBatchStore();
    vi.useFakeTimers();
    vi.setSystemTime(1_700_000_000_000);
    vi.mocked(requestDispatchCancel).mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
    // Conversations and live executions seeded by a test must not leak into
    // the next one — a failed assertion would otherwise skip the cleanup.
    useTaskExecutionStore.getState().clearAll();
    useChatStore.setState((state) => {
      state.conversations = {};
    });
  });

  it('renders live status, tool detail, token usage, and retained screenshot rich content', () => {
    seedRichStep();

    render(<SubagentTab identity={identity} taskIndex={0} title="Worker A" />);

    expect(screen.getByText('Worker A')).toBeInTheDocument();
    expect(screen.getByText('Running')).toBeInTheDocument();
    expect(screen.getByText('1 tool calls')).toBeInTheDocument();
    expect(screen.getByText('15 tokens')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Running · 1 tool calls · 15 tokens');
    expect(screen.getByRole('status')).toHaveClass('sr-only');
    expect(screen.getByRole('img', { name: /Screenshot captured/ })).toHaveAttribute(
      'src',
      'data:image/png;base64,aW1hZ2U=',
    );
  });

  describe('an expert of a cloud run', () => {
    const calls = [
      { id: 'batch', name: 'run_agent_batch', input: { concurrency: 1, tasks: [{ task: 'North' }, { task: 'South' }] } },
      { id: 'single', name: 'delegate_to_agent', input: { agent_name: 'writer', task: 'Draft' } },
    ];
    let cloud: ReturnType<typeof showCloudRun>;
    const showTask = (batchToolCallId: string, taskIndex: number, title: string) =>
      render(<SubagentTab identity={{ conversationId: 'cloud-batch', assistantMessageId: 'a', batchToolCallId }} taskIndex={taskIndex} title={title} />);
    beforeEach(() => {
      cloud = showCloudRun('cloud-batch', [{ id: 'a', role: 'assistant', content: '', loopId: 'run-1', timestamp: 1, toolCalls: calls }]);
    });
    afterEach(() => cloud.close());

    it('shows whether it works or waits, and stops alone', async () => {
      cloud.call.mockResolvedValue({ ok: true, stopped: true });
      const working = showTask('batch', 0, 'North');
      expect(headerOf(working.container)).toHaveTextContent('Running');
      const stop = within(headerOf(working.container)).getByRole('button', { name: 'Stop this hand-off to North' });
      await act(async () => { fireEvent.click(stop); });
      expect(cloud.call).toHaveBeenCalledExactlyOnceWith('tasks.stopExpert',
        { conversationId: 'cloud-batch', runId: 'run-1', expert: 'batch:0', clientRequestId: expect.any(String) });
      expect(requestDispatchCancel).not.toHaveBeenCalled();
      // It takes no second press while the server ends the expert.
      expect(stop).toHaveAttribute('aria-disabled', 'true');
      fireEvent.click(stop);
      expect(cloud.call).toHaveBeenCalledOnce();
      working.unmount();

      const waiting = showTask('batch', 1, 'South');
      expect(headerOf(waiting.container)).toHaveTextContent('Queued');
      expect(within(headerOf(waiting.container)).queryByRole('button')).toBeNull();
    });

    it('names an expert that works by itself by its call, before its first step is saved', async () => {
      cloud.call.mockResolvedValue({ ok: true, stopped: true });
      const view = showTask('single', 0, 'writer');
      expect(headerOf(view.container)).toHaveTextContent('Running');
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Stop this hand-off to writer' })); });
      expect(cloud.call.mock.lastCall![1]).toMatchObject({ expert: 'single' });
    });

    it('offers no stop once the run has ended', () => {
      cloud.finish();
      showTask('batch', 0, 'North');
      expect(screen.queryByRole('button', { name: /Stop this hand-off/ })).toBeNull();
    });
  });

  it('replays a member process from the message snapshot when the live batch is gone', () => {
    const convId = useChatStore.getState().createConversation(null, { skipActivate: true });
    useChatStore.getState().addMessage(convId, {
      id: 'assistant-1',
      role: 'assistant',
      content: 'done',
      timestamp: 1,
      executionSteps: [{
        id: 'batch-step', toolCallId: 'batch-persisted', type: 'delegate', label: 'batch', status: 'completed', toolName: 'run_agent_batch',
        childSteps: [
          { id: 'c0', toolCallId: 's0', type: 'tool', label: 'Read a.md', status: 'completed', toolName: 'read_file', batchTask: { index: 0, label: 'analyst' } },
          { id: 'c1', toolCallId: 's1', type: 'tool', label: 'Write report.md', status: 'completed', toolName: 'write_file', batchTask: { index: 1, label: 'writer' } },
        ],
      }],
    } as never);
    const persistedIdentity: BatchIdentity = { conversationId: convId, assistantMessageId: 'assistant-1', batchToolCallId: 'batch-persisted' };

    render(<SubagentTab identity={persistedIdentity} taskIndex={1} title="writer" />);

    expect(screen.getByText('writer')).toBeInTheDocument();
    expect(screen.getByText('Finished · recorded process')).toBeInTheDocument();
    const steps = screen.getByTestId('subagent-persisted-steps');
    // The stored label survives replay (toolInput is stripped from snapshots, so recomputing would degrade it).
    expect(steps).toHaveTextContent('Write report.md');
    expect(steps).not.toHaveTextContent('Read file');
    expect(screen.queryByText('The full subagent trace is only retained during this app run.')).toBeNull();
  });

  // Real message shape (2026-09-16): the batch tool call lives on the loop's
  // dispatching assistant message (identity.assistantMessageId), while
  // persistExecutionSnapshot writes the steps onto the loop's LAST assistant
  // message. An earlier loop reusing the same provider tool-call id must not
  // be picked up.
  it('replays a member process when the steps snapshot and the batch tool call sit on different messages of the loop', () => {
    const convId = useChatStore.getState().createConversation(null, { skipActivate: true });
    const batchStep = (label: string) => ({
      id: `batch-step-${label}`, toolCallId: 'call_batch', type: 'delegate', label: 'batch', status: 'completed', toolName: 'run_agent_batch',
      childSteps: [
        { id: `c-${label}`, toolCallId: `s-${label}`, type: 'tool', label, status: 'completed', toolName: 'write_file', batchTask: { index: 0, label: 'writer' } },
      ],
    });
    const add = (message: object) => useChatStore.getState().addMessage(convId, message as never);
    add({ id: 'old-final', role: 'assistant', content: 'earlier', timestamp: 1, loopId: 'loop-old', executionSteps: [batchStep('Write stale.md')] });
    add({
      id: 'dispatch-msg', role: 'assistant', content: '', timestamp: 2, loopId: 'loop-new',
      toolCalls: [{
        id: 'call_batch', name: 'run_agent_batch', input: { tasks: [{ agent_name: 'writer', task: 'x' }] }, result: 'ok',
        batchTerminalSummary: {
          version: 1,
          batch: { conversationId: convId, assistantMessageId: 'dispatch-msg', batchToolCallId: 'call_batch' },
          taskCount: 1,
          counts: { succeeded: 1, failed: 0, stopped: 0, incomplete: 0 },
          tasks: [{ taskIndex: 0, status: 'succeeded', terminalReason: 'completed' }],
        },
      }],
    });
    add({ id: 'final-msg', role: 'assistant', content: 'done', timestamp: 3, loopId: 'loop-new', executionSteps: [batchStep('Write fresh.md')] });

    render(<SubagentTab identity={{ conversationId: convId, assistantMessageId: 'dispatch-msg', batchToolCallId: 'call_batch' }} taskIndex={0} title="writer" />);

    const steps = screen.getByTestId('subagent-persisted-steps');
    expect(steps).toHaveTextContent('Write fresh.md');
    expect(steps).not.toHaveTextContent('Write stale.md');
    expect(screen.getByText('Succeeded')).toBeInTheDocument();
  });

  it('keeps the child steps already shown when the next live update has zero steps', () => {
    const convId = useChatStore.getState().createConversation(null, { skipActivate: true });
    useChatStore.getState().addMessage(convId, {
      id: 'assistant-live-race',
      role: 'assistant',
      content: 'done',
      timestamp: 1,
      executionSteps: [{
        id: 'delegate-persisted', toolCallId: 'delegate-live-race', type: 'delegate', label: 'delegate', status: 'completed',
        toolName: 'delegate_to_agent', agentName: 'writer', childSteps: [{
          id: 'child-persisted', toolCallId: 'child-call', type: 'tool', label: 'Write report.md', status: 'completed', toolName: 'write_file',
          detailBlocks: [], source: 'agent', executionId: 'delegate-persisted', toolInput: {},
        }],
        detailBlocks: [], source: 'agent', executionId: 'exec-live-race', toolInput: {},
      }],
    } as never);
    const exec = useTaskExecutionStore.getState().createExecutionWithId(convId, 'loop-live-race', 'exec-live-race');
    // First update: the live dispatch still carries the member's child step.
    useTaskExecutionStore.getState().addStep(exec.id, {
      id: 'delegate-live', executionId: exec.id, toolCallId: 'delegate-live-race', type: 'delegate', label: 'delegate', status: 'completed',
      toolName: 'delegate_to_agent', agentName: 'writer', childSteps: [{
        id: 'child-live', toolCallId: 'child-call', type: 'tool', label: 'Write report.md', status: 'completed', toolName: 'write_file',
        detailBlocks: [], source: 'agent', executionId: exec.id, toolInput: {},
      }], detailBlocks: [], source: 'agent', toolInput: {},
    });

    render(<SubagentTab identity={{ conversationId: convId, assistantMessageId: 'assistant-live-race', batchToolCallId: 'delegate-live-race' }} taskIndex={0} title="writer" />);

    expect(screen.getByText('1 tool calls')).toBeInTheDocument();
    expect(screen.getByTestId('subagent-persisted-steps')).toHaveTextContent('Write report.md');

    // Second update: the completed execution is re-published with its child
    // steps already dropped, while the assistant message still holds them.
    act(() => {
      useTaskExecutionStore.setState((state) => {
        const liveStep = state.executions[exec.id]?.steps.find((step) => step.id === 'delegate-live');
        if (liveStep) liveStep.childSteps = [];
      });
    });

    expect(screen.getByText('1 tool calls')).toBeInTheDocument();
    expect(screen.getByTestId('subagent-persisted-steps')).toHaveTextContent('Write report.md');
  });

  it('renders queued status with a static icon instead of a spinner', () => {
    useBatchProgressStore.getState().initBatch(identity, ['Worker']);

    const view = render(<SubagentTab identity={identity} taskIndex={0} title="Worker A" />);

    expect(screen.getByText('Queued')).toBeInTheDocument();
    expect(view.container.querySelector('.animate-spin')).toBeNull();
    expect(screen.getByText('Queued')).toHaveClass('bg-fill');
    expect(screen.getByText('Queued').querySelector('svg.lucide-clock')).not.toBeNull();
  });

  it('shows one spinner in the header while the expert runs and a status tag once it finishes', () => {
    seedRichStep();

    const view = render(<SubagentTab identity={identity} taskIndex={0} title="Worker A" />);
    const header = headerOf(view.container);

    expect(header.querySelectorAll('[data-ds-spinner]')).toHaveLength(1);
    expect(view.container.querySelectorAll('[data-ds-spinner]')).toHaveLength(1);
    expect(within(header).getByText('Running')).not.toHaveClass('sr-only');
    // The spinner is inset so its word starts in the column of the tag that replaces it.
    expect(header.querySelector('[data-ds-spinner]')?.closest('[role="status"]')?.parentElement).toHaveClass('pl-1');

    act(() => {
      useBatchProgressStore.getState().setTaskTerminal(identity, 0, { status: 'succeeded', reason: 'completed' });
    });

    expect(headerOf(view.container).querySelector('[data-ds-spinner]')).toBeNull();
    const tag = within(headerOf(view.container)).getByText('Succeeded');
    expect(tag).toHaveClass('bg-success-soft');
    expect(tag).toHaveClass('text-success');
    expect(tag.querySelector('svg.text-success')).not.toBeNull();
  });

  it('exposes exactly one status region in the live header: the hidden announcement', () => {
    seedRichStep();

    const view = render(<SubagentTab identity={identity} taskIndex={0} title="Worker A" />);
    const header = headerOf(view.container);

    const regions = within(header).getAllByRole('status');
    expect(regions).toHaveLength(1);
    expect(regions[0]).toHaveAttribute('aria-live', 'polite');
    expect(regions[0]).toHaveTextContent('Running · 1 tool calls · 15 tokens');
    // The spinner's word stays in view; assistive technology hears it from the announcement.
    const word = within(header).getByText('Running');
    expect(word).toBeVisible();
    expect(word.closest('[aria-hidden="true"]')).toContainElement(header.querySelector<HTMLElement>('[data-ds-spinner]'));
  });

  it.each([
    { status: 'failed', reason: 'error', label: 'Failed', soft: 'bg-danger-soft', mark: 'svg.text-danger' },
    { status: 'incomplete', reason: 'max_turns', label: 'Incomplete', soft: 'bg-warning-soft', mark: 'svg.text-warning' },
    { status: 'stopped', reason: 'aborted', label: 'Stopped', soft: 'bg-fill', mark: 'svg.lucide-circle-stop' },
  ] as const)('marks a $status expert with a still tag whose colour comes with a shape', ({ status, reason, label, soft, mark }) => {
    const store = useBatchProgressStore.getState();
    store.initBatch(identity, ['Worker']);
    store.setTaskRunning(identity, 0);
    store.setTaskTerminal(identity, 0, { status, reason });

    const view = render(<SubagentTab identity={identity} taskIndex={0} title="Worker A" />);
    const header = headerOf(view.container);

    const tag = within(header).getByText(label);
    expect(tag).toHaveClass(soft);
    expect(tag.querySelector(mark)).not.toBeNull();
    expect(header.querySelector('[data-ds-spinner]')).toBeNull();
  });

  describe('a member of a batch that is still running', () => {
    const TASKS = [{ agent_name: 'analyst', task: 'Read the data' }, { agent_name: 'writer', task: 'Write the report' }];

    /** A leader loop whose run_agent_batch step is still running, with the call on its assistant message. */
    function seedRunningBatch(): { convId: string; stored: BatchIdentity } {
      const convId = useChatStore.getState().createConversation(null, { skipActivate: true });
      useChatStore.getState().addMessage(convId, {
        id: 'dispatch-msg', role: 'assistant', content: '', timestamp: 1, loopId: 'loop-batch',
        toolCalls: [{ id: 'call_batch', name: 'run_agent_batch', input: { tasks: TASKS }, isExecuting: true }],
      } as never);
      const exec = useTaskExecutionStore.getState().createExecutionWithId(convId, 'loop-batch', 'exec-batch');
      useTaskExecutionStore.getState().addStep(exec.id, {
        id: 'batch-running', executionId: exec.id, toolCallId: 'call_batch', type: 'delegate', label: 'batch', status: 'running',
        toolName: 'run_agent_batch', childSteps: [], detailBlocks: [], source: 'agent', toolInput: { tasks: TASKS },
      });
      return { convId, stored: { conversationId: convId, assistantMessageId: 'dispatch-msg', batchToolCallId: 'call_batch' } };
    }

    it('shows a stopped member as stopped, without a Stop button, when opened from the team tab', () => {
      const { convId, stored } = seedRunningBatch();
      const store = useBatchProgressStore.getState();
      store.initBatch(stored, ['Read the data', 'Write the report']);
      store.setTaskRunning(stored, 0);
      store.setTaskRunning(stored, 1);
      store.setTaskTerminal(stored, 0, { status: 'stopped', reason: 'aborted' });
      // The identities the team tab and the member bar hand to the tab.
      const [analyst, writer] = collectMemberDispatches({
        conversationId: convId,
        executions: Object.values(useTaskExecutionStore.getState().executions),
        messages: useChatStore.getState().conversations[convId].messages,
        batches: Object.values(useBatchProgressStore.getState().batches),
      });

      const stopped = render(<SubagentTab identity={analyst.identity} taskIndex={analyst.taskIndex} title="analyst" />);
      const stoppedHeader = headerOf(stopped.container);
      expect(within(stoppedHeader).getByText('Stopped')).toBeInTheDocument();
      expect(stoppedHeader.querySelector('[data-ds-spinner]')).toBeNull();
      expect(within(stoppedHeader).queryByRole('button')).toBeNull();
      stopped.unmount();

      const running = render(<SubagentTab identity={writer.identity} taskIndex={writer.taskIndex} title="writer" />);
      const runningHeader = headerOf(running.container);
      expect(within(runningHeader).getByText('Running')).toBeInTheDocument();
      fireEvent.click(within(runningHeader).getByRole('button', { name: 'Stop this hand-off to writer' }));
      expect(requestDispatchCancel).toHaveBeenCalledWith('call_batch:1');

      act(() => {
        useBatchProgressStore.getState().setTaskTerminal(stored, 1, { status: 'succeeded', reason: 'completed' });
      });
      expect(within(headerOf(running.container)).getByText('Succeeded')).toBeInTheDocument();
      expect(within(headerOf(running.container)).queryByRole('button')).toBeNull();
    });

    it('reads the member\'s own terminal record from the batch call once the live progress entry is gone', () => {
      const { convId, stored } = seedRunningBatch();
      useChatStore.setState((state) => {
        state.conversations[convId].messages[0].toolCalls![0].batchTerminalSummary = {
          version: 1,
          batch: stored,
          taskCount: 2,
          counts: { succeeded: 0, failed: 0, stopped: 1, incomplete: 0 },
          tasks: [{ taskIndex: 0, status: 'stopped', terminalReason: 'aborted' }],
        };
      });

      const stopped = render(<SubagentTab identity={stored} taskIndex={0} title="analyst" />);
      const stoppedHeader = headerOf(stopped.container);
      expect(within(stoppedHeader).getByText('Stopped')).toBeInTheDocument();
      expect(stoppedHeader.querySelector('[data-ds-spinner]')).toBeNull();
      expect(within(stoppedHeader).queryByText('In progress')).toBeNull();
      expect(within(stoppedHeader).queryByRole('button')).toBeNull();
      stopped.unmount();

      const running = render(<SubagentTab identity={stored} taskIndex={1} title="writer" />);
      const runningHeader = headerOf(running.container);
      expect(within(runningHeader).getByText('Running')).toBeInTheDocument();
      fireEvent.click(within(runningHeader).getByRole('button', { name: 'Stop this hand-off to writer' }));
      expect(requestDispatchCancel).toHaveBeenCalledWith('call_batch:1');
    });
  });

  it('stops a hand-off that is still being recorded from the tab, with one spinner in the header', () => {
    const convId = useChatStore.getState().createConversation(null, { skipActivate: true });
    const exec = useTaskExecutionStore.getState().createExecutionWithId(convId, 'loop-stop', 'exec-stop');
    useTaskExecutionStore.getState().addStep(exec.id, {
      id: 'delegate-running', executionId: exec.id, toolCallId: 'delegate-stop', type: 'delegate', label: 'delegate', status: 'running',
      toolName: 'delegate_to_agent', agentName: 'writer', childSteps: [], detailBlocks: [], source: 'agent', toolInput: {},
    });

    const view = render(<SubagentTab identity={{ conversationId: convId, batchToolCallId: 'delegate-stop' }} taskIndex={0} title="writer" />);
    const header = headerOf(view.container);

    expect(header.querySelectorAll('[data-ds-spinner]')).toHaveLength(1);
    expect(within(header).getByText('Running')).not.toHaveClass('sr-only');
    expect(within(header).getByText('In progress')).toBeInTheDocument();
    // The recorded view has no hidden announcement, so the spinner is its one status.
    expect(within(header).getByRole('status')).toHaveTextContent('Running');

    const stop = within(header).getByRole('button', { name: 'Stop this hand-off to writer' });
    expect(stop).toHaveTextContent('Stop');
    expect(stop.querySelector('[data-ds-spinner]')).toBeNull();
    expect(requestDispatchCancel).not.toHaveBeenCalled();
    fireEvent.click(stop);
    expect(requestDispatchCancel).toHaveBeenCalledTimes(1);
    expect(requestDispatchCancel).toHaveBeenCalledWith('delegate-stop:0');
  });

  it('shows live activity and an explicit empty state before the first tool call', () => {
    const store = useBatchProgressStore.getState();
    store.initBatch(identity, ['Worker']);
    store.setTaskRunning(identity, 0);
    store.setTaskActivity(identity, 0, 'Planning the task', 1);

    render(<SubagentTab identity={identity} taskIndex={0} title="Worker A" />);

    expect(screen.getByRole('status')).toHaveTextContent('Planning the task');
    expect(screen.getByText('Planning the task', { selector: 'span' })).toBeInTheDocument();
    expect(screen.getByText('No tool calls have been retained yet.')).toBeInTheDocument();
  });

  it('shows a localized released-rich fallback while preserving the step shell', () => {
    seedRichStep();
    useBatchProgressStore.getState().setTaskTerminal(identity, 0, { status: 'succeeded', reason: 'completed' });
    useBatchProgressStore.getState().releaseBatchRichContent(identity);

    render(<SubagentTab identity={identity} taskIndex={0} title="Worker A" />);

    expect(screen.getByText('Succeeded')).toBeInTheDocument();
    expect(screen.getByText('Use the browser')).toBeInTheDocument();
    expect(useBatchProgressStore.getState().batches[makeBatchKey(identity)].tasks[0].steps[0].result)
      .toBe('Screenshot captured');
    expect(screen.getByText('Rich content for this step was released to keep memory bounded.')).toBeInTheDocument();
    expect(screen.queryByRole('img')).not.toBeInTheDocument();
  });

  it('shows an omitted-rich fallback for admission-capped partial retention', () => {
    const store = useBatchProgressStore.getState();
    store.initBatch(identity, ['Worker']);
    store.finishTaskStep(identity, 0, {
      id: 'first',
      toolName: 'abu-browser__screenshot',
      result: 'first',
      resultContent: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'a'.repeat(BATCH_PROGRESS_MAX_RICH_CONTENT_BYTES) } }],
      error: false,
    });
    store.finishTaskStep(identity, 0, {
      id: 'second',
      toolName: 'abu-browser__screenshot',
      result: 'second',
      resultContent: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'YmJi' } }],
      error: false,
    });

    render(<SubagentTab identity={identity} taskIndex={0} title="Worker A" />);

    expect(screen.getByText('Some rich content for this step was omitted to keep memory bounded.')).toBeInTheDocument();
  });

  it('says stopped on the running steps of a stopped run', () => {
    const store = useBatchProgressStore.getState();
    store.initBatch(identity, ['Worker']);
    store.startTaskStep(identity, 0, {
      id: 'cancelled-step',
      toolName: 'read_file',
      toolInput: { path: '/tmp/a.md' },
    });
    store.setTaskTerminal(identity, 0, { status: 'stopped', reason: 'aborted' });

    render(<SubagentTab identity={identity} taskIndex={0} title="Worker A" />);

    expect(screen.getAllByText('Stopped')).toHaveLength(2);
    expect(screen.getByRole('status', { name: 'Stopped' })).toHaveTextContent('Stopped');
    expect(screen.queryByText('[Cancelled]')).toBeNull();
  });

  it('shows the restart/unavailable fallback when the live batch entry is gone', () => {
    render(<SubagentTab identity={identity} taskIndex={0} title="Worker A" />);

    expect(screen.getByText('Worker A')).toBeInTheDocument();
    expect(screen.getByText('The full subagent trace is only retained during this app run.')).toBeInTheDocument();
  });
});

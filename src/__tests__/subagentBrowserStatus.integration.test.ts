// @vitest-environment happy-dom
/// <reference types="@testing-library/jest-dom" />
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useChatStore } from '../stores/chatStore';
import { useSettingsStore } from '../stores/settingsStore';
import { useTaskExecutionStore } from '../stores/taskExecutionStore';
import { registerBuiltinTools } from '../core/tools/builtins';
import { runAgentLoop } from '../core/agent/agentLoop';
import { mcpManager } from '../core/mcp/client';
import { publishPluginActivation } from '../core/plugin/activationPolicy';
import { createBrowserPermissionConfig } from '../core/permissions/browserPermissionConfig';
import { normalizeMessages } from '../core/llm/messageNormalizer';
import { snapshotToExecutionSteps } from '../core/agent/executionSnapshot';
import { setMigratedBrowserSettings } from '../test/migratedBrowserSettings';
import TaskBlock from '../components/chat/TaskBlock';
import type { Message, ToolDefinition } from '../types';

// A subagent's browser calls on the desktop: the real parent loop and delegate_to_agent tool, the real
// sidecar host running the child loop, the reverse tool.invoke and the progress notifications crossing
// a JSON boundary, the real registry and MCP client manager, and the browser server's MCP answers.

const state = vi.hoisted(() => ({
  calls: [] as unknown[][],
  requests: new Map<string, (params: unknown) => unknown>(),
  notifications: new Map<string, (params: unknown) => void>(),
}));

vi.mock('../core/llm/contextWindowProbe', () => ({ probeContextWindow: vi.fn(async () => undefined) }));

type ModelEvent = { type: string; text?: string; stopReason?: string; id?: string; name?: string; input?: Record<string, unknown> };
vi.mock('../core/llm/selectChatAdapter', () => ({
  selectChatAdapter: () => ({
    chat: async (messages: unknown[], _options: unknown, onEvent: (event: ModelEvent) => void) => {
      state.calls.push(messages);
      const index = state.calls.length - 1;
      if (index === 0) {
        onEvent({ type: 'tool_use', id: 'delegate-1', name: 'delegate_to_agent', input: { type: 'executor', task: 'Read the two report pages.' } });
        onEvent({ type: 'done', stopReason: 'tool_use' });
      } else if (index === 1) {
        onEvent({ type: 'tool_use', id: 'read-form', name: 'abu-browser__extract_text', input: { tabId: 1 } });
        onEvent({ type: 'tool_use', id: 'read-gone', name: 'abu-browser__extract_text', input: { tabId: 2 } });
        onEvent({ type: 'done', stopReason: 'tool_use' });
      } else {
        onEvent({ type: 'text', text: index === 2 ? 'One page reads Error: invalid field; the other could not be read.' : 'Done.' });
        onEvent({ type: 'done', stopReason: 'end_turn' });
      }
    },
  }),
}));

// The transport to the sidecar process: each request and notification crosses a JSON boundary and reaches
// the handler the other side registered.
const wire = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
vi.mock('../core/sidecar/sidecarManager', () => ({
  getSidecarStatus: () => 'running',
  request: async (method: string, params: unknown) => {
    if (method !== 'subagent.run') throw new Error(`unexpected sidecar request: ${method}`);
    const { handleSubagentRun } = await import('../../sidecar/src/subagentHost');
    return wire(await handleSubagentRun(wire(params)));
  },
  notifySidecar: vi.fn(),
  onSidecarRequest: (method: string, handler: (params: unknown) => unknown) => { state.requests.set(method, handler); },
  onSidecarNotification: (method: string, handler: (params: unknown) => void) => { state.notifications.set(method, handler); },
  SidecarRequestError: class SidecarRequestError extends Error {
    constructor(readonly code: number, message: string) { super(message); }
  },
}));
vi.mock('../core/sidecar/sidecarReadiness', () => ({
  isInProcessAgentEnvironment: () => false,
  waitForSidecarVenue: vi.fn().mockResolvedValue(undefined),
  SidecarUnavailableError: class SidecarUnavailableError extends Error {},
}));
vi.mock('../../sidecar/src/rpcClient', () => ({
  sendRequest: async (method: string, params: unknown) => {
    const handler = state.requests.get(method);
    if (!handler) throw new Error(`no shell handler for ${method}`);
    return wire(await handler(wire(params)));
  },
  sendNotification: (method: string, params: unknown) => { state.notifications.get(method)?.(wire(params)); },
}));
vi.mock('../../sidecar/src/agentLoopHost', () => ({ findActiveRunDeltaForConversation: vi.fn() }));

/** The browser server: its MCP answers, with `isError` where it failed. */
const browserServer = vi.fn(async (request: { name: string; arguments: Record<string, unknown> }) => {
  if (request.name === 'get_tabs') {
    return { content: [{ type: 'text', text: JSON.stringify({ windows: [{ tabs: [
      { tabId: 1, url: 'https://reports.example.com/form' }, { tabId: 2, url: 'https://reports.example.com/gone' }] }] }) }] };
  }
  // The first page shows a form error as its text; the second could not be read.
  return request.arguments.tabId === 1
    ? { content: [{ type: 'text', text: 'Error: invalid field' }] }
    : { content: [{ type: 'text', text: 'Error: The page could not be read.' }], isError: true };
});

function browserTool(name: string): ToolDefinition {
  return { name: `abu-browser__${name}`, description: name, inputSchema: { type: 'object', properties: { tabId: { type: 'number' } } },
    execute: async () => { throw new Error('MCP tools run through the registry'); } };
}

describe('browser calls of a subagent run in the sidecar', () => {
  beforeEach(() => {
    state.calls.length = 0;
    publishPluginActivation({}, [], true);
    registerBuiltinTools();
    (mcpManager as unknown as { servers: Map<string, unknown> }).servers.set('abu-browser', {
      config: { name: 'abu-browser' }, client: { callTool: browserServer }, transport: {}, appTools: new Map(),
      tools: new Map([['abu-browser__extract_text', browserTool('extract_text')], ['abu-browser__get_tabs', browserTool('get_tabs')]]),
    });
    setMigratedBrowserSettings({ permissionMode: 'standard', browserPermissionConfigV2: createBrowserPermissionConfig() });
    useSettingsStore.setState({
      activeModel: { providerId: 'ollama', modelId: 'llama3.2' },
      providers: useSettingsStore.getState().providers.map((p) => p.id === 'ollama'
        ? { ...p, enabled: true, models: p.models.some((m) => m.id === 'llama3.2') ? p.models : [...p.models, { id: 'llama3.2', label: 'llama3.2' }] }
        : p),
    } as never);
  });
  afterEach(() => {
    cleanup();
    (mcpManager as unknown as { servers: Map<string, unknown> }).servers.delete('abu-browser');
    useTaskExecutionStore.setState({ executions: {}, loopIdIndex: {} });
  });

  it('carries the status the browser server stated to the child model, the delegate step and the task block', async () => {
    const conversationId = useChatStore.getState().createConversation();
    await runAgentLoop(conversationId, 'Read the two report pages.');

    expect(browserServer.mock.calls.filter(([request]) => request.name === 'extract_text')).toHaveLength(2);
    // The child model reads each call with the status its server stated, whatever the text begins with.
    const childTurns = normalizeMessages(state.calls[2] as Message[]);
    const childCalls = childTurns.flatMap(turn => turn.kind === 'assistant' ? turn.toolCalls : []);
    expect(childCalls.map(call => [call.name, call.result, call.isError])).toEqual([
      ['abu-browser__extract_text', 'Error: invalid field', false],
      ['abu-browser__extract_text', 'Error: The page could not be read.', true],
    ]);

    // The finished conversation shows its steps from the record the run kept on its reply, as the message group reads it:
    // the delegate step holds the two calls as they ended.
    const snapshot = useChatStore.getState().conversations[conversationId].messages
      .filter(message => message.role === 'assistant' && message.executionSteps?.length).at(-1)!.executionSteps!;
    const steps = snapshotToExecutionSteps(snapshot);
    const delegate = steps.find(step => step.toolName === 'delegate_to_agent')!;
    expect(delegate.childSteps?.map(child => [child.toolName, child.status])).toEqual([
      ['abu-browser__extract_text', 'completed'],
      ['abu-browser__extract_text', 'error'],
    ]);
    const { container } = render(createElement(TaskBlock, { executionSteps: steps, isActive: false }));
    fireEvent.click(screen.getAllByRole('button')[0]);
    // The rows of the delegate's calls, in order: the read that succeeded and the read that failed.
    const childRows = container.querySelector('.border-l-2')!;
    expect([...childRows.querySelectorAll('svg.lucide-circle-check, svg.lucide-circle-x')]
      .map(icon => icon.classList.contains('lucide-circle-check') ? 'succeeded' : 'failed')).toEqual(['succeeded', 'failed']);
  });
});

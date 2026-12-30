// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OUTPUT_MESSAGE_BYTES } from '@abu/protocol';
import { snapshotStreamingMessagesForExit, useChatStore } from '@/stores/chatStore';
import { useCloudTaskStore } from '@/stores/cloudTaskStore';
import { useTaskExecutionStore } from '@/stores/taskExecutionStore';
import { useSettingsStore } from '@/stores/settingsStore';
import { useToastStore } from '@/stores/toastStore';
import * as storage from '@/core/session/conversationStorage';
import { cloudConnection, type CloudSnapshot } from './connection';
import type { CloudEvent } from './client';
import { followLiveOutput, mergeCloudMessages } from './liveOutput';
import { fakeRequests } from '@/test/cloudRequests';

const server = { serverId: 's', deviceId: 'd', serverName: 'Office', serverEndpointId: 'endpoint' };
const snapshot: CloudSnapshot = { status: 'connected', server, revision: 1, dataEpoch: 'e' };
const message = { id: 'm', loopId: 'r', timestamp: 1, content: 'Hello', isStreaming: true };
const first = { conversationId: 'c', runId: 'r', attemptId: 'a', number: 0, frames: [] };
const part = { ...message, content: { at: 0, text: message.content } };
const frame = { p: 'chat', m: 'message', a: ['c', part] };
const event = { ...first, number: 1, frames: [frame] };
const chat = useChatStore.getState;
const calls = vi.fn();
let receive: (event: CloudEvent) => void;
let leave: () => void;
const emit = (payload: unknown, conversationId = 'c') => receive({ type: 'conversation.output', seq: 0, conversationId, payload });
const tick = () => vi.advanceTimersByTimeAsync(0);

describe('cloud display boundary', () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    useChatStore.setState({ activeConversationId: 'c', conversationIndex: {}, conversations: {
      c: { id: 'c', title: 'Test', createdAt: 1, updatedAt: 1, status: 'idle', readOnly: true, messages: [] },
      other: { id: 'other', title: 'Other', createdAt: 1, updatedAt: 1, status: 'idle', messages: [] },
    } });
    useCloudTaskStore.setState({ conversations: { c: { id: 'c', runId: 'r', serverId: 's', location: 'cloud', status: 'running', updatedAt: 1, title: 'Test' } } });
    vi.spyOn(cloudConnection, 'getSnapshot').mockReturnValue(snapshot);
    vi.spyOn(cloudConnection, 'connectionClock').mockReturnValue({ hello: { capabilities: ['liveOutput'], dataEpoch: 'e' } } as never);
    vi.spyOn(cloudConnection, 'onOutput').mockImplementation(listener => { receive = listener; return vi.fn(); });
    calls.mockReset().mockResolvedValue({ output: first });
    fakeRequests().call.mockImplementation(calls);
    leave = followLiveOutput('c', 'c', snapshot);
    await tick();
  });
  afterEach(() => {
    leave();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('projects only validated retry counters into the active cloud conversation', async () => {
    const info = { attempt: 2, maxAttempts: 3, delayMs: 5000 };
    emit({ ...event, frames: [{ p: 'chat', m: 'setRetryInfo', a: ['c', info] }] });
    await tick();
    expect(chat().agentStates.get('c')?.retryInfo).toEqual(info);
    emit({ ...event, number: event.number + 1, frames: [{ p: 'chat', m: 'setRetryInfo', a: ['c', { ...info, attempt: 4, tool: 'write_file' }] }] });
    await tick();
    expect(chat().agentStates.get('c')?.retryInfo).toBeUndefined();
    expect(calls).toHaveBeenCalledTimes(2);
  });

  it('applies every display operation without storage, local actions, settings, notices or other conversations', async () => {
    const writes = [vi.spyOn(Storage.prototype, 'setItem'), vi.spyOn(Storage.prototype, 'removeItem'),
      ...Object.keys(storage).map(key => vi.spyOn(storage, key as keyof typeof storage)),
      vi.spyOn(chat(), 'addMessage'), vi.spyOn(chat(), 'finishStreaming'), vi.spyOn(chat(), 'updateToolCall'),
      vi.spyOn(chat(), 'setMessageToolCalls'), vi.spyOn(chat(), 'setConversationModel')];
    const before = chat();
    const settings = useSettingsStore.getState();
    const notices = useToastStore.getState();
    emit({ ...event, frames: [frame, { p: 'chat', m: 'setAgentStatus', a: ['c', 'streaming'] },
      { p: 'exec', m: 'step', a: ['c', 'r', { id: 's', type: 'tool', toolName: 'read', label: 'Read', source: 'agent', status: 'running' }] },
      { p: 'chat', m: 'deferred', a: ['c'] }, { p: 'chat', m: 'deleteMessagesFrom', a: ['c', 'absent'] }] });
    await tick();
    expect(chat().conversations.c.messages[0]).toMatchObject(message);
    expect(chat().agentStates.get('c')?.status).toBe('streaming');
    expect(useTaskExecutionStore.getState().getExecutionByLoopId('r')?.steps[0].label).toBe('Read');
    expect(chat().conversationIndex).toBe(before.conversationIndex);
    expect(chat().conversations.other).toBe(before.conversations.other);
    expect(useSettingsStore.getState()).toBe(settings);
    expect(useToastStore.getState()).toBe(notices);
    for (const write of writes) expect(write).not.toHaveBeenCalled();
    expect(calls).toHaveBeenCalledTimes(1);
  });

  it('gives a running command step the input its title is built from', async () => {
    const step = { id: 's', type: 'command', toolName: 'run_command', label: 'Tidy the drafts', source: 'agent', status: 'running' };
    emit({ ...event, frames: [{ p: 'exec', m: 'step', a: ['c', 'r', { ...step, purpose: 'Tidy the drafts', background: true }] },
      { p: 'exec', m: 'step', a: ['c', 'r', { ...step, id: 'plain' }] }] });
    await tick();
    expect(useTaskExecutionStore.getState().getExecutionByLoopId('r')?.steps).toEqual([
      { ...step, executionId: 'r', detailBlocks: [], toolInput: { purpose: 'Tidy the drafts', background: true } },
      { ...step, id: 'plain', executionId: 'r', detailBlocks: [], toolInput: {} },
    ]);
  });

  it('excludes live cloud replies from the exit snapshot writer', async () => {
    const save = vi.spyOn(storage, 'snapshotMessageRevision').mockResolvedValue();
    emit(event);
    await snapshotStreamingMessagesForExit();
    expect(save).not.toHaveBeenCalled();
  });

  it('refuses a loop owned by another conversation', async () => {
    const store = useTaskExecutionStore.getState();
    const local = store.createExecutionWithId('other', 'occupied', 'local');
    try {
      useCloudTaskStore.setState(s => ({ conversations: { c: { ...s.conversations.c, runId: 'occupied' } } }));
      calls.mockResolvedValue({ output: { ...first, runId: 'occupied' } });
      emit({ ...event, number: 3 });
      await tick();
      expect(useTaskExecutionStore.getState().getExecutionByLoopId('occupied')).toBe(local);
      expect(chat().conversations.c.messages).toEqual([]);
    } finally {
      store.clearConversation('other');
    }
  });

  it.each(['setCurrentUsage', 'setConversationModel', 'deactivateSkills', 'removeActiveAgent', 'setPendingProposalSignal',
    'unknown', 'session', 'arguments', 'conversation', 'run', 'loop', 'envelope', 'attempt', 'number', 'extra', 'prototype'])(
    'rejects the whole event for %s and limits retries', async kind => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const invalid = { ...event, frames: [frame, { ...frame, m: kind, a: ['c', 'secret'] }] };
      if (kind === 'session') invalid.frames[1] = { p: 'session', m: 'replaceMessageById', a: ['c', message] };
      if (kind === 'arguments') invalid.frames[1] = { ...frame, a: ['c', 'secret'] };
      if (kind === 'conversation') invalid.frames[1] = { ...frame, a: ['other', part] };
      if (kind === 'loop') invalid.frames[1] = { ...frame, a: ['c', { ...part, loopId: 'other' }] };
      if (kind === 'prototype') invalid.frames[1] = { ...frame, a: ['c', { ...part, id: '__proto__' }] };
      if (kind === 'extra') invalid.frames[1] = { ...frame, a: ['c', Object.assign({}, part, { toolCalls: [] })] };
      if (['run', 'envelope', 'attempt', 'number'].includes(kind)) invalid.frames.pop();
      if (kind === 'run') invalid.runId = 'different';
      if (kind === 'attempt') invalid.attemptId = 'old';
      if (kind === 'number') invalid.number = 3;
      for (let i = 0; i < 6; i++) {
        emit(invalid, kind === 'envelope' ? 'other' : 'c');
        await tick();
      }
      expect(chat().conversations.c.messages).toEqual([]);
      expect(warn).toHaveBeenCalled();
      expect(JSON.stringify(warn.mock.calls)).not.toContain('secret');
      expect(calls.mock.calls.map(([method]) => method)).toEqual(['conversations.watch', 'conversations.watch', 'conversations.watch', 'conversations.unwatch']);
    });

  it.each(['writable', 'imported', 'deleted', 'moved', 'switched', 'server', 'paired', 'reconnected', 'offline'])(
    'ignores late frames after %s', kind => {
      if (kind === 'writable') useChatStore.setState(s => { s.conversations.c.readOnly = false; });
      if (kind === 'imported') useChatStore.setState(s => { Object.assign(s.conversations.c, { importedFrom: 'other' }); });
      if (kind === 'deleted') useCloudTaskStore.setState({ conversations: {} });
      if (kind === 'moved') useCloudTaskStore.setState({ conversations: { c: { ...useCloudTaskStore.getState().conversations.c, location: 'device' } } });
      if (kind === 'switched') useChatStore.setState({ activeConversationId: 'other' });
      if (kind === 'server') vi.mocked(cloudConnection.getSnapshot).mockReturnValue({ ...snapshot, server: { ...server, serverId: 'another' } });
      if (kind === 'paired') vi.mocked(cloudConnection.getSnapshot).mockReturnValue({ ...snapshot, server: { ...server, deviceId: 'another' } });
      if (kind === 'reconnected') vi.mocked(cloudConnection.getSnapshot).mockReturnValue({ ...snapshot, revision: 2 });
      if (kind === 'offline') vi.mocked(cloudConnection.getSnapshot).mockReturnValue({ ...snapshot, status: 'offline' });
      emit(event);
      expect(chat().conversations.c.messages).toEqual([]);
    });

  it('keeps newer text until the saved revision wins and ignores later partial output', () => {
    emit(event);
    const old = { ...message, role: 'assistant' as const, content: 'He', isStreaming: false };
    const partial = mergeCloudMessages(chat().conversations.c.messages, [old]);
    expect(partial.map(m => m.content)).toEqual(['Hello']);
    const saved = { ...old, content: 'Hello!', streamEnded: true as const };
    useChatStore.setState(s => { s.conversations.c.messages = mergeCloudMessages(partial, [saved]); });
    emit({ ...event, number: 2 });
    expect(chat().conversations.c.messages).toEqual([saved]);
  });

  it('resynchronizes a gap and follows the new attempt after reconnect', async () => {
    calls.mockResolvedValue({ output: { ...event, attemptId: 'b', number: 4 } });
    emit({ ...event, number: 3 });
    await tick();
    expect(chat().conversations.c.messages).toHaveLength(1);
    leave();
    const next = { ...snapshot, revision: 2 };
    vi.mocked(cloudConnection.getSnapshot).mockReturnValue(next);
    leave = followLiveOutput('c', 'c', next);
    await tick();
    emit({ ...event, attemptId: 'b', number: 5, frames: [{ ...frame, a: ['c', { ...part, content: { at: 5, text: ' again' } }] }] });
    expect(chat().conversations.c.messages.map(m => m.content)).toEqual(['Hello again']);
  });

  it('bounds repeated empty events when the worker has not started', async () => {
    calls.mockResolvedValue({ output: null });
    for (let i = 0; i < 6; i++) {
      emit({ ...first, number: 5 });
      await tick();
    }
    expect(calls.mock.calls.map(([method]) => method)).toEqual(['conversations.watch', 'conversations.watch', 'conversations.watch', 'conversations.unwatch']);
  });

  it('clears the live status and steps when a gap leads to an idle worker', async () => {
    emit({ ...event, frames: [frame, { p: 'chat', m: 'setAgentStatus', a: ['c', 'streaming'] },
      { p: 'exec', m: 'step', a: ['c', 'r', { id: 's', type: 'tool', toolName: 'read', label: 'Read', source: 'agent', status: 'running' }] }] });
    calls.mockResolvedValue({ output: null });
    emit({ ...event, number: 3 });
    await tick();
    expect(chat().conversations.c.status).toBe('idle');
    expect(chat().agentStates.has('c')).toBe(false);
    expect(useTaskExecutionStore.getState().getExecutionByLoopId('r')).toBeUndefined();
    expect(chat().conversations.c.messages[0].content).toBe(message.content);
  });

  it('rejects a message id belonging to the user before changing any step or message', async () => {
    useChatStore.setState(s => { s.conversations.c.messages = [{ ...message, role: 'user', content: 'Original' }]; });
    emit({ ...event, frames: [{ p: 'chat', m: 'setAgentStatus', a: ['c', 'streaming'] }, frame] });
    expect(chat().conversations.c.messages[0].content).toBe('Original');
    expect(chat().agentStates.get('c')?.status).not.toBe('streaming');
    expect(calls).toHaveBeenCalledTimes(2);
    await tick();
  });

  it('applies only the events after the snapshot while a read is pending', async () => {
    const waiting = Promise.withResolvers<unknown>();
    calls.mockReturnValueOnce(waiting.promise);
    emit({ ...event, number: 3 });
    emit({ ...event, number: 4 });
    emit({ ...event, number: 5, frames: [{ ...frame, a: ['c', { ...part, content: { at: 5, text: ' there' } }] }] });
    waiting.resolve({ output: { ...event, number: 4 } });
    await tick();
    expect(chat().conversations.c.messages.map(m => m.content)).toEqual(['Hello there']);
    expect(calls).toHaveBeenCalledTimes(2);
  });

  it('rejects an invalid snapshot without applying its valid prefix', async () => {
    calls.mockResolvedValue({ output: { ...event, frames: [frame, { p: 'session', m: 'write', a: [] }] } });
    emit({ ...event, number: 3 });
    await tick();
    expect(chat().conversations.c.messages).toEqual([]);
    expect(calls).toHaveBeenLastCalledWith('conversations.unwatch', {});
  });

  it.each(['content', 'thinking'])('rejects bad %s offsets and extra fields atomically', async field => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (const change of [{ at: 6 }, { at: -1 }, { at: 0.5 }, { at: 0, extra: true }]) {
      emit({ ...event, frames: [frame, { ...frame, a: ['c', { ...part, [field]: { ...change, text: 'private' } }] }] });
      await tick();
      expect(chat().conversations.c.messages).toEqual([]);
      leave();
      leave = followLiveOutput('c', 'c', snapshot);
      await tick();
    }
    expect(warn).toHaveBeenCalledTimes(4);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('private');
  });

  it('rejects combined text and thinking above the message limit before publishing', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    calls.mockResolvedValue({ output: { ...first, frames: [{ ...frame, a: ['c', {
      ...part, thinking: { at: 0, text: 'a'.repeat(OUTPUT_MESSAGE_BYTES) },
    }] }] } });
    emit({ ...event, number: 3 });
    await tick();
    expect(warn).toHaveBeenLastCalledWith('[cloud] Rejected live output', 'size');
    expect(chat().conversations.c.messages).toEqual([]);
    expect(calls).toHaveBeenLastCalledWith('conversations.unwatch', {});
  });

  it('shortens text and thinking and keeps the revision across an older saved read', () => {
    emit({ ...event, frames: [{ ...frame, a: ['c', { ...part, thinking: { at: 0, text: 'Thinking' } }] }] });
    emit({ ...event, number: 2, frames: [{ ...frame, a: ['c', { ...part, content: { at: 1, text: 'i' }, thinking: { at: 5, text: '' } }] }] });
    const previous = chat().conversations.c.messages;
    expect(previous[0]).toMatchObject({ content: 'Hi', thinking: 'Think' });
    expect(mergeCloudMessages(previous, [{ ...message, role: 'assistant', thinking: 'Thinking' }])[0])
      .toMatchObject({ content: 'Hi', thinking: 'Think' });
  });

  it('keeps the latest 64 events during a slow snapshot and checks the first retained number', async () => {
    const waiting = Promise.withResolvers<unknown>();
    calls.mockReturnValueOnce(waiting.promise);
    emit({ ...event, number: 3 });
    for (let number = 4; number <= 70; number++) {
      emit({ ...event, number, frames: [{ ...frame, a: ['c', { ...part, content: { at: number - 2, text: '!' } }] }] });
    }
    waiting.resolve({ output: { ...event, number: 6 } });
    await tick();
    expect(chat().conversations.c.messages[0].content).toBe('Hello' + '!'.repeat(64));
    expect(calls).toHaveBeenCalledTimes(2);
  });

  it('replaces a partial answer with the new attempt and keeps saved messages', async () => {
    useChatStore.setState(s => { s.conversations.c.messages = [{ ...message, role: 'assistant', id: 'saved' }]; });
    emit({ ...event, frames: [frame, { ...frame, a: ['c', { ...part, id: 'saved' }] }] });
    calls.mockResolvedValue({ output: { ...first, attemptId: 'b', frames: [
      { ...frame, a: ['c', { ...part, id: 'new', content: { at: 0, text: 'Restarted' } }] },
    ] } });
    emit({ ...event, attemptId: 'b' });
    await tick();
    expect(chat().conversations.c.messages.map(m => m.id)).toEqual(['saved', 'new']);
    expect(chat().conversations.c.messages[1].content).toBe('Restarted');
  });

  it('does not restore a blank placeholder removed in the latest saved read', () => {
    useChatStore.setState(s => { s.conversations.c.messages = [{ ...message, role: 'assistant', content: '' }]; });
    emit(event);
    const refreshed = mergeCloudMessages(chat().conversations.c.messages, []);
    useChatStore.setState(s => { s.conversations.c.messages = refreshed; });
    expect(chat().conversations.c.messages[0].content).toBe('Hello');
    emit({ ...event, number: 2, frames: [{ p: 'chat', m: 'deleteMessagesFrom', a: ['c', 'm'] }] });
    expect(chat().conversations.c.messages).toEqual([]);
  });

  it('drops the unsaved reply of a turn that left the conversation', () => {
    emit(event);
    const shown = chat().conversations.c.messages;
    const question = { ...message, id: 'question' };
    expect(mergeCloudMessages(shown, [question]).map(m => m.id)).toEqual(['question', 'm']);
    expect(mergeCloudMessages(shown, [{ ...question, id: 'edited', loopId: 'later' }]).map(m => m.id)).toEqual(['edited']);
  });

  it('removes compacted blank replies and their steps without deleting saved or user messages', () => {
    emit({ ...event, frames: [frame, { ...frame, a: ['c', { ...part, id: 'empty', content: { at: 0, text: '' } }] },
      { p: 'exec', m: 'step', a: ['c', 'r', { id: 's', messageId: 'empty', type: 'tool', toolName: 'read', label: 'Read', source: 'agent', status: 'running' }] }] });
    useChatStore.setState(s => { s.conversations.c.messages.push({ ...message, role: 'user', id: 'user' }, { ...message, role: 'assistant', id: 'saved' }); });
    emit({ ...event, number: 2, frames: [{ p: 'chat', m: 'deleteMessagesFrom', a: ['c', 'm'] }] });
    expect(chat().conversations.c.messages.map(m => m.id)).toEqual(['user', 'saved']);
    expect(useTaskExecutionStore.getState().getExecutionByLoopId('r')?.steps ?? []).toEqual([]);
  });

  it('sends no request without liveOutput', () => {
    leave();
    calls.mockClear();
    vi.mocked(cloudConnection.connectionClock).mockReturnValue({ hello: { capabilities: [] } } as never);
    leave = followLiveOutput('c', 'c', snapshot);
    leave();
    expect(calls).not.toHaveBeenCalled();
  });
});

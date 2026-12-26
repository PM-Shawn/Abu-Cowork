import { liveEvent, OUTPUT_MESSAGE_BYTES, watchResult, type LiveOutput } from '@abu/protocol';
import { displayCloudConversation, IDLE_AGENT_STATE, useChatStore } from '@/stores/chatStore';
import { linkedCloudId, useCloudTaskStore } from '@/stores/cloudTaskStore';
import { useTaskExecutionStore } from '@/stores/taskExecutionStore';
import type { Message } from '@/types';
import type { TaskExecution } from '@/types/execution';
import type { CloudEvent } from './client';
import { cloudConnection, type CloudSnapshot } from './connection';
import { lineOf } from './dataLine';
import { serverConversationId, useHandoffStore } from './handoffStore';

// Each live overlay remembers the saved row it replaced, if one exists.
const projected = new WeakMap<Message, Message | undefined>();
const encoder = new TextEncoder();

function removeProjection(messages: Map<string, Message>, message: Message, runId: string) {
  if (message.loopId !== runId || !projected.has(message)) return;
  const saved = projected.get(message);
  if (saved) messages.set(message.id, saved);
  else messages.delete(message.id);
}

/** A saved placeholder or an earlier stream snapshot can arrive after its display update. */
export function mergeCloudMessages(previous: Message[], saved: Message[], terminal = false): Message[] {
  if (terminal) return saved;
  const messages = new Map(saved.map(message => [message.id, message]));
  for (const old of previous) {
    if (!projected.has(old)) continue;
    const next = messages.get(old.id);
    if (next && (next.streamEnded || next.role !== 'assistant' || next.loopId !== old.loopId)) continue;
    if (!next) {
      // The conversation ran again from an earlier message, and the turn of this reply left with it.
      if (saved.length > 0 && !saved.some(({ loopId }) => loopId === old.loopId)) continue;
      // A later deletion must not restore a placeholder the server has already removed.
      const overlay = projected.get(old) ? { ...old } : old;
      projected.set(overlay, undefined);
      messages.set(old.id, overlay);
    } else if (typeof old.content === 'string' && typeof next.content === 'string') {
      const merged = { ...next, isStreaming: old.isStreaming,
        content: old.content,
        thinking: old.thinking ?? next.thinking,
        thinkingDuration: next.thinkingDuration ?? old.thinkingDuration };
      projected.set(merged, next);
      messages.set(old.id, merged);
    }
  }
  return [...messages.values()];
}

export function supportsLiveOutput() {
  return cloudConnection.connectionClock()?.hello.capabilities?.includes('liveOutput') === true;
}

/** Bound to one displayed copy on one connection. No port dispatcher or local chat actions. */
export function followLiveOutput(localId: string, id: string, snapshot: CloudSnapshot) {
  const line = lineOf(snapshot);
  if (!supportsLiveOutput() || !line) return () => {};
  const { serverId, deviceId, dataEpoch: epoch } = line;
  const { call } = cloudConnection.on(line);
  const indexed = !!useChatStore.getState().conversationIndex[localId];
  let closed = false;
  let failures = 0;
  let reading = false;
  let cursor: Pick<LiveOutput, 'runId' | 'attemptId' | 'number'> | undefined;
  let execution: TaskExecution | undefined;
  const pending: CloudEvent[] = [];

  function connected() {
    const now = cloudConnection.getSnapshot();
    return now.status === 'connected' && now.revision === snapshot.revision && now.server?.serverId === serverId
      && now.server.deviceId === deviceId && cloudConnection.connectionClock()?.hello.dataEpoch === epoch;
  }

  function current() {
    if (closed || !connected()) return;
    const chat = useChatStore.getState();
    const copy = chat.conversations[localId];
    const entry = chat.conversationIndex[localId];
    const { conversations, links } = useCloudTaskStore.getState();
    const item = conversations[id];
    const phase = useHandoffStore.getState().conversations[localId];
    if (chat.activeConversationId !== localId || !copy?.readOnly || copy.importedFrom || copy.id !== localId
      || (indexed && !entry) || (entry && (!entry.readOnly || entry.importedFrom)) || (phase && phase !== 'cloud')
      || item?.location !== 'cloud' || item.serverId !== serverId
      || (linkedCloudId(links, localId, serverId) ?? serverConversationId(localId, serverId)) !== id
      || (item.status !== 'running' && item.status !== 'waiting' && item.status !== 'retrying')) return;
    return { copy, item };
  }

  function releaseExecution() {
    if (!execution) return;
    const owned = execution;
    execution = undefined;
    const store = useTaskExecutionStore.getState();
    if (store.executions[owned.id] !== owned) return;
    useTaskExecutionStore.setState(state => {
      delete state.executions[owned.id];
      if (state.loopIdIndex[owned.loopId] === owned.id) delete state.loopIdIndex[owned.loopId];
    });
  }

  function clearAttempt() {
    if (!cursor) return;
    cursor = undefined;
    releaseExecution();
    const copy = useChatStore.getState().conversations[localId];
    if (copy?.readOnly && !copy.importedFrom) {
      displayCloudConversation(localId, { ...copy, status: 'idle' }, null);
    }
  }

  function stop() {
    if (closed) return;
    closed = true;
    unsubscribe();
    pending.length = 0;
    clearAttempt();
    if (connected()) void Promise.allSettled([call('conversations.unwatch', {})]);
  }

  function reject(reason: string) {
    console.warn('[cloud] Rejected live output', reason);
    if (++failures >= 3) stop();
    else void read();
  }

  function apply(output: LiveOutput, initial: boolean) {
    const target = current();
    if (!target) return;
    const { copy, item } = target;
    const { runId, attemptId, number, frames } = output;
    if (output.conversationId !== id || frames.some(frame => frame.a[0] !== id)) return reject('conversation');
    if ((item.runId && item.runId !== runId) || (!initial && cursor?.runId !== runId)
      || frames.some(frame => (frame.m === 'message' && frame.a[1].loopId !== runId) || (frame.m === 'step' && frame.a[1] !== runId))) return reject('run');
    if (!initial && (!cursor || cursor.attemptId !== attemptId)) return reject('attempt');
    if (!initial && cursor && number !== cursor.number + 1) return reject('number');
    const store = useTaskExecutionStore.getState();
    const conflict = store.getExecutionByLoopId(runId);
    if ((conflict && conflict !== execution) || (store.executions[runId] && store.executions[runId] !== execution)) return reject('owner');
    const messages = new Map(copy.messages.map(message => [message.id, message]));
    if (initial) {
      const present = new Set(frames.flatMap(frame => frame.m === 'message' ? [frame.a[1].id] : []));
      for (const message of copy.messages) if (!present.has(message.id)) removeProjection(messages, message, runId);
    }
    const steps = new Map((initial ? [] : execution?.steps ?? []).map(step => [step.id, step]));
    let agent = initial ? IDLE_AGENT_STATE : useChatStore.getState().agentStates.get(localId);
    for (const frame of frames) {
      if (frame.m === 'message') {
        const partial = frame.a[1];
        const old = messages.get(partial.id);
        if (old && (old.role !== 'assistant' || old.loopId !== runId)) return reject('message');
        if (old?.streamEnded) continue;
        const body = typeof old?.content === 'string' ? old.content : '';
        const thought = old?.thinking ?? '';
        if (partial.content.at > body.length || (partial.thinking && partial.thinking.at > thought.length)) return reject('offset');
        const content = body.slice(0, partial.content.at) + partial.content.text;
        const thinking = partial.thinking ? thought.slice(0, partial.thinking.at) + partial.thinking.text : initial ? undefined : old?.thinking;
        if (encoder.encode(content).length + encoder.encode(thinking).length > OUTPUT_MESSAGE_BYTES) return reject('size');
        const next: Message = { ...old, ...partial, content, thinking, role: 'assistant' };
        projected.set(next, old && projected.has(old) ? projected.get(old) : old);
        messages.set(next.id, next);
      } else if (frame.m === 'deleteMessagesFrom') {
        const start = messages.get(frame.a[1]);
        if (!start || start.role !== 'assistant' || start.loopId !== runId) continue;
        const removed = new Set<string>();
        for (const message of messages.values()) {
          if (message !== start && !removed.size) continue;
          removed.add(message.id);
          removeProjection(messages, message, runId);
        }
        for (const [key, step] of steps) if (step.messageId && removed.has(step.messageId)) steps.delete(key);
      } else if (frame.m === 'step') {
        const { purpose, background, ...step } = frame.a[2];
        steps.set(step.id, { ...step, executionId: runId, detailBlocks: [],
          toolInput: { ...(purpose && { purpose }), ...(background && { background }) } });
      } else if (frame.m === 'setAgentStatus') {
        agent = { ...IDLE_AGENT_STATE, status: frame.a[1], retryInfo: frame.a[1] === 'rate-limited' ? agent?.retryInfo ?? null : null };
      } else if (frame.m === 'setRetryInfo') {
        agent = { ...(agent ?? IDLE_AGENT_STATE), retryInfo: frame.a[1] };
      }
    }
    if (initial && execution?.loopId !== runId) releaseExecution();
    cursor = { runId, attemptId, number };
    if (!initial) failures = 0;
    if (steps.size || execution) {
      execution = { id: runId, loopId: runId, conversationId: localId, status: 'running', startTime: item.updatedAt,
        steps: [...steps.values()], plannedSteps: [], planParsed: false };
      const next = execution;
      useTaskExecutionStore.setState(state => {
        state.executions[runId] = next;
        state.loopIdIndex[runId] = runId;
      });
    }
    displayCloudConversation(localId, { ...copy, messages: [...messages.values()], status: 'running' }, agent);
  }

  function receive(event: CloudEvent) {
    if (event.type !== 'conversation.output' || !current()) return;
    if (reading) {
      if (pending.length === 64) pending.shift();
      pending.push(event);
      return;
    }
    if (event.conversationId !== id) return reject('envelope');
    const parsed = liveEvent.safeParse(event.payload);
    if (!parsed.success) return reject('schema');
    apply(parsed.data, false);
  }

  async function read() {
    if (!current()) return;
    reading = true;
    const [result] = await Promise.allSettled([call('conversations.watch', { id })]);
    reading = false;
    if (!current()) return;
    const queued = pending.splice(0);
    const parsed = result.status === 'fulfilled' && watchResult.safeParse(result.value);
    if (!parsed || !parsed.success) return reject('snapshot');
    const output = parsed.data.output;
    if (output) apply(output, true);
    else clearAttempt();
    for (const event of queued) {
      const checked = liveEvent.safeParse(event.payload);
      if (output && checked.success && event.conversationId === id && checked.data.conversationId === id
        && checked.data.runId === output.runId && checked.data.attemptId === output.attemptId && checked.data.number <= output.number) continue;
      receive(event);
    }
  }

  const unsubscribe = cloudConnection.onOutput(receive);
  void read();
  return stop;
}

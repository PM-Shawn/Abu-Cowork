import { afterEach, describe, expect, it, vi } from 'vitest';
import { liveEvent, watchResult, type LiveOutput } from '@abu/protocol';
import { createNodeSecretRedactor } from './nodeSecretRedactor';
import { createNodeEventRedactor } from './nodeEventRedactor';
import { WorkerOutput } from './liveOutput';
import { createDaemonChannel } from '../daemonChannel';

describe('worker live output', () => {
  afterEach(() => vi.useRealTimers());
  it('answers a watch synchronously while a save is waiting for the next daemon reply', async () => {
    const sent = Promise.withResolvers<unknown>();
    const fatal = vi.fn();
    const daemon = createDaemonChannel({ write: sent.resolve, fatal });
    const saving = daemon.request('state.save', { expectedRevision: 0, state: {} });
    const request = await sent.promise as { id: string };
    const output = new WorkerOutput('c', 'r', vi.fn());
    const snapshot = output.watch(true);
    expect(snapshot).toMatchObject({ number: 0, frames: [] });
    daemon.receive({ id: request.id, result: { revision: 1, stopRequested: false } });
    expect(await saving).toEqual({ revision: 1, stopRequested: false });
    expect(fatal).not.toHaveBeenCalled();
  });
  it('publishes model retries and clears the count when streaming starts', () => {
    vi.useFakeTimers();
    const output = new WorkerOutput('c', 'r', vi.fn());
    const retry = { attempt: 2, maxAttempts: 3, delayMs: 5000 };
    output.apply([{ p: 'chat', m: 'setRetryInfo', a: ['c', retry] }]);
    expect(output.watch(true)?.frames).toEqual([{ p: 'chat', m: 'setRetryInfo', a: ['c', retry] }]);
    output.apply([{ p: 'chat', m: 'setAgentStatus', a: ['c', 'streaming'] }]);
    expect(output.watch(true)?.frames.map(frame => frame.m)).toEqual(['setAgentStatus']);
  });

  it('withholds a thinking prefix until the completed thought disambiguates it', () => {
    const secrets = createNodeSecretRedactor();
    secrets.add(['private-key']);
    const redact = createNodeEventRedactor(secrets, { id: 'c', messages: [], title: '', status: 'idle', createdAt: 1, updatedAt: 1 });
    const frames = redact.frames([{ p: 'chat', m: 'appendThinking', a: ['c', 'Keep private-', 'm'] }]);
    expect(frames[0].a[1]).toBe('Keep ');
    expect(redact.finish()).toEqual([{ p: 'chat', m: 'appendThinking', a: ['c', 'Keep private-', 'm'] }]);
  });
  it('keeps split secrets and pending prefixes out of snapshots and numbered updates', async () => {
    vi.useFakeTimers();
    const secrets = createNodeSecretRedactor();
    secrets.add(['private-key']);
    const redact = createNodeEventRedactor(secrets, { id: 'c', messages: [], title: '', status: 'idle', createdAt: 1, updatedAt: 1 });
    const sent: LiveOutput[] = [];
    const output = new WorkerOutput('c', 'r', event => sent.push(event));
    output.apply(redact.frames([
      { p: 'chat', m: 'addMessage', a: ['c', { role: 'assistant', id: 'm', content: '', loopId: 'r', timestamp: 1, isStreaming: true }] },
      { p: 'chat', m: 'appendText', a: ['c', 'Hello private-', 'm'] },
      { p: 'chat', m: 'setAgentStatus', a: ['c', 'streaming'] },
      { p: 'exec', m: 'addStep', a: ['r', { id: 's', label: 'Work', type: 'tool', toolName: 'tool', source: 'agent', status: 'running' }] },
    ]));
    await vi.advanceTimersByTimeAsync(200);
    expect(sent).toEqual([]);
    const first = output.watch(true);
    expect(JSON.stringify(first)).not.toContain('private-');
    expect(first?.frames.map(frame => frame.m)).toEqual(['message', 'setAgentStatus', 'step']);
    for (const token of ['key', '!']) output.apply(redact.frames([{ p: 'chat', m: 'appendText', a: ['c', token, 'm'] }]));
    await vi.advanceTimersByTimeAsync(100);
    expect(sent).toHaveLength(1);
    expect(sent[0].number).toBe(first!.number + 1);
    expect(first?.frames[0]).toMatchObject({ a: ['c', { content: { at: 0, text: 'Hello ' } }] });
    expect(sent[0].frames[0]).toMatchObject({ a: ['c', { content: { at: 6, text: '[REDACTED]!' } }] });
    expect(JSON.stringify(sent)).not.toContain('private-');
    expect(new WorkerOutput('c', 'r', vi.fn()).watch(true)?.attemptId).not.toBe(first?.attemptId);
    output.watch(false);
    output.apply([{ p: 'chat', m: 'appendText', a: ['c', 'after', 'm'] }]);
    await vi.advanceTimersByTimeAsync(200);
    expect(sent).toHaveLength(1);
  });
  it('sends the redacted purpose and background mark of a command, and no other input', () => {
    const secrets = createNodeSecretRedactor();
    secrets.add(['private-key']);
    const redact = createNodeEventRedactor(secrets, { id: 'c', messages: [], title: '', status: 'idle', createdAt: 1, updatedAt: 1 });
    const output = new WorkerOutput('c', 'r', vi.fn());
    const step = { type: 'command', toolName: 'run_command', label: 'Work', source: 'agent', status: 'running' };
    output.apply(redact.frames([
      { p: 'exec', m: 'addStep', a: ['r', { ...step, id: 'a', toolInput: { command: 'make secret-target', purpose: 'Build with private-key', background: true } }] },
      { p: 'exec', m: 'addStep', a: ['r', { ...step, id: 'b', toolInput: { command: 'make secret-target' } }] },
      { p: 'exec', m: 'setStepResult', a: ['r', 'a'] },
    ]));
    const steps = output.watch(true)!.frames.map(frame => frame.m === 'step' && frame.a[2]);
    expect(steps).toEqual([
      { ...step, id: 'a', status: 'completed', purpose: 'Build with [REDACTED]', background: true },
      { ...step, id: 'b' },
    ]);
  });
  it('splits batches and defers one oversized frame until saved', async () => {
    vi.useFakeTimers();
    const sent: LiveOutput[] = [];
    const output = new WorkerOutput('c', 'r', event => sent.push(event));
    output.watch(true);
    for (const size of [35000, 36000, 1048577]) {
      output.apply([{ p: 'chat', m: 'addMessage', a: ['c', { role: 'assistant', id: String(size), content: 'a'.repeat(size),
        loopId: 'r', timestamp: 1, isStreaming: true }] }]);
    }
    await vi.advanceTimersByTimeAsync(100);
    expect(sent.map(event => event.number)).toEqual([1, 2]);
    expect(sent.every(event => Buffer.byteLength(JSON.stringify(event)) <= 65536)).toBe(true);
    expect(sent.at(-1)?.frames.at(-1)?.m).toBe('deferred');
  });
  it('splits large text and thinking, then sends only the changed suffix of each', () => {
    vi.useFakeTimers();
    const sent: LiveOutput[] = [];
    const output = new WorkerOutput('c', 'r', event => sent.push(liveEvent.parse(event)));
    const content = '🙂'.repeat(35001);
    const thinking = '\n"'.repeat(24000);
    output.watch(true);
    output.apply([{ p: 'chat', m: 'addMessage', a: ['c', { id: 'm', timestamp: 1, role: 'assistant', content, thinking }] }]);
    output.flush();
    expect(sent.length).toBeGreaterThan(1);
    let body = '';
    let thought = '';
    for (const [index, event] of sent.entries()) {
      expect(event.number).toBe(index + 1);
      for (const frame of event.frames) {
        if (frame.m !== 'message') throw new Error('expected a message');
        const part = frame.a[1];
        expect(part.content.at).toBe(body.length);
        expect(part.thinking?.at).toBe(thought.length);
        body += part.content.text;
        thought += part.thinking?.text;
      }
    }
    expect([body, thought]).toEqual([content, thinking]);
    const snapshot = watchResult.parse({ output: output.watch(true) }).output!;
    expect(snapshot.frames[0]).toMatchObject({ a: ['c', { content: { at: 0, text: content }, thinking: { at: 0, text: thinking } }] });
    output.apply([{ p: 'chat', m: 'appendText', a: ['c', 'a'] }, { p: 'chat', m: 'appendText', a: ['c', 'b'] },
      { p: 'chat', m: 'appendThinking', a: ['c', thinking.slice(0, -2) + '!'] }]);
    output.flush();
    expect(sent.at(-1)).toMatchObject({ number: snapshot.number + 1, frames: [{ a: ['c', {
      content: { at: content.length, text: 'ab' }, thinking: { at: thinking.length - 2, text: '!' },
    }] }] });
    output.apply([{ p: 'chat', m: 'setLastMessageContent', a: ['c', '🙂'] }]);
    output.flush();
    expect(sent.at(-1)?.frames[0]).toMatchObject({ a: ['c', { content: { at: 2, text: '' } }] });
  });

  it('removes the message tail and its steps and defers oversized steps only once', () => {
    vi.useFakeTimers();
    const sent: LiveOutput[] = [];
    const output = new WorkerOutput('c', 'r', event => sent.push(event));
    output.watch(true);
    for (const id of ['x', 'y', 'z']) {
      output.apply([{ p: 'chat', m: 'addMessage', a: ['c', { role: 'assistant', id, timestamp: 1, content: '' }] },
        { p: 'exec', m: 'addStep', a: ['r', { id, type: 'tool', toolName: 'read', label: id === 'z' ? 'a'.repeat(70000) : id,
          status: 'running', source: 'agent' }] }]);
    }
    output.flush();
    expect(sent[0].frames.filter(frame => frame.m === 'deferred')).toHaveLength(1);
    output.apply([{ p: 'chat', m: 'deleteMessagesFrom', a: ['c', 'y'] }]);
    const snapshot = output.watch(true);
    expect(sent[1].frames).toEqual([{ p: 'chat', m: 'deleteMessagesFrom', a: ['c', 'y'] }]);
    expect(snapshot?.frames.map(frame => frame.m)).toEqual(['message', 'step']);
  });
});

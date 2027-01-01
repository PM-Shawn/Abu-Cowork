import { describe, expect, it } from 'vitest';
import {
  daemonNotifications, parseDaemonNotification, parseWorkerNotification, parseWorkerParams, parseWorkerResult, SIGN_IN_FAILURES,
  workerInboundMessage,
} from './worker.ts';
import { ProtocolError } from './errors.ts';

const fixtures = import.meta.glob<string>('../fixtures/v1/worker/*.json', {
  eager: true, query: '?raw', import: 'default',
});

function split(file: string): { name: string; direction: string } {
  const filename = file.slice(file.lastIndexOf('/') + 1, -'.json'.length);
  return { name: filename.slice(0, filename.lastIndexOf('.')), direction: filename.slice(filename.lastIndexOf('.') + 1) };
}

describe('worker protocol fixtures', () => {
  describe('memory.commit', () => {
    const removed = { path: 'memory/a.md', content: null, sha256: 'a'.repeat(64), identity: 'b'.repeat(64) };
    const another = { ...removed, path: 'memory/b.md' };
    const added = { path: 'memory/new.md', content: 'note', sha256: null };
    const edited = { ...removed, content: 'changed' };
    const renamed = { ...added, path: 'memory/private_' + 'c'.repeat(32) + '.md' };

    it.each([
      { action: 'delete', changes: [removed] },
      { action: 'clear', changes: [removed, another] },
      { action: 'add', changes: [added] },
      { action: 'add', changes: [added, removed] },
      { action: 'edit', changes: [edited] },
      { action: 'edit', changes: [renamed, removed] },
      { action: 'edit', changes: [{ ...edited, path: renamed.path }, removed] },
    ])('accepts a confirmed $action batch %#', params => {
      expect(parseWorkerParams('memory.commit', params)).toEqual(params);
    });

    it.each([
      { changes: [removed] },
      { action: 'delete', changes: [{ ...removed, identity: undefined }] },
      { action: 'delete', changes: [{ ...removed, sha256: null }] },
      { action: 'delete', changes: [removed, another] },
      { action: 'delete', changes: [edited] },
      { action: 'clear', changes: [removed, { ...another, identity: undefined }] },
      { action: 'clear', changes: [removed, { ...another, path: 'projects/demo/memory/b.md' }] },
      { action: 'clear', changes: [removed, removed] },
      { action: 'clear', changes: [edited] },
      { action: 'add', changes: [removed] },
      { action: 'add', changes: [edited] },
      { action: 'add', changes: [{ ...added, identity: removed.identity }] },
      { action: 'add', changes: [added, { ...removed, identity: undefined }] },
      { action: 'add', changes: [added, removed, another] },
      { action: 'add', changes: [added, edited] },
      { action: 'edit', changes: [added] },
      { action: 'edit', changes: [removed] },
      { action: 'edit', changes: [{ ...edited, identity: undefined }] },
      { action: 'edit', changes: [renamed, { ...removed, identity: undefined }] },
      { action: 'edit', changes: [renamed, removed, another] },
      { action: 'edit', changes: [removed, renamed] },
    ])('rejects a malformed memory batch %#', params => {
      expect(() => parseWorkerParams('memory.commit', params)).toThrow(ProtocolError);
    });
  });
  it.each(Object.entries(fixtures))('validates %s', (file, source) => {
    const { name, direction } = split(file);
    const message = JSON.parse(source) as { jsonrpc: string; method?: string; params?: unknown; result?: unknown };
    expect(message.jsonrpc).toBe('2.0');
    if (direction === 'request') {
      expect(message.method).toBe(name);
      expect(parseWorkerParams(name, message.params)).toEqual(message.params);
    } else if (direction === 'response') {
      const request = JSON.parse(fixtures[file.replace(/\.response\.json$/u, '.request.json')]) as { params: unknown };
      expect(parseWorkerResult(name, message.result, request.params)).toEqual(message.result);
    } else if (direction === 'notification') {
      expect(message.method).toBe(name);
      const parsed = name in daemonNotifications
        ? parseDaemonNotification(name, message.params)
        : parseWorkerNotification(name, message.params);
      expect(parsed).toEqual(message.params);
    } else {
      throw new Error(`Unexpected fixture: ${file}`);
    }
  });

  it('covers every worker method and notification', () => {
    const names = new Set(Object.keys(fixtures).map((file) => {
      const { name, direction } = split(file);
      return `${name}.${direction}`;
    }));
    const expected = [
      ...['worker.start', 'worker.stopAtStepBoundary', 'worker.cancelStopAtStepBoundary', 'worker.abort', 'worker.stopExpert', 'worker.settings', 'input.takeSteering', 'input.acceptSteering', 'ledger.writing', 'ledger.written', 'turn.capture', 'state.load', 'state.save',
        'approvals.lookup', 'questions.lookup', 'env.exec', 'env.exec.stop', 'env.file', 'env.cdp', 'env.fetch', 'env.job.start', 'web.search', 'memory.conversations', 'memory.conversations.search', 'memory.conversation.read', 'memory.commit', 'memory.epoch',
        'memory.touch', 'env.job.read', 'env.job.stop', 'ops.begin', 'ops.lookup', 'ops.complete', 'wait.enter', 'localStep.invoke', 'connector.call', 'run.settled',
        'worker.browser.open', 'worker.browser.serve', 'worker.browser.input', 'worker.browser.snapshot', 'worker.browser.close', 'worker.browser.signIn',
        'browser.login.load', 'browser.login.refresh', 'browser.login.invalidate', 'browser.frame']
        .flatMap(name => [`${name}.request`, `${name}.response`]),
      'worker.watch.request', 'worker.watch.response', 'run.output.notification', 'run.lines.notification', 'run.experts.notification', 'run.usage.notification',
      'worker.goal.notification',
    ];
    expect(names).toEqual(new Set(expected));
  });
});

describe('worker protocol rules', () => {
  it('accepts only a nonempty path list for memory touches', () => {
    const paths = ['memory/note.md'];
    expect(parseWorkerParams('memory.touch', { paths })).toEqual({ paths });
    expect(() => parseWorkerParams('memory.touch', { paths, content: 'body' })).toThrow();
    expect(() => parseWorkerParams('memory.touch', { paths: [] })).toThrow();
    expect(() => parseWorkerResult('memory.touch', { committed: true })).toThrow();
  });
  const start = {
    runId: 'run-1', conversationId: 'conv-1', history: { source: 'ledger', ledgerWatermark: 0 },
    permissionMode: 'standard', model: { providerId: 'p', modelId: 'm' }, envId: 'env-1', deviceTools: [], serverTools: [],
  };

  it('opens a sign-in page at a web address only', () => {
    const signIn = { sessionId: 'browser-login-1' };
    for (const url of ['https://www.example.com/', 'http://127.0.0.1:8080/']) {
      expect(parseWorkerParams('worker.browser.signIn', { ...signIn, url })).toEqual({ ...signIn, url });
    }
    for (const url of ['file:///etc/passwd', 'chrome://settings', 'javascript:alert(1)', 'about:blank', 'www.example.com', '']) {
      expect(() => parseWorkerParams('worker.browser.signIn', { ...signIn, url }), url).toThrow(ProtocolError);
    }
    expect(() => parseWorkerParams('worker.browser.signIn', { ...signIn, url: 'https://www.example.com/', runId: 'run-1' })).toThrow(ProtocolError);
  });

  it('names the kinds of a failed sign-in in words that hold no address', () => {
    expect(SIGN_IN_FAILURES).toEqual({
      blocked: 'The website permissions do not allow opening this site',
      notOpened: 'The sign-in page did not open',
      stopped: 'The sign-in was stopped before its page opened',
      unfinished: 'The person did not finish signing in',
    });
  });

  it('starts a compaction as a new run without a message', () => {
    expect(parseWorkerParams('worker.start', { ...start, mode: 'new', compaction: true })).toMatchObject({ compaction: true });
    expect(() => parseWorkerParams('worker.start', { ...start, mode: 'new', compaction: true, message: 'Hello' })).toThrow(ProtocolError);
    expect(() => parseWorkerParams('worker.start', { ...start, mode: 'resume', compaction: true })).toThrow(ProtocolError);
  });

  it('requires the opening message for a new run and not for a resumed one', () => {
    expect(() => parseWorkerParams('worker.start', { ...start, mode: 'new' })).toThrow(ProtocolError);
    expect(parseWorkerParams('worker.start', { ...start, mode: 'resume' })).toMatchObject({ mode: 'resume', hidden: false });
  });

  it('gives the worker connector tools without the connection or its credentials', () => {
    const tool = { name: 'github__search', description: 'Search', inputSchema: { type: 'object' }, location: 'server', externalEffect: 'none' };
    expect(parseWorkerParams('worker.start', { ...start, mode: 'resume', serverTools: [tool] })).toMatchObject({ serverTools: [tool] });
    for (const extra of [{ headers: { authorization: 'Bearer token' } }, { env: { TOKEN: 'token' } }, { url: 'https://mcp.example' }]) {
      expect(() => parseWorkerParams('worker.start', { ...start, mode: 'resume', serverTools: [{ ...tool, ...extra }] })).toThrow(ProtocolError);
    }
    expect(() => parseWorkerParams('worker.start', { ...start, mode: 'resume', serverTools: [{ ...tool, externalEffect: 'perCall' }] })).toThrow(ProtocolError);
    const withoutServerTools: Record<string, unknown> = { ...start };
    delete withoutServerTools.serverTools;
    expect(() => parseWorkerParams('worker.start', { ...withoutServerTools, mode: 'resume' })).toThrow(ProtocolError);
  });

  it('accepts a connector call result as a tool result', () => {
    expect(parseWorkerResult('connector.call', 'text')).toBe('text');
    const image = [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA==' } }];
    expect(parseWorkerResult('connector.call', image)).toEqual(image);
    expect(() => parseWorkerResult('connector.call', { content: [] })).toThrow(ProtocolError);
  });

  it('rejects unknown methods and unexpected fields', () => {
    expect(() => parseWorkerParams('worker.unknown', {})).toThrow(ProtocolError);
    expect(() => parseWorkerParams('state.save', { expectedRevision: 1, state: {}, extra: true })).toThrow(ProtocolError);
    expect(() => parseWorkerParams('env.file', { op: 'chmod', path: { root: 'workspace', path: 'a' } })).toThrow(ProtocolError);
  });

  it('accepts a local step result or a deferral and nothing else', () => {
    expect(parseWorkerResult('localStep.invoke', { result: 'text' })).toEqual({ result: 'text' });
    expect(parseWorkerResult('localStep.invoke', { deferred: true })).toEqual({ deferred: true });
    const approval = { approvalRequired: { toolName: 'read_device_file', summary: 'Read the report?' } };
    expect(parseWorkerResult('localStep.invoke', approval)).toEqual(approval);
    expect(() => parseWorkerResult('localStep.invoke', { approvalRequired: { toolName: 'read_device_file' } })).toThrow(ProtocolError);
    expect(() => parseWorkerResult('localStep.invoke', { deferred: false })).toThrow(ProtocolError);
  });

  it('accepts 10 MiB of HTTP body and rejects the next byte in either direction', () => {
    const params = { toolUseId: 'tool', method: 'POST', url: 'https://example.org/', headers: {} };
    const result = { status: 200, finalUrl: params.url, headers: {}, truncated: false };
    const limit = 10 * 1024 * 1024;
    const body = Buffer.alloc(limit).toString('base64');
    const oversized = Buffer.alloc(limit + 1).toString('base64');
    expect(() => parseWorkerParams('env.fetch', { ...params, body })).not.toThrow();
    expect(() => parseWorkerResult('env.fetch', { ...result, body })).not.toThrow();
    expect(() => parseWorkerParams('env.fetch', { ...params, body: oversized })).toThrow(ProtocolError);
    expect(() => parseWorkerResult('env.fetch', { ...result, body: oversized })).toThrow(ProtocolError);
  });

  it('requires a three-digit integer status and a truncation flag for env.fetch', () => {
    const response = { finalUrl: 'https://example.org/', headers: {}, body: '' };
    for (const status of [100, 700, 999]) {
      const result = { ...response, status, truncated: false };
      expect(parseWorkerResult('env.fetch', result)).toEqual(result);
    }
    for (const status of [99, 1000, 201.5]) {
      expect(() => parseWorkerResult('env.fetch', { ...response, status, truncated: true })).toThrow(ProtocolError);
    }
    expect(() => parseWorkerResult('env.fetch', { ...response, status: 201 })).toThrow(ProtocolError);
  });

  it('validates completed tool results and conversation lines', () => {
    const confirmed = { kind: 'completed', result: 'Done', userConfirmed: true };
    expect(parseWorkerResult('ops.begin', confirmed)).toEqual(confirmed);
    expect(() => parseWorkerResult('ops.begin', { ...confirmed, userConfirmed: 'true' })).toThrow(ProtocolError);
    expect(parseWorkerResult('ops.begin', { kind: 'completed', result: [{ type: 'text', text: 'done' }] }))
      .toEqual({ kind: 'completed', result: [{ type: 'text', text: 'done' }] });
    expect(() => parseWorkerResult('ops.begin', { kind: 'completed', result: 42 })).toThrow();
    // The status a tool stated for its result is kept with the result and handed back with it.
    const failed = { opId: 'op-1', result: 'The page changed before the action was sent.', isError: true };
    expect(parseWorkerParams('ops.complete', failed)).toEqual(failed);
    expect(parseWorkerResult('ops.begin', { kind: 'completed', result: 'Error: invalid field', isError: false }))
      .toEqual({ kind: 'completed', result: 'Error: invalid field', isError: false });
    expect(() => parseWorkerParams('ops.complete', { ...failed, isError: 'yes' })).toThrow();
    expect(() => parseWorkerResult('ops.begin', { kind: 'completed', result: 'done', isError: 1 })).toThrow();
    expect(() => parseWorkerNotification('run.lines', { conversationId: 'c', fromLine: 0, lines: [{}] })).toThrow();
  });

  it.each([
    { jsonrpc: '1.0', id: 'sq-1', result: {} },
    { jsonrpc: '2.0', id: 'sq-1', error: { code: '1', message: 'bad' } },
    { jsonrpc: '2.0', id: 'sq-1', error: { code: -1, message: 'bad' }, result: {} },
    { jsonrpc: '2.0', method: 'worker.start', params: {} },
  ])('rejects a malformed inbound envelope %j', message => {
    expect(workerInboundMessage.safeParse(message).success).toBe(false);
  });

  it.each(['write', 'rename', 'remove', 'mkdir'])('requires acknowledgement for env.file %s', op => {
    const path = { root: 'workspace', path: 'a' };
    const params = { op, path, ...(op === 'write' ? { data: '' } : {}), ...(op === 'rename' ? { to: { ...path, path: 'b' } } : {}) };
    expect(() => parseWorkerResult('env.file', { data: '' }, params)).toThrow();
    expect(parseWorkerResult('env.file', { ok: true }, params)).toEqual({ ok: true });
  });

  it('accepts daemon-to-worker worker.goal notifications in workerInboundMessage', () => {
    const goalState = {
      id: 'goal-1', revision: 2, objective: 'Updated objective', phase: 'active',
      maxRounds: 256, roundsStarted: 1, consecutiveIdleRounds: 0, elapsedMs: 0,
      createdAt: 1765324800000, updatedAt: 1765324801000,
    };
    expect(workerInboundMessage.safeParse({ jsonrpc: '2.0', method: 'worker.goal', params: { runId: 'run-1', goalState } }).success).toBe(true);
    expect(workerInboundMessage.safeParse({ jsonrpc: '2.0', method: 'worker.goal', params: { runId: 'run-1', goalState: null } }).success).toBe(true);
  });
});

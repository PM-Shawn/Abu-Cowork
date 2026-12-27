import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import { expect, it, vi } from 'vitest';
import { createLocalStepExecutor } from '@/core/cloud/localStepExecutor';
import { openLocalStepRecords } from '../../../electron/cloud/localStepRecords.cjs';
import { SessionRegistry } from '../link/session';
import { testStore } from '../testing/fixtures';
import { openFileSession } from './testing/fileServer';
import { builtinDeviceTools, invokeLocalStep } from './localStep';
import { externalInputDigest } from '../worker/externalOps';
import { beginOperation, enterWait, pendingItems, resolveOutcome } from './waits';
import { listDeviceTools, replaceDeviceTools } from './connectors';

it.each(['result', 'deferred', 'error'])('keeps the delivered operation and records its late %s receipt', async kind => {
  vi.useFakeTimers();
  const { store, dispose } = testStore();
  const registry = new SessionRegistry();
  const desktop = await openFileSession(store, { name: 'Office', registry });
  const delivered = Promise.withResolvers<void>();
  const response = Promise.withResolvers<{ result: string } | { deferred: true }>();
  desktop.client.onDeviceRequest('localStep.run', () => { delivered.resolve(); return response.promise; });
  try {
    const conversationId = 'notes', runId = 'r', toolUseId = 'save';
    store.db.exec("INSERT INTO conversations(id,title,location,status,created_at,updated_at) VALUES ('notes','Notes','cloud','running',1,1)");
    store.db.exec("INSERT INTO runs(id,conversation_id,source,state,started_at) VALUES ('r','notes','user','running',1)");
    replaceDeviceTools(store, desktop.device.deviceId, [{ connectorId: 'notes', name: 'Notes', reason: 'localOnly',
      tools: [{ name: 'save_note', description: 'Save a note', inputSchema: { type: 'object' } }] }]);
    const [{ name: tool }] = listDeviceTools(store);
    const input = { text: 'Meeting notes' };
    const digest = externalInputDigest(input);
    beginOperation(store, { conversationId, runId, toolUseId, toolName: tool, inputDigest: digest, userText: 'Save notes', confirmedText: 'Confirmed' });
    await desktop.client.sendPresence(true);
    await desktop.client.call('session.hello', { deviceId: desktop.device.deviceId, appVersion: '1', platform: 'darwin',
      protocolVersion: 2, minServerProtocol: 2, capabilities: [] });
    const pending = invokeLocalStep(store, registry, conversationId, { deviceId: desktop.device.deviceId, tool,
      input, reason: 'Save notes', toolUseId, argsSha256: digest }, runId);
    await delivered.promise;
    const rejected = expect(pending).rejects.toMatchObject({ code: -32043 });
    await vi.advanceTimersByTimeAsync(60_000);
    await rejected;
    expect(store.db.prepare('SELECT state FROM external_ops').get()).toEqual({ state: 'started' });
    enterWait(store, { conversationId, runId, toolUseId, kind: 'outcome', detail: { userText: 'Save notes' } });
    if (kind === 'error') response.reject(new Error('Unknown local result'));
    else response.resolve(kind === 'deferred' ? { deferred: true } : { result: 'late result' });
    await vi.advanceTimersByTimeAsync(0);
    const row = store.db.prepare('SELECT state,result FROM external_ops').get()!;
    expect(row.state).toBe(kind === 'result' ? 'completed' : 'uncertain');
    expect(JSON.parse(String(row.result))).toEqual(kind === 'result' ? '[Office] late result'
      : kind === 'deferred' ? { deferred: true } : { error: 'Unknown local result' });
  } finally { response.resolve({ result: 'late result' }); await desktop.close(); dispose(); vi.useRealTimers(); }
});

it('tells the computer that a step is a new attempt once the person chose to run it again', async () => {
  const { store, dispose } = testStore();
  const registry = new SessionRegistry();
  const desktop = await openFileSession(store, { name: 'Office', registry });
  const attempts: (number | undefined)[] = [];
  desktop.client.onDeviceRequest('localStep.run', async ({ attempt }) => { attempts.push(attempt); return { result: 'saved' }; });
  try {
    const run = { conversationId: 'notes', runId: 'r', toolUseId: 'save' };
    store.db.exec("INSERT INTO conversations(id,title,location,status,created_at,updated_at) VALUES ('notes','Notes','cloud','running',1,1)");
    store.db.exec("INSERT INTO runs(id,conversation_id,source,state,started_at) VALUES ('r','notes','user','running',1)");
    replaceDeviceTools(store, desktop.device.deviceId, [{ connectorId: 'notes', name: 'Notes', reason: 'localOnly',
      tools: [{ name: 'save_note', description: 'Save a note', inputSchema: { type: 'object' } }] }]);
    const [{ name: tool }] = listDeviceTools(store);
    const input = { text: 'Meeting notes' };
    const argsSha256 = externalInputDigest(input);
    await desktop.client.sendPresence(true);
    await desktop.client.call('session.hello', { deviceId: desktop.device.deviceId, appVersion: '1', platform: 'darwin',
      protocolVersion: 2, minServerProtocol: 2, capabilities: [] });
    const begin = () => beginOperation(store, { ...run, toolName: tool, inputDigest: argsSha256, userText: 'Save notes', confirmedText: 'Confirmed' });
    const invoke = () => invokeLocalStep(store, registry, run.conversationId,
      { deviceId: desktop.device.deviceId, tool, input, reason: 'Save notes', toolUseId: run.toolUseId, argsSha256 }, run.runId);
    begin();
    await invoke();
    enterWait(store, { ...run, kind: 'outcome', detail: { userText: 'Save notes' } });
    const [{ id: opId, revision }] = pendingItems(store, run.runId);
    resolveOutcome(store, { opId, revision, choice: 'retry' });
    begin();
    expect(await invoke()).toEqual({ result: '[Office] saved' });
    expect(attempts).toEqual([0, 3]);
  } finally { await desktop.close(); dispose(); }
});

it.each([
  ['a connector that stopped during the call', new McpError(ErrorCode.ConnectionClosed, 'Connection closed'), -32043],
  ['a connector that refused the call', new McpError(ErrorCode.InvalidParams, 'The week is missing'), -32044],
])('tells the task what is known after %s', async (_case, cause, code) => {
  const { store, dispose } = testStore();
  const registry = new SessionRegistry();
  const desktop = await openFileSession(store, { name: 'Office', registry });
  const journal = openLocalStepRecords(':memory:');
  const executor = createLocalStepExecutor({ serverId: desktop.identity.serverId, deviceId: desktop.device.deviceId,
    records: async (action, params) => journal.dispatch(action, params), allowed: () => true,
    execute: async (_params, _confirm, _signal, begin) => {
      await begin();
      throw new Error(`Tool call failed: ${cause.message}`, { cause });
    } });
  desktop.client.onDeviceRequest('localStep.run', executor.invoke);
  try {
    replaceDeviceTools(store, desktop.device.deviceId, [{ connectorId: 'notes', name: 'Notes', reason: 'localOnly',
      tools: [{ name: 'save_note', description: 'Save a note', inputSchema: { type: 'object' } }] }]);
    const [{ name: tool }] = listDeviceTools(store);
    const input = { text: 'Meeting notes' };
    await desktop.client.sendPresence(true);
    await desktop.client.call('session.hello', { deviceId: desktop.device.deviceId, appVersion: '1', platform: 'darwin',
      protocolVersion: 2, minServerProtocol: 2, capabilities: [] });
    await expect(invokeLocalStep(store, registry, 'notes', { deviceId: desktop.device.deviceId, tool, input, reason: 'Save notes',
      toolUseId: 'save', argsSha256: externalInputDigest(input) }, 'r')).rejects.toMatchObject({ code, message: expect.stringContaining(cause.message) });
  } finally { executor.dispose(); journal.close(); await desktop.close(); dispose(); }
});

it('defers a device step after sixty seconds without a reply', async () => {
  vi.useFakeTimers();
  const { store, dispose } = testStore();
  const registry = new SessionRegistry();
  const desktop = await openFileSession(store, { name: 'Office', registry });
  const received = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<{ result: string }>();
  desktop.client.onDeviceRequest('localStep.run', () => { received.resolve(); return reply.promise; });
  try {
    await desktop.client.sendPresence(true);
    await desktop.client.call('session.hello', { deviceId: desktop.device.deviceId, appVersion: '1', platform: 'darwin',
      protocolVersion: 2, minServerProtocol: 2, capabilities: [] });
    const input = { path: '/Documents/notes' };
    const pending = invokeLocalStep(store, registry, 'conversation-1', { deviceId: desktop.device.deviceId,
      tool: 'read_device_file', input, reason: 'Read notes', toolUseId: 'read-1', argsSha256: externalInputDigest(input) });
    await received.promise;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await Promise.race([pending, Promise.resolve('still waiting')])).toEqual({ deferred: true });
  } finally {
    reply.resolve({ result: 'late' });
    await desktop.close();
    dispose();
    vi.useRealTimers();
  }
});

it('requires current consent and routes a device tool only to its own computer', async () => {
  vi.useFakeTimers();
  const { store, dispose, clock } = testStore();
  const registry = new SessionRegistry();
  const first = await openFileSession(store, { name: 'Office', registry });
  const second = await openFileSession(store, { name: 'Laptop', registry });
  const received: string[] = [];
  for (const session of [first, second]) {
    session.client.onDeviceRequest('localStep.run', async ({ tool }) => {
      received.push(tool === 'read_device_file' ? session.device.name : `${session.device.name}: ${tool}`);
      return { result: 'contents' };
    });
  }
  const input = { path: '/Documents/note' };
  const params = { deviceId: first.device.deviceId, tool: 'read_device_file', input,
    reason: 'Read the note', toolUseId: 'read-1', argsSha256: externalInputDigest(input) };
  const invoke = () => invokeLocalStep(store, registry, 'conversation-1', params);
  try {
    store.db.prepare("INSERT INTO conversations(id,title,location,origin_device_id,status,created_at,updated_at) VALUES('conversation-1','Notes','cloud',?,'finished',1,1)").run(first.device.deviceId);
    expect(builtinDeviceTools(store, 'conversation-1', registry)).toContainEqual(expect.objectContaining({ name: 'read_device_file', deviceId: first.device.deviceId }));
    await second.client.sendPresence(true);
    await second.client.call('session.hello', { deviceId: second.device.deviceId, appVersion: '1', platform: 'darwin',
      protocolVersion: 2, minServerProtocol: 2, capabilities: [] });
    expect(await invoke()).toMatchObject({ deferred: true });
    await first.client.sendPresence(true);
    await first.client.call('session.hello', { deviceId: first.device.deviceId, appVersion: '1', platform: 'darwin',
      protocolVersion: 2, minServerProtocol: 2, capabilities: [] });
    expect(await invoke()).toMatchObject({ result: expect.stringContaining('Office') });
    expect(received).toEqual(['Office']);
    for (const tool of ['save_team', 'manage_mcp_server']) {
      expect(builtinDeviceTools(store, 'conversation-1', registry)).toContainEqual(expect.objectContaining({
        name: tool, deviceId: first.device.deviceId, externalEffect: 'perCall', description: expect.stringContaining('(Office)'),
      }));
      await invokeLocalStep(store, registry, 'conversation-1', { ...params, tool, toolUseId: tool });
      expect(received.pop()).toBe(`Office: ${tool}`);
    }
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await invoke()).toMatchObject({ deferred: true });
    await first.close();
    expect(await invoke()).toMatchObject({ deferred: true });
    expect(received).toEqual(['Office']);
    store.db.prepare('UPDATE devices SET removed_at=? WHERE id=?').run(clock(), first.device.deviceId);
    await second.client.sendPresence(true);
    await second.client.call('session.hello', { deviceId: second.device.deviceId, appVersion: '1', platform: 'darwin',
      protocolVersion: 2, minServerProtocol: 2, capabilities: [] });
    expect(builtinDeviceTools(store, 'conversation-1', registry).find(tool => tool.name === 'read_device_file')?.deviceId)
      .toBe(first.device.deviceId);
    await second.close();
    expect(builtinDeviceTools(store, 'scheduled-with-no-origin', registry).find(tool => tool.name === 'read_device_file')?.deviceId)
      .toBe(second.device.deviceId);
  } finally {
    await first.close();
    await second.close();
    dispose();
    vi.useRealTimers();
  }
});

import { expect, it, vi } from 'vitest';
import { allowConversationMirror, mirrorConversation, recordFirstConnection, watchConversationMirrors } from './conversationMirror';
import * as storage from '@/core/session/conversationStorage';
import { CloudRpcError, type CloudClient } from './client';
import { RpcErrorCode } from '@abu/protocol';
import { useCloudTaskStore } from '@/stores/cloudTaskStore';
import { useHandoffStore } from './handoffStore';
import { holdUntilSendsRead } from './localDispatchHandoff';

it('keeps the first connection time separate for distinct server and device identities', () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const endpoint = { serverEndpointId: 'endpoint', serverName: 'Office' };
  try {
    vi.setSystemTime(100);
    expect(recordFirstConnection({ ...endpoint, serverId: 'one:two', deviceId: 'three' })).toBe(100);
    vi.setSystemTime(200);
    expect(recordFirstConnection({ ...endpoint, serverId: 'one', deviceId: 'two:three' })).toBe(200);
  } finally { vi.useRealTimers(); }
});

it('waits for the writable copy to be reclaimed before mirroring to a restored server', async () => {
  vi.useFakeTimers({ now: 100 });
  const server = { serverId: 'A', deviceId: 'D', serverEndpointId: 'endpoint', serverName: 'Office' };
  const controller = new AbortController();
  const call = vi.fn(async (method: string) => method === 'conversations.list' ? { items: [] } : { ok: true });
  const previous = useHandoffStore.getState();
  using index = vi.spyOn(storage, 'loadIndex').mockResolvedValue({ version: 1, entries: {
    X: { id: 'X', title: 'Report', createdAt: 5, updatedAt: 10, messageCount: 0 },
  } });
  vi.stubGlobal('__ABU_SHELL__', { cloud: async () => ({ ok: true, value: null }) });
  try {
    allowConversationMirror('A', 'D', 'X');
    useHandoffStore.setState({ writableOn: { X: { serverId: 'A', deviceId: 'D', dataEpoch: 'E1', conversationId: 'X' } } });
    await watchConversationMirrors({ call, hello: { dataEpoch: 'E2' } } as unknown as CloudClient, server, controller.signal);
    expect(index).toHaveBeenCalled();
    expect(call.mock.calls.map(([method]) => method)).toEqual(['conversations.list']);
  } finally {
    controller.abort();
    useHandoffStore.setState(previous, true);
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it('checks local grants and continues with the next mirror after diskFull', async () => {
  vi.useFakeTimers();
  const server = { serverId: 'server', deviceId: 'office', serverEndpointId: 'paired', serverName: 'Office' };
  const meta = (id: string, createdAt: number) => ({ id, title: id, createdAt, updatedAt: createdAt, messageCount: 0 });
  using index = vi.spyOn(storage, 'loadIndex').mockResolvedValue({ version: 1, entries: {
    private: meta('private', 1), moved: meta('moved', 2), fresh: meta('fresh', 101),
  } });
  const controller = new AbortController();
  const call = vi.fn(async (method: string, params: { id?: string }) => {
    if (params.id === 'moved') throw new CloudRpcError(RpcErrorCode.diskFull, 'Mirror quota exceeded');
    return method === 'conversations.list'
      ? { items: [{ id: 'private', location: 'device', deviceId: 'office', receivedLines: 0 }] } : { ok: true };
  });
  vi.stubGlobal('__ABU_SHELL__', { cloud: async () => ({ ok: true, value: null }) });
  try {
    vi.setSystemTime(100);
    expect(recordFirstConnection(server)).toBe(100);
    vi.setSystemTime(200);
    allowConversationMirror('other', 'office', 'private');
    allowConversationMirror('server', 'office', 'moved');
    await watchConversationMirrors({ call } as unknown as CloudClient, server, controller.signal);
    expect(index).toHaveBeenCalledOnce();
    expect(call.mock.calls.filter(([method]) => method === 'conversations.mirror').map(([, params]) => params))
      .toEqual([expect.objectContaining({ id: 'moved' }), expect.objectContaining({ id: 'fresh' })]);
  } finally {
    controller.abort();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it('leaves cloud tasks out and syncs a task moved back under the id the server gave it', async () => {
  const server = { serverId: 'server', deviceId: 'office', serverEndpointId: 'paired', serverName: 'Office' };
  const meta = (id: string) => ({ id, title: id, createdAt: 101, updatedAt: 101, messageCount: 0 });
  using index = vi.spyOn(storage, 'loadIndex').mockResolvedValue({ version: 1, entries: {
    task: meta('task'), sending: meta('sending'), resuming: meta('resuming'), back: meta('back'), fresh: meta('fresh'),
  } });
  useCloudTaskStore.setState({
    links: { task: { cloudId: 'cloud-task', serverId: 'server' } },
    sends: { sending: { phase: 'preparing', sentBytes: 0, totalBytes: 0,
      request: { task: { message: 'm', permissionMode: 'smart', model: { providerId: 'p', modelId: 'm' } }, localFolderPath: null, attachments: [], messageId: 'm' } } },
    uploadRequests: { resuming: { clientRequestId: 'upload', messageId: 'm' } },
  });
  useHandoffStore.setState({ serverConversations: { back: { serverId: 'server', conversationId: 'cloud-back' } } });
  const controller = new AbortController();
  const call = vi.fn(async (method: string) => method === 'conversations.list'
    ? { items: [{ id: 'cloud-back', location: 'device', deviceId: 'office', receivedLines: 0 }] } : { ok: true });
  vi.stubGlobal('__ABU_SHELL__', { cloud: async () => ({ ok: true, value: null }) });
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(100);
    recordFirstConnection(server);
    await watchConversationMirrors({ call } as unknown as CloudClient, server, controller.signal);
    expect(index).toHaveBeenCalledOnce();
    const mirrored = call.mock.calls.filter(([method]) => method === 'conversations.mirror').map(([, params]) => params as unknown as { id: string; index: unknown });
    expect(mirrored.map(params => params.id)).toEqual(['cloud-back', 'fresh']);
    expect(mirrored[0].index).toEqual({ version: 1, entries: { 'cloud-back': { ...meta('back'), id: 'cloud-back' } } });
  } finally {
    controller.abort();
    useCloudTaskStore.setState({ links: {}, sends: {}, uploadRequests: {} });
    useHandoffStore.setState({ serverConversations: {} });
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it('keeps a conversation out of the mirror whose unfinished send is read after a start', async () => {
  const server = { serverId: 'server', deviceId: 'office', serverEndpointId: 'paired', serverName: 'Office' };
  using _index = vi.spyOn(storage, 'loadIndex').mockResolvedValue({ version: 1, entries: {
    sending: { id: 'sending', title: 'sending', createdAt: 101, updatedAt: 101, messageCount: 0 },
  } });
  const controller = new AbortController();
  const call = vi.fn(async (method: string) => (method === 'conversations.list' ? { items: [] } : { ok: true }));
  vi.stubGlobal('__ABU_SHELL__', { cloud: async () => ({ ok: true, value: null }) });
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(100);
    recordFirstConnection(server);
    const { promise, resolve } = Promise.withResolvers<void>();
    holdUntilSendsRead(promise);
    const watching = watchConversationMirrors({ call } as unknown as CloudClient, server, controller.signal);
    useCloudTaskStore.setState({ sends: { sending: { phase: 'preparing', sentBytes: 0, totalBytes: 0,
      request: { task: { message: 'm', permissionMode: 'smart', model: { providerId: 'p', modelId: 'm' } }, localFolderPath: null, attachments: [], messageId: 'm' } } } });
    expect(call).not.toHaveBeenCalled();
    resolve();
    await watching;
    expect(call.mock.calls.map(([method]) => method)).not.toContain('conversations.mirror');
  } finally {
    controller.abort();
    useCloudTaskStore.setState({ sends: {} });
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it('sends physical ledger lines after the acknowledged cursor and skips older conversations', async () => {
  const calls: unknown[] = [];
  const call = (async (_method: string, params: unknown) => { calls.push(params); return { ok: true }; }) as CloudClient['call'];
  const data = {
    id: 'notes', index: { version: 1, entries: { notes: { id: 'notes', title: 'Notes', createdAt: 11, updatedAt: 13 } } },
    lines: [1, 2].map(i => ({ id: String(i), role: 'user' as const, timestamp: 11, content: String(i) })), checkpoint: null,
  };
  await mirrorConversation(call, data, { connectedAt: 11 });
  expect(calls).toEqual([]);
  await mirrorConversation(call, data, { connectedAt: 10, received: 1 });
  expect(calls).toEqual([expect.objectContaining({ id: 'notes', ledgerFromLine: 1, lines: [data.lines[1]] })]);
  calls.length = 0;
  await mirrorConversation(call, data, { connectedAt: 20, received: 1 });
  expect(calls).toEqual([]);
  await mirrorConversation(call, data, { connectedAt: 20, received: 1, locallyApproved: true });
  expect(calls).toEqual([expect.objectContaining({ ledgerFromLine: 1, lines: [data.lines[1]] })]);
});

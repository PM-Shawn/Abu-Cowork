import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { INPUT_CHUNK_BYTES, inputDigestSource, RpcErrorCode } from '@abu/protocol';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { clearInputQueue, getQueuedInputs } from '@/core/agent/userInputQueue';
import { projectLedger } from '@/core/session/ledgerReader';
import { useCloudTaskStore } from '@/stores/cloudTaskStore';
import { operationDesk } from '@/test/operationDesk';
import { ID, openConversation } from '../../../server/src/daemon/testing/conversationFixture';
import { fileTransport } from '../../../server/src/daemon/testing/fileServer';
import { getSetting } from '../../../server/src/store/settings';
import { invokeCloud } from './bridge';
import { CloudClient, CloudRpcError } from './client';
import { COPY_ATTEMPTS, filesOf, readChunks, readSnapshot, WRITE_WAIT_MS } from './copyRead';
import type { DataLine } from './dataLine';
import { savePausedInputs } from './opRunner';

vi.mock('@/core/agent/agentLoopRunner', () => ({ findHandoffRunSessions: () => [], runAgentLoopDispatched: vi.fn() }));

/** A conversation as this computer reads it from a real server store. Only the worker is a stand-in. */
describe('reading a conversation of the server', () => {
  let cloud: Awaited<ReturnType<typeof openConversation>>;
  let served: ReturnType<typeof fileTransport>;
  let line: DataLine;
  let client: CloudClient;

  beforeEach(async () => {
    cloud = await openConversation();
    served = fileTransport(cloud.store, { router: cloud.router, registry: cloud.registry, events: cloud.events, name: 'Laptop' });
    line = { serverId: served.identity.serverId, deviceId: served.device.deviceId, dataEpoch: getSetting(cloud.store, 'dataEpoch')! };
    // `handoff.readCopy` serves the computer the conversation came from.
    cloud.store.db.prepare('UPDATE conversations SET origin_device_id = ? WHERE id = ?').run(line.deviceId, ID);
    useCloudTaskStore.setState({ messages: {} });
    client = new CloudClient({
      server: { serverId: line.serverId, serverEndpointId: served.identity.endpointId, serverName: 'Cloud', deviceId: line.deviceId },
      appVersion: '1', platform: 'darwin', onReset: () => {}, cursor: { load: () => null, save: () => {} },
      transport: operationDesk(line).transport(served.transport),
    });
    expect(await client.connect()).toBe('connected');
  });

  afterEach(async () => {
    client.close();
    await Promise.all(served.serving);
    await cloud.close();
    vi.restoreAllMocks();
  });

  const call = ((method, params, options) => client.call(method, params, options)) as CloudClient['call'];
  const writes = (runId: string | null) => cloud.store.db.prepare('UPDATE conversation_heads SET writing_run_id = ? WHERE conversation_id = ?').run(runId, ID);

  async function send(content: string): Promise<string> {
    const messageId = randomUUID();
    const digest = createHash('sha256').update(inputDigestSource(content, [])).digest('hex');
    await client.call('tasks.send', {
      conversationId: ID, message: content, clientRequestId: randomUUID(),
      record: { conversationId: ID, messageId, origin: [], source: 'user', hidden: false, digest, body: { content, timestamp: 5 }, attachments: [], fact: 'never' },
    });
    return messageId;
  }

  async function earlierCopy() {
    const json = await readChunks(offset => call('handoff.readCopy', { conversationId: ID, offset }));
    return JSON.parse(json!) as { 'messages.jsonl': string };
  }

  it('shows the same messages as the earlier copy, before a worker has saved the first and after', async () => {
    const messageId = await send('Check it');
    await vi.waitFor(() => expect(cloud.workers).toHaveLength(1));
    const snapshot = await readSnapshot(call, ID);
    if (snapshot === null || snapshot === 'gone') throw new Error('The conversation is in the cloud');
    const messagesOf = (files: { 'messages.jsonl': string }) => projectLedger({ ledgerText: files['messages.jsonl'] }).messages;
    expect(messagesOf(filesOf(snapshot, ID))).toMatchObject([{ id: messageId, content: 'Check it', runState: 'pending' }]);
    expect(messagesOf(filesOf(snapshot, ID))).toEqual(messagesOf(await earlierCopy()));
    expect(snapshot).toMatchObject({ run: messageId, hold: 'none', records: [{ messageId }], positions: [{ messageId, state: 'running' }] });

    cloud.workers[0].exit.resolve(1);
    // The server saves the message of the failed run, and a higher revision tells to read again.
    await vi.waitFor(async () => {
      const after = await readSnapshot(call, ID);
      if (after === null || after === 'gone') throw new Error('The conversation is in the cloud');
      expect(messagesOf(filesOf(after, ID))).toMatchObject([{ id: messageId, content: 'Check it', runState: 'failed' }]);
      expect(messagesOf(filesOf(after, ID))).toEqual(messagesOf(await earlierCopy()));
      expect(after.version.contentRevision).toBeGreaterThan(snapshot.version.contentRevision);
      expect(after).not.toHaveProperty('run');
    });
  });

  it('holds a message that waits on this computer once the server runs another one of the same origin', async () => {
    await savePausedInputs('here', { ...line, conversationId: ID }, [{ id: 'kept', text: 'Check it', timestamp: 5 }], 'move');
    onTestFinished(() => clearInputQueue('here'));
    const messageId = randomUUID();
    const digest = createHash('sha256').update(inputDigestSource('Check it', [])).digest('hex');
    await client.call('tasks.send', { conversationId: ID, message: 'Check it', clientRequestId: randomUUID(), record: {
      conversationId: ID, messageId, origin: [{ conversationId: ID, messageId: 'kept' }], source: 'user', hidden: false, digest,
      body: { content: 'Check it', timestamp: 5 }, attachments: [], fact: 'never',
    } });
    await vi.waitFor(() => expect(cloud.workers).toHaveLength(1));
    expect(getQueuedInputs('here')[0].mayHaveRun).toBeUndefined();
    await readSnapshot(call, ID);
    expect(getQueuedInputs('here')).toMatchObject([{ id: 'kept', mayHaveRun: true, ranIn: ID }]);
    expect(await invokeCloud('inputs.list', { localConversationId: 'here', messageIds: ['kept'] }))
      .toMatchObject([{ state: 'waiting', record: { fact: 'mayHaveRun', ranIn: ID } }]);
  });

  it('waits for a run that writes the files, and stops waiting once nobody wants the answer', async () => {
    await send('Check it');
    await vi.waitFor(() => expect(cloud.workers).toHaveLength(1));
    writes('run');
    const read = readSnapshot(call, ID);
    await new Promise(resolve => { setTimeout(resolve, WRITE_WAIT_MS / 2); });
    writes(null);
    expect(await read).toMatchObject({ hold: 'none' });

    writes('run');
    let wanted = true;
    const dropped = readSnapshot(call, ID, () => wanted);
    wanted = false;
    expect(await dropped).toBeNull();
  });

  it('tells that a conversation is gone when it was deleted, or a computer has it', async () => {
    expect(await readSnapshot(call, 'unknown')).toBe('gone');
    cloud.store.db.prepare("UPDATE conversations SET location = 'device', device_id = ? WHERE id = ?").run(line.deviceId, ID);
    expect(await readSnapshot(call, ID)).toBe('gone');
  });

  it('reads a conversation of several chunks, and again from its start when it expired midway', async () => {
    const path = `${cloud.store.dataDir}/conversations/${ID}/messages.jsonl`;
    writeFileSync(path, `${JSON.stringify({ id: 'long', role: 'user', content: '长'.repeat(INPUT_CHUNK_BYTES / 2), timestamp: 1 })}\n`);
    let expires = 1;
    const offsets: number[] = [];
    const flaky = (async (method: string, params: { offset: number }) => {
      offsets.push(params.offset);
      if (params.offset > 0 && expires > 0) {
        expires -= 1;
        throw new CloudRpcError(RpcErrorCode.snapshotExpired, 'Expired');
      }
      return client.call(method as 'conversations.snapshot', params as never);
    }) as unknown as CloudClient['call'];
    const snapshot = await readSnapshot(flaky, ID);
    if (snapshot === null || snapshot === 'gone') throw new Error('The conversation is in the cloud');
    expect(snapshot.files['messages.jsonl']).toBe(readFileSync(path, 'utf8'));
    expect(offsets).toEqual([0, INPUT_CHUNK_BYTES, 0, INPUT_CHUNK_BYTES]);

    expires = COPY_ATTEMPTS;
    await expect(readSnapshot(flaky, ID)).rejects.toThrow('kept changing');
  });
});

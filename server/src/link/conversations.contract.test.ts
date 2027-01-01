import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { it, expect } from 'vitest';
import fixture from '../../../protocol/fixtures/v1/conversations.read.response.json';
import empty from '../../../protocol/fixtures/v1/empty/conversations.read.response.json';
import { methods } from '@abu/protocol';
import { parseWorkerResult } from '@abu/protocol/worker';
import type { ToolExecutionMetadata } from '@/types';
import { createConversationRunMirror } from '../../../sidecar/src/conversationRunMirror';
import { beginOperation, markUncertain, pendingItems, resolveOutcome } from '../daemon/waits';
import type { DaemonChannel, DaemonParams } from '../worker/daemonChannel';
import { externalInputDigest } from '../worker/externalOps';
import { createEnvFetchTool } from '../worker/hosts/envFetch';
import { registerCoreMethods } from './coreMethods';
import { MethodRouter, SessionRegistry } from './session';
import { TransferRegistry } from './transfers';
import { testStore } from '../testing/fixtures';

it('keeps confirmation on the resolved tool use through the worker and repeated reads', async () => {
  const { store, clock, dispose } = testStore();
  try {
    const router = new MethodRouter();
    registerCoreMethods(router, { store, registry: new SessionRegistry(), transfers: new TransferRegistry(clock), gate: () => undefined });
    store.db.exec("INSERT INTO conversations(id,title,location,status,created_at,updated_at) VALUES ('c','Report','cloud','running',1,1)");
    store.db.exec("INSERT INTO runs(id,conversation_id,source,state) VALUES ('run','c','user','running')");
    const input = { url: 'https://example.org', method: 'POST' };
    const identity = { runId: 'run', conversationId: 'c', confirmedText: 'Confirmed' };
    const toolUseId = 'send';
    const op = beginOperation(store, { ...identity, toolUseId, toolName: 'http_fetch',
      userText: 'POST https://example.org', inputDigest: externalInputDigest(input) });
    if (op.kind !== 'execute') throw new Error('Expected a new operation');
    markUncertain(store, op.opId);
    resolveOutcome(store, { opId: op.opId, revision: pendingItems(store, 'run')[0].revision, choice: 'completed' });
    const request = async (method: string, params: DaemonParams<'ops.begin'>) => {
      if (method !== 'ops.begin') throw new Error(method);
      return parseWorkerResult(method, beginOperation(store, { ...identity, ...params }));
    };
    const tool = createEnvFetchTool({ request: request as DaemonChannel['request'] });
    let metadata: ToolExecutionMetadata | undefined;
    const result = await tool.execute(input, { toolCallId: toolUseId, reportMetadata: value => { metadata = value; } });
    const mirror = createConversationRunMirror('c', { conversation: {
      id: 'c', title: 'Report', createdAt: 1, updatedAt: 1, status: 'idle',
      messages: [{ id: 'm', role: 'assistant', content: '', timestamp: 1, toolCalls: [
        { id: 'read', name: 'read_file', input: { userConfirmed: true }, result: 'Confirmed' },
        { id: toolUseId, name: tool.name, input },
      ] }],
    } });
    mirror.applyChatDeltaWrite('updateToolCall', ['c', 'm', toolUseId, result, undefined, false, undefined, metadata]);
    const folder = join(store.dataDir, 'conversations', 'c');
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'messages.jsonl'), JSON.stringify(mirror.reader.getConversation('c')!.messages[0]) + '\n');
    const read = async () => methods['conversations.read'].result.parse(await router.get('conversations.read')!({ id: 'c', fromLine: 0, limit: 1 }, {} as never));
    const first = await read();
    expect(first.lines[0].toolCalls![0]).not.toHaveProperty('userConfirmed');
    expect(first.lines[0].toolCalls![1]).toMatchObject({ id: toolUseId, result: 'Confirmed', userConfirmed: true });
    expect(await read()).toEqual(first);
  } finally { dispose(); }
});

it('reads inclusive pages matching the shared response and bounds both tool previews', async () => {
  const { store, clock, dispose } = testStore();
  try {
    const router = new MethodRouter();
    registerCoreMethods(router, { store, registry: new SessionRegistry(), transfers: new TransferRegistry(clock), gate: () => undefined });
    store.db.exec("INSERT INTO conversations(id,title,location,status,created_at,updated_at) VALUES ('example','Example','cloud','finished',1,1)");
    const folder = join(store.dataDir, 'conversations', 'example');
    mkdirSync(folder, { recursive: true });
    const records: unknown[] = Array.from({ length: fixture.result.totalLines }, (_, index) => ({
      id: String(index), role: 'user', content: '', timestamp: index,
    }));
    records.splice(6, 2, ...fixture.result.lines);
    const call = { id: 'tool', name: 'read_file', input: {}, result: 'a'.repeat(70 * 1024) };
    const step = { id: 'step', toolCallId: call.id, detailBlocks: [{ type: 'result', content: call.result }] };
    records[8] = { id: '8', role: 'assistant', content: '', timestamp: 8, toolCalls: [call], toolCallsForContext: [call], executionSteps: [{ childSteps: [step] }] };
    writeFileSync(join(folder, 'messages.jsonl'), records.map(record => JSON.stringify(record)).join('\n'));
    const read = async (beforeLine: number, limit: number) => methods['conversations.read'].result.parse(
      await router.get('conversations.read')!({ id: 'example', beforeLine, limit }, {} as never),
    );
    expect(await read(8, 2)).toEqual(fixture.result);
    expect(await read(0, 2)).toEqual(empty.result);
    const { lines } = await read(9, 1);
    const preview = { ...call, result: 'a'.repeat(4096), truncated: true };
    expect(lines[0]).toMatchObject({ toolCalls: [preview], toolCallsForContext: [preview] });
    expect(lines[0].executionSteps).toMatchObject([{ childSteps: [{ detailBlocks: [{ content: preview.result, truncated: true }] }] }]);
  } finally { dispose(); }
});

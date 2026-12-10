import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { it, expect } from 'vitest';
import fixture from '../../../protocol/fixtures/v1/conversations.read.response.json';
import empty from '../../../protocol/fixtures/v1/empty/conversations.read.response.json';
import { methods } from '@abu/protocol';
import { registerCoreMethods } from './coreMethods';
import { MethodRouter, SessionRegistry } from './session';
import { TransferRegistry } from './transfers';
import { testStore } from '../testing/fixtures';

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

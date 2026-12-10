import { expect, it } from 'vitest';
import { methods } from '@abu/protocol';
import listed from '../../../protocol/fixtures/v1/conversations.list.response.json';
import estimated from '../../../protocol/fixtures/v1/uploads.estimate.response.json';
import type { CloudAction } from './bridge';
import { estimateUpload, type CloudTaskDeps } from './uploadPlan';
import { pendingWriteBacks } from './writeBack';

function deps(results: Record<string, unknown>, answers: Partial<Record<CloudAction, unknown>>) {
  const hostCalls: Array<{ action: CloudAction; request: Record<string, unknown> }> = [];
  const rpcCalls: Array<{ method: string; params: unknown }> = [];
  const value: CloudTaskDeps = {
    call: (async (method: string, params: unknown) => {
      rpcCalls.push({ method, params });
      return results[method];
    }) as CloudTaskDeps['call'],
    host: async <T,>(action: CloudAction, request: Record<string, unknown>) => {
      hostCalls.push({ action, request });
      return answers[action] as T;
    },
    serverId: 'server-1',
    deviceId: 'device-1',
    newRequestId: () => 'request-1',
  };
  return { value, hostCalls, rpcCalls };
}

it('finds the v1 conversations this computer has to write back', async () => {
  const result = methods['conversations.list'].result.parse(listed.result);
  expect(result.items.find((item) => item.status === 'queued')).toMatchObject({ queuePosition: 0 });
  expect(result.items.find((item) => item.status === 'waiting')).toMatchObject({ waitingFor: 'approval' });
  const { value } = deps({ 'conversations.list': result }, {});
  expect(await pendingWriteBacks(value)).toEqual([{ conversationId: 'conversation-1', root: '/Users/me/Reports' }]);
});

it('passes the v1 speed test offer to the main process and reports the v1 free space', async () => {
  const result = methods['uploads.estimate'].result.parse(estimated.result);
  const { value, hostCalls, rpcCalls } = deps({ 'uploads.estimate': result }, { 'upload.speed': null, 'upload.speedTest': { bytesPerSecond: 1000 } });
  expect(await estimateUpload(value)).toEqual({ freeBytes: estimated.result.freeBytes, capacityKind: 'disk', bytesPerSecond: 1000 });
  expect(rpcCalls).toEqual([{ method: 'uploads.estimate', params: { speedTest: true } }]);
  expect(hostCalls[1]).toEqual({ action: 'upload.speedTest', request: { serverId: 'server-1', header: estimated.result.speedTest } });
});

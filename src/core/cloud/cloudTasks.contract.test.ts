import { afterEach, expect, it } from 'vitest';
import { methods, RpcErrorCode } from '@abu/protocol';
import { getLanguageSetting, setLanguage } from '@/i18n';
import { useToastStore } from '@/stores/toastStore';
import listed from '../../../protocol/fixtures/v1/conversations.list.response.json';
import estimated from '../../../protocol/fixtures/v1/uploads.estimate.response.json';
import hello from '../../../protocol/fixtures/v1/session.hello.response.json';
import noModelError from '../../../protocol/fixtures/v1/failed/tasks.send.error.json';
import sendRequest from '../../../protocol/fixtures/v1/tasks.send.request.json';
import { showCloudNoModelConfigured, type CloudAction } from './bridge';
import { CloudClient } from './client';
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

const previousLocale = getLanguageSetting();
afterEach(() => {
  setLanguage(previousLocale);
  useToastStore.setState({ toasts: [] });
});

it.each([
  ['zh-CN', '电脑上还没有选择模型，先在电脑上选好模型再发送'],
  ['en-US', 'No model is selected on your computer. Select a model on your computer before sending.'],
] as const)('turns the v1 noModelConfigured error response into the localized prompt (%s)', async (locale, expected) => {
  setLanguage(locale);
  let next = Promise.withResolvers<string[]>();
  const client = new CloudClient({
    server: { deviceId: 'device-1', serverId: 'server-1', serverName: 'Cloud', serverEndpointId: 'endpoint-1' },
    appVersion: '1', platform: 'darwin', onReset: () => {}, cursor: { load: () => null, save: () => {} },
    onNoModelConfigured: showCloudNoModelConfigured,
    transport: { open: async () => ({
      read: () => next.promise,
      send: async (line: string) => {
        const { method, id } = JSON.parse(line);
        const reply = method === 'session.hello' ? { jsonrpc: '2.0', id, result: hello.result }
          : { ...noModelError, id };
        const waiting = next;
        queueMicrotask(() => { next = Promise.withResolvers<string[]>(); waiting.resolve([JSON.stringify(reply)]); });
      },
      close: () => {},
    }) },
  });
  try {
    await client.connect();
    await expect(client.call('tasks.send', sendRequest.params))
      .rejects.toMatchObject({ code: RpcErrorCode.noModelConfigured, message: expected });
    expect(useToastStore.getState().toasts.map(toast => toast.title)).toContain(expected);
  } finally {
    client.close();
  }
});

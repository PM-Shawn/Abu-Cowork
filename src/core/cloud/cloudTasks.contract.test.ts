import { afterEach, expect, it } from 'vitest';
import { methods, RpcErrorCode } from '@abu/protocol';
import { getLanguageSetting, setLanguage } from '@/i18n';
import { useToastStore } from '@/stores/toastStore';
import listed from '../../../protocol/fixtures/v1/conversations.list.response.json';
import applied from '../../../protocol/fixtures/v1/results.applied.request.json';
import changed from '../../../protocol/fixtures/v1/results.changes.response.json';
import gotten from '../../../protocol/fixtures/v1/results.get.response.json';
import sendAttachmentsRequest from '../../../protocol/fixtures/v1/attachments/tasks.send.request.json';
import sendResponse from '../../../protocol/fixtures/v1/tasks.send.response.json';
import estimated from '../../../protocol/fixtures/v1/uploads.estimate.response.json';
import beginRequest from '../../../protocol/fixtures/v1/uploads.begin.request.json';
import beginAttachmentsRequest from '../../../protocol/fixtures/v1/attachments/uploads.begin.request.json';
import noSpace from '../../../protocol/fixtures/v1/noSpace/uploads.begin.response.json';
import hello from '../../../protocol/fixtures/v1/session.hello.response.json';
import noModelError from '../../../protocol/fixtures/v1/failed/tasks.send.error.json';
import sendRequest from '../../../protocol/fixtures/v1/tasks.send.request.json';
import abortRequest from '../../../protocol/fixtures/v1/uploads.abort.request.json';
import abortResponse from '../../../protocol/fixtures/v1/uploads.abort.response.json';
import abortByBeginRequest from '../../../protocol/fixtures/v1/beginLost/uploads.abort.request.json';
import { showCloudNoModelConfigured, type CloudAction } from './bridge';
import { CloudClient } from './client';
import { checkSpace, estimateUpload, sendCloudFollowUpMessage, sendCloudTask, type CloudTaskDeps } from './uploadPlan';
import { uploadRecordSchema } from './uploadRecords';
import { pendingWriteBacks, writeBack } from './writeBack';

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
  const { value } = deps({ 'conversations.list': result }, { 'writeBack.folder': null });
  expect(await pendingWriteBacks(value)).toEqual([{ conversationId: 'conversation-1', root: '/Users/me/Reports' }]);
});

it('writes the v1 results back and sends the v1 receipt naming their revision', async () => {
  const listedResults = methods['results.changes'].result.parse(changed.result);
  const offer = methods['results.get'].result.parse(gotten.result);
  const base = (path: string) => listedResults.changes.find((change) => change.path === path && change.kind !== 'created') as { baseSha256: string };
  const { value, hostCalls, rpcCalls } = deps({ 'results.changes': listedResults, 'results.get': offer, 'results.applied': { ok: true } }, {
    'writeBack.list': [],
    'writeBack.inspect': { rootExists: true, rootIdentity: { device: '1', inode: '2' }, files: {
      'report.md': { kind: 'absent' }, 'links/current.txt': { kind: 'absent' },
      'notes.txt': { kind: 'file', sha256: 'f'.repeat(64), size: 3, mode: 0o644 },
      'old.txt': { kind: 'file', sha256: base('old.txt').baseSha256, size: 0, mode: 0o644 },
    } },
    'writeBack.place': { placed: true, path: 'notes（云端）.txt' },
    'writeBack.link': { placed: true, path: 'links/current.txt' },
    'writeBack.remove': { removed: true },
  });
  const writeBackDeps = {
    ...value, newRequestId: () => applied.params.clientRequestId,
    recorder: { conversationOf: (conversationId: string) => conversationId, begin: async () => {}, capture: async () => {}, end: async () => {} },
    join: (root: string, path: string) => `${root}/${path}`,
  };
  await writeBack(writeBackDeps, applied.params.conversationId, '/Users/me/Reports');

  expect(hostCalls.find((call) => call.action === 'writeBack.download')?.request.header).toEqual({ transferId: 'transfer-3', kind: 'writeBack', offset: 0 });
  const receipt = rpcCalls.find((call) => call.method === 'results.applied')?.params;
  expect(methods['results.applied'].params.parse(receipt)).toMatchObject({ conversationId: applied.params.conversationId, revision: changed.result.revision });
});

it('keeps the v1 upload as having no space and sends nothing when the server answers noSpace', async () => {
  const answer = methods['uploads.begin'].result.parse(noSpace.result);
  const files = methods['uploads.begin'].params.parse(beginRequest.params).files;
  const prepared = uploadRecordSchema.parse({
    kind: 'upload', clientRequestId: beginRequest.params.clientRequestId, serverId: 'server-1',
    scan: { root: '/Users/me/Reports', identity: { device: '1', inode: '2' }, files: files.map((file) => ({ ...file, localPath: `/Users/me/Reports/${file.path}` })), totalBytes: 3, excluded: [] },
    task: { message: 'Summarise the notes', permissionMode: 'standard', model: { providerId: 'provider-1', modelId: 'model-1' } },
    commitRequestId: '00000000-0000-4000-8000-000000000202', createRequestId: '00000000-0000-4000-8000-000000000203',
    putRequestIds: {}, uploadId: null, confirmed: [], state: 'uploading',
  });
  const { value, hostCalls, rpcCalls } = deps({ 'uploads.begin': answer }, {});
  value.host = async <T,>(action: CloudAction, request: Record<string, unknown>) => {
    hostCalls.push({ action, request });
    return { ...prepared, ...(request.patch as object) } as T;
  };
  expect(await sendCloudTask(value, prepared)).toEqual({ status: 'noSpace', neededBytes: noSpace.result.neededBytes, freeBytes: 0 });
  expect(hostCalls).toEqual([{ action: 'upload.update', request: { serverId: 'server-1', clientRequestId: prepared.clientRequestId,
    patch: { state: 'noSpace', space: { neededBytes: noSpace.result.neededBytes, freeBytes: 0 } } } }]);
  expect(rpcCalls.map((call) => call.method)).toEqual(['uploads.begin']);
  // The computer's own check before sending comes to the same number.
  expect(checkSpace(prepared.scan!.files, new Set(), 0)).toEqual({ fits: false, neededBytes: noSpace.result.neededBytes, freeBytes: 0 });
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

it('uploads v1 follow-up attachments to the conversation and sends the shared tasks.send request', async () => {
  const beginParams = methods['uploads.begin'].params.parse(beginAttachmentsRequest.params);
  const sendParams = methods['tasks.send'].params.parse(sendAttachmentsRequest.params);
  const task = { message: sendParams.message, permissionMode: 'standard' as const, model: { providerId: 'provider-1', modelId: 'model-1' } };
  const prepared = uploadRecordSchema.parse({
    kind: 'upload',
    clientRequestId: beginParams.clientRequestId,
    serverId: 'server-1',
    scan: null,
    attachments: {
      root: '/app/cloud-attachments/req',
      identity: { device: '1', inode: '2' },
      files: beginParams.files.map((file) => ({ ...file, localPath: file.path })),
      totalBytes: 3,
      excluded: [],
    },
    attachmentConversationId: sendParams.conversationId,
    task,
    commitRequestId: '00000000-0000-4000-8000-000000000202',
    createRequestId: '00000000-0000-4000-8000-000000000203',
    putRequestIds: {},
    uploadId: null,
    confirmed: [],
    state: 'uploading',
  });
  let current = prepared;
  const { value, rpcCalls } = deps({
    'uploads.begin': { uploadId: 'upload-att-1', missing: [], freeBytes: estimated.result.freeBytes, capacityKind: 'disk' },
    'uploads.commit': { workspaceId: 'ws-1' },
    'tasks.send': sendResponse.result,
  }, {});
  value.host = async <T,>(action: CloudAction, request: Record<string, unknown>) => {
    if (action === 'upload.prepare') return prepared as T;
    if (action === 'upload.update') {
      current = { ...current, ...(request.patch as object) };
      return current as T;
    }
    if (action === 'upload.forget') return null as T;
    throw new Error(`unexpected host action ${action}`);
  };

  const outcome = await sendCloudFollowUpMessage(value, {
    conversationId: sendParams.conversationId,
    messageId: sendParams.clientRequestId,
    message: sendParams.message,
    attachments: ['/Users/me/photo.png'],
    task,
  });
  expect(outcome).toEqual({ status: 'sent' });
  expect(methods['uploads.begin'].params.parse(rpcCalls[0]!.params)).toEqual(beginParams);
  expect(methods['tasks.send'].params.parse(rpcCalls[2]!.params)).toEqual(sendParams);
});

it('stops without sending tasks.send when uploads.begin answers noSpace for follow-up attachments', async () => {
  const beginParams = methods['uploads.begin'].params.parse(beginAttachmentsRequest.params);
  const sendParams = methods['tasks.send'].params.parse(sendAttachmentsRequest.params);
  const task = { message: sendParams.message, permissionMode: 'standard' as const, model: { providerId: 'provider-1', modelId: 'model-1' } };
  const prepared = uploadRecordSchema.parse({
    kind: 'upload',
    clientRequestId: beginParams.clientRequestId,
    serverId: 'server-1',
    scan: null,
    attachments: {
      root: '/app/cloud-attachments/req',
      identity: { device: '1', inode: '2' },
      files: beginParams.files.map((file) => ({ ...file, localPath: file.path })),
      totalBytes: 3,
      excluded: [],
    },
    attachmentConversationId: sendParams.conversationId,
    task,
    commitRequestId: '00000000-0000-4000-8000-000000000202',
    createRequestId: '00000000-0000-4000-8000-000000000203',
    putRequestIds: {},
    uploadId: null,
    confirmed: [],
    state: 'uploading',
  });
  const { value, hostCalls, rpcCalls } = deps({ 'uploads.begin': methods['uploads.begin'].result.parse(noSpace.result) }, {});
  value.host = async <T,>(action: CloudAction, request: Record<string, unknown>) => {
    hostCalls.push({ action, request });
    if (action === 'upload.prepare') return prepared as T;
    if (action === 'upload.update') return { ...prepared, ...(request.patch as object) } as T;
    if (action === 'upload.list') return [prepared] as T;
    if (action === 'upload.forget') return null as T;
    throw new Error(`unexpected host action ${action}`);
  };

  const outcome = await sendCloudFollowUpMessage(value, {
    conversationId: sendParams.conversationId,
    messageId: sendParams.clientRequestId,
    message: sendParams.message,
    attachments: ['/Users/me/photo.png'],
    task,
  });
  expect(outcome).toEqual({ status: 'noSpace', neededBytes: noSpace.result.neededBytes, freeBytes: 0 });
  expect(rpcCalls.map((call) => call.method)).toEqual(['uploads.begin']);
  expect(hostCalls.map((call) => call.action)).toEqual(['upload.prepare', 'upload.update', 'upload.forget']);
});

it('gives up v1 follow-up attachments that did not finish with the shared uploads.abort request', async () => {
  const beginParams = methods['uploads.begin'].params.parse(beginAttachmentsRequest.params);
  const sendParams = methods['tasks.send'].params.parse(sendAttachmentsRequest.params);
  const abortParams = methods['uploads.abort'].params.parse(abortRequest.params);
  const task = { message: sendParams.message, permissionMode: 'standard' as const, model: { providerId: 'provider-1', modelId: 'model-1' } };
  let current = uploadRecordSchema.parse({
    kind: 'upload', clientRequestId: beginParams.clientRequestId, serverId: 'server-1', scan: null,
    attachments: { root: '/app/cloud-attachments/req', identity: { device: '1', inode: '2' },
      files: beginParams.files.map((file) => ({ ...file, localPath: file.path })), totalBytes: 3, excluded: [] },
    attachmentConversationId: sendParams.conversationId, task,
    commitRequestId: '00000000-0000-4000-8000-000000000202', createRequestId: '00000000-0000-4000-8000-000000000203',
    putRequestIds: {}, uploadId: null, confirmed: [], state: 'uploading',
  });
  const { value, rpcCalls } = deps({
    'uploads.begin': { uploadId: abortParams.uploadId, missing: [beginParams.files[0]!.sha256], freeBytes: estimated.result.freeBytes, capacityKind: 'disk' },
    'uploads.put': { transferId: 'transfer-1', kind: 'upload', offset: 0 },
    'uploads.abort': methods['uploads.abort'].result.parse(abortResponse.result),
  }, {});
  value.newRequestId = () => abortParams.clientRequestId;
  value.host = async <T,>(action: CloudAction, request: Record<string, unknown>) => {
    if (action === 'upload.prepare') return current as T;
    if (action === 'upload.update') {
      current = { ...current, ...(request.patch as object) };
      return current as T;
    }
    if (action === 'upload.chunk') return { ok: false, reason: 'digestMismatch' } as T;
    if (action === 'upload.list') return [current] as T;
    if (action === 'upload.forget') return null as T;
    throw new Error(`unexpected host action ${action}`);
  };

  await expect(sendCloudFollowUpMessage(value, {
    conversationId: sendParams.conversationId, messageId: sendParams.clientRequestId, message: sendParams.message,
    attachments: ['/Users/me/photo.png'], task,
  })).rejects.toThrow('digestMismatch');
  expect(methods['uploads.abort'].params.parse(rpcCalls.at(-1)!.params)).toEqual(abortParams);
});

it('gives up v1 follow-up attachments whose uploads.begin got no answer with the shared uploads.abort request by the request that began them', async () => {
  const beginParams = methods['uploads.begin'].params.parse(beginAttachmentsRequest.params);
  const sendParams = methods['tasks.send'].params.parse(sendAttachmentsRequest.params);
  const abortParams = methods['uploads.abort'].params.parse(abortByBeginRequest.params);
  const task = { message: sendParams.message, permissionMode: 'standard' as const, model: { providerId: 'provider-1', modelId: 'model-1' } };
  if (!('beginRequestId' in abortParams)) throw new Error('Expected the request that began the upload');
  const current = uploadRecordSchema.parse({
    kind: 'upload', clientRequestId: abortParams.beginRequestId, serverId: 'server-1', scan: null,
    attachments: { root: '/app/cloud-attachments/req', identity: { device: '1', inode: '2' },
      files: beginParams.files.map((file) => ({ ...file, localPath: file.path })), totalBytes: 3, excluded: [] },
    attachmentConversationId: sendParams.conversationId, task,
    commitRequestId: '00000000-0000-4000-8000-000000000202', createRequestId: '00000000-0000-4000-8000-000000000203',
    putRequestIds: {}, uploadId: null, confirmed: [], state: 'uploading',
  });
  const { value, rpcCalls } = deps({ 'uploads.abort': methods['uploads.abort'].result.parse(abortResponse.result) }, {});
  const answered = value.call;
  value.call = (async (method: string, params: unknown) => {
    if (method === 'uploads.begin') {
      rpcCalls.push({ method, params });
      throw new Error('The answer did not arrive');
    }
    return answered(method as never, params as never);
  }) as CloudTaskDeps['call'];
  value.newRequestId = () => abortParams.clientRequestId;
  value.host = async <T,>(action: CloudAction) => {
    if (action === 'upload.prepare' || action === 'upload.update') return current as T;
    if (action === 'upload.list') return [current] as T;
    if (action === 'upload.forget') return null as T;
    throw new Error(`unexpected host action ${action}`);
  };

  await expect(sendCloudFollowUpMessage(value, {
    conversationId: sendParams.conversationId, messageId: sendParams.clientRequestId, message: sendParams.message,
    attachments: ['/Users/me/photo.png'], task,
  })).rejects.toThrow('The answer did not arrive');
  expect(rpcCalls.map((call) => call.method)).toEqual(['uploads.begin', 'uploads.abort']);
  expect(methods['uploads.abort'].params.parse(rpcCalls[1]!.params)).toEqual(abortParams);
});

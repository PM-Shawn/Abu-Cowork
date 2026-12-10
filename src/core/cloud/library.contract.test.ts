// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';
import { methods } from '@abu/protocol';
import response from '../../../protocol/fixtures/v1/library.files.put.response.json';
import request from '../../../protocol/fixtures/v1/library.files.put.request.json';
import { cloudConnection } from './connection';
import { uploadLibraryFile } from './migrationManifest';

it('passes the v1 server resume offset into the desktop bulk request', async () => {
  const server = { serverId: 'server', serverEndpointId: 'endpoint', serverName: 'Cloud', deviceId: 'desktop' };
  const header = methods['library.files.put'].result.parse(response.result);
  const cloud = vi.fn(async () => ({ ok: true, value: { ok: true } }));
  vi.stubGlobal('__ABU_SHELL__', { cloud });
  vi.spyOn(cloudConnection, 'getSnapshot').mockReturnValue({ server, status: 'connected', revision: 1 });
  vi.spyOn(cloudConnection, 'connectionClock').mockReturnValue({
    correction: 0, hello: { dataEpoch: 'epoch' } as NonNullable<ReturnType<typeof cloudConnection.connectionClock>>['hello'],
  });
  vi.spyOn(cloudConnection, 'call').mockResolvedValue(header);
  try {
    await expect(uploadLibraryFile(cloudConnection, request.params)).resolves.toBe(header.transferId);
    expect(cloud).toHaveBeenCalledWith('bulk.upload', { path: request.params.path, header });
  } finally {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    localStorage.clear();
  }
});

// @vitest-environment happy-dom
import { createElement } from 'react';
import { act, cleanup, render } from '@testing-library/react';
import { methods } from '@abu/protocol';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import ToasterMount from '@/components/common/ToasterMount';
import { DesignSystemProvider } from '@/components/ds/provider';
import { MAX_VISIBLE_TOASTS, useToastStore } from '@/stores/toastStore';
import { scriptedCloudServer } from '@/test/scriptedCloudServer';
import changes from '../../../protocol/fixtures/v1/backup.changes.list.response.json';
import seenRequest from '../../../protocol/fixtures/v1/backup.changes.seen.request.json';
import seenResponse from '../../../protocol/fixtures/v1/backup.changes.seen.response.json';
import devices from '../../../protocol/fixtures/v1/devices.list.response.json';
import rolledBack from '../../../protocol/fixtures/v1/update.status.event.json';
import status from '../../../protocol/fixtures/v1/update.status.response.json';
import { observeManagementNotices } from './managementNotices';

// The desktop reads the v1 samples the server writes for the management notices, and writes the
// sample it sends.

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  localStorage.clear();
  useToastStore.setState({ toasts: [], places: MAX_VISIBLE_TOASTS });
  render(createElement(DesignSystemProvider, null, createElement(ToasterMount)));
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it('tells the v1 backup setting changes and the v1 rollback event, and marks the changes as told with the v1 request', async () => {
  const self = devices.result.items[0];
  const server = scriptedCloudServer({
    'update.status': () => status.result,
    'backup.changes.list': () => changes.result,
    'backup.changes.seen': () => seenResponse.result,
    'devices.list': () => devices.result,
  }, { deviceId: self.deviceId });
  const connection = server.connection();
  observeManagementNotices(connection);
  await act(async () => {
    await connection.start();
    await vi.advanceTimersByTimeAsync(0);
  });
  const seen = server.calls.filter(([method]) => method === 'backup.changes.seen').map(([, params]) => params);
  expect(seen.map((params) => methods['backup.changes.seen'].params.parse(params)))
    .toEqual([{ ...seenRequest.params, clientRequestId: expect.any(String) }]);
  expect(useToastStore.getState().toasts.map((toast) => toast.title).sort()).toEqual([
    'Automatic backups are now saved to "Home computer".',
    'The backup password was changed on "Home computer". Later backups use the new password; backups saved before still use the previous password.',
  ]);

  // The v1 status has no rollback; the v1 event does, and this computer paired before it.
  expect(self.rollbackAtPairing).toBeLessThan(rolledBack.params.payload.lastRollback.seq);
  await act(async () => {
    server.emit(rolledBack.params.type, rolledBack.params.payload, rolledBack.params.seq);
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(useToastStore.getState().toasts.map((toast) => toast.title))
    .toContain('The new version could not start. The previous version has been restored.');
});

import { RpcErrorCode } from '@abu/protocol';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getI18n } from '@/i18n';
import { useCloudTaskStore } from '@/stores/cloudTaskStore';
import { useToastStore } from '@/stores/toastStore';
import { LINE, newOperation, uuid } from '@/test/cloudOperations';
import { CloudRpcError } from './client';
import { openedOperation } from './operations';
import { showStoppedRequests } from './stoppedRequests';

const round = vi.hoisted(() => ({ stops: new Map<string, unknown>(), retry: vi.fn() }));
vi.mock('./operationRounds', async original => ({
  ...await original<typeof import('./operationRounds')>(),
  currentRound: () => ({ stopOf: (opId: string) => round.stops.get(opId), retry: round.retry }),
}));

describe('a request that went no further', () => {
  const t = getI18n();
  const stop = openedOperation(newOperation('stopTask', 1), 1, uuid(50));
  const message = openedOperation(newOperation('followUp', 2, {
    local: { conversationId: 'here', content: 'Words', timestamp: 1, text: 'Words', imagePaths: [], filePaths: [], folderPath: null },
  }), 2, uuid(51));
  const notices = () => useToastStore.getState().toasts;

  beforeEach(() => {
    round.stops.clear();
    round.retry.mockReset();
    showStoppedRequests([]);
    useToastStore.setState({ toasts: [] });
    useCloudTaskStore.setState({ conversations: {} });
  });

  it('is told once, by the name of its conversation, and the notice leaves when the request goes on', () => {
    const connection = { status: 'connected' as const, server: { serverId: LINE.serverId, deviceId: LINE.deviceId, serverName: 'Office', serverEndpointId: 'endpoint' }, revision: 1 };
    useCloudTaskStore.getState().setConversations([{
      id: 'notes', title: 'Notes', location: 'cloud', locationCurrent: true, status: 'running', updatedAt: 1, contentRevision: 1, workspaceKind: 'upload',
    }], connection as never, [], LINE.dataEpoch);
    showStoppedRequests([stop]);
    expect(notices()).toEqual([]);

    round.stops.set(stop.opId, new Error('internal words'));
    showStoppedRequests([stop]);
    showStoppedRequests([stop]);
    expect(notices()).toMatchObject([{ type: 'error', title: t.cloud.requestStopped, duration: 0 }]);
    expect(notices()[0].message).toContain('Notes');
    expect(notices()[0].message).toContain(t.cloud.failedUnexpected);
    expect(notices()[0].message).not.toContain('internal words');

    notices()[0].actions![0].onClick();
    expect(round.retry).toHaveBeenCalledWith(stop.opId);
    round.stops.clear();
    showStoppedRequests([stop]);
    expect(notices()).toEqual([]);
  });

  it('is told again when it fails again', () => {
    for (let time = 0; time < 2; time += 1) {
      round.stops.set(stop.opId, new CloudRpcError(RpcErrorCode.requestConflict, 'Refused'));
      showStoppedRequests([stop]);
      expect(notices()).toHaveLength(1);
      round.stops.clear();
      showStoppedRequests([]);
      expect(notices()).toEqual([]);
    }
  });

  it('gives no notice of a message, which shows its own state', () => {
    round.stops.set(message.opId, new Error('failed'));
    showStoppedRequests([message]);
    expect(notices()).toEqual([]);
  });
});

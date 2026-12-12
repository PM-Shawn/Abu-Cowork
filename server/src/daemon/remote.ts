import { RpcErrorCode } from '@abu/protocol';
import type { MethodRouter, SessionRegistry } from '../link/session';
import { RpcFailure } from '../link/rpcFailure';
import type { Store } from '../store/store';
import { rejectReservedConversationId } from './workspaces';

export function registerRemoteMethods(router: MethodRouter, store: Store, sessions: SessionRegistry): void {
  function desktop(deviceId: string) {
    const session = sessions.remoteSession(deviceId);
    if (!session) throw new RpcFailure(RpcErrorCode.invalidParams, 'The original computer is offline or remote control is disabled');
    return session;
  }
  function owner(id: string) {
    rejectReservedConversationId(id);
    const row = store.db.prepare("SELECT device_id FROM conversations WHERE id=? AND location='device' AND deleted_at IS NULL").get(id);
    if (!row) throw new RpcFailure(RpcErrorCode.notFound, 'Conversation is unavailable');
    return desktop(String(row.device_id));
  }
  router.registerForward('remote.task.create', params => desktop(params.origin.deviceId).requestDevice('remote.task.create', params));
  router.registerForward('remote.task.send', params => owner(params.conversationId).requestDevice('remote.task.send', params));
  router.registerForward('remote.task.stop', params => owner(params.conversationId).requestDevice('remote.task.stop', params));
  router.registerForward('remote.approval.decide', params => owner(params.conversationId).requestDevice('remote.approval.decide', params));
  router.registerForward('remote.handoff', params => owner(params.conversationId).requestDevice('remote.handoff', params));
}

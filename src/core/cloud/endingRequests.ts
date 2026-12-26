/** The records that end something of a cloud conversation: they take a message or a move back, or delete the conversation. */
import type { DataLine } from './dataLine';
import { messageOf, SOURCE_KINDS, type NewOperation, type Operation } from './operations';

/** Asks the server to give the message of `op` back. */
export const revokeFor = (op: Operation, mode: 'ifNotCommitted' | 'always', then: NonNullable<NewOperation['then']>): NewOperation => ({
  opId: crypto.randomUUID(), kind: 'revoke', line: op.line, method: 'inputs.revoke', targetOpId: op.opId, then,
  params: {
    conversationId: op.subject, messageId: messageOf(op)!, sourceKind: SOURCE_KINDS[op.kind]!, sourceRequestId: op.params.clientRequestId,
    mode, clientRequestId: crypto.randomUUID(),
  },
});

/** Takes the move `op` between this computer and the cloud back. */
export const revokeOfMove = (op: Operation): NewOperation => ({
  opId: crypto.randomUUID(), kind: 'revoke', line: op.line, targetOpId: op.opId, then: 'none',
  method: op.kind === 'toCloud' ? 'handoff.toCloud.revoke' : 'handoff.toDevice.revoke',
  params: { conversationId: op.subject, targetRequestId: String(op.params.clientRequestId), clientRequestId: crypto.randomUUID() },
});

/** The person had the server's conversation deleted. */
export const deletionOf = (conversationId: string, { serverId, deviceId, dataEpoch }: DataLine): NewOperation => ({
  opId: crypto.randomUUID(), kind: 'deleteConversation', line: { serverId, deviceId, dataEpoch }, method: 'conversations.delete',
  params: { id: conversationId, expectNow: true, clientRequestId: crypto.randomUUID() },
});

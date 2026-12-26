import type { ConversationNow } from '@abu/protocol';
import type { ConversationMeta } from '@/core/session/conversationStorage';
import { linkedCloudId, type useCloudTaskStore } from '@/stores/cloudTaskStore';
import type { PairedServer } from './client';
import type { CloudSnapshot } from './connection';
import { sameLine } from './dataLine';
import type { HandoffState, useHandoffStore } from './handoffStore';

type HandoffRecords = ReturnType<typeof useHandoffStore.getState>;
type CloudTaskRecords = ReturnType<typeof useCloudTaskStore.getState>;

/**
 * Whether no computer writes the conversation and the server only knows its place from a restored
 * backup, or from a computer that was removed: the first computer that asks takes it.
 */
export const nobodyWrites = ({ writer, fromBackup }: Pick<ConversationNow, 'writer' | 'fromBackup'>): boolean =>
  fromBackup || writer === 'stale' || writer === 'callerStale';

export interface ConversationPlaceInput {
  /** The connection's state, and the server this computer is paired with by its two ids. */
  snapshot: Pick<CloudSnapshot, 'status' | 'dataEpoch'> & { server: Pick<PairedServer, 'serverId' | 'deviceId'> | null };
  /** The conversation's entry in the index of this computer; undefined while it is not listed. */
  entry: Pick<ConversationMeta, 'readOnly' | 'importedFrom'> | undefined;
  handoff: Pick<HandoffRecords, 'conversations' | 'moveBacks' | 'handOvers' | 'sent' | 'serverConversations'>;
  cloudTasks: Pick<CloudTaskRecords, 'links' | 'sends' | 'uploadRequests' | 'conversations' | 'copies' | 'deletions'>;
}

export interface ConversationPlace {
  /** Where the conversation runs: the location tag beside its title. */
  location: 'device' | 'cloud';
  /** The move the conversation menu offers: 「交给云端继续」, 「移回这台电脑」 or 「取回到这台电脑」; null offers none. */
  move: 'toCloud' | 'toDevice' | 'takeBack' | null;
  /** Whether the offered move can be chosen now: a move under way holds it. */
  moveAvailable: boolean;
  /** The move that waits for the step in progress to finish, which the user can cancel. */
  waiting: 'toCloud' | 'toDevice' | null;
  /** The user has cancelled that move, and the server has not answered yet. */
  cancelling: boolean;
  /** Whether the folder of the conversation is being uploaded for its move to the cloud. */
  uploading: boolean;
}

const MOVING_TO_CLOUD: ReadonlySet<HandoffState> = new Set(['waitingForCloudBoundary', 'uploading', 'checkingLocation']);
const MOVING_TO_DEVICE: ReadonlySet<HandoffState> = new Set(['waitingForDeviceBoundary', 'writingBack', 'needsFolder']);

/**
 * Where the conversation `id` of this computer is, and the move its menu offers. The phase of a
 * move this session made is the newest word; then a cloud task still being sent; then the
 * server's list; then what this computer recorded of moves to the paired server.
 */
export function conversationPlace(id: string, { snapshot, entry, handoff, cloudTasks }: ConversationPlaceInput): ConversationPlace {
  const server = snapshot.server;
  const phase = handoff.conversations[id];
  const location = placeOf(id, phase, server?.serverId, server?.deviceId, handoff, cloudTasks);
  const sending = location === 'cloud' && !linkedCloudId(cloudTasks.links, id, server?.serverId)
    && Boolean(cloudTasks.sends[id] || cloudTasks.uploadRequests[id]);
  const movable = snapshot.status === 'connected' && server !== null && entry !== undefined && !entry.importedFrom && !sending;
  let move: ConversationPlace['move'] = null;
  let moveAvailable = false;
  if (takesBack(id, { snapshot, entry, handoff, cloudTasks }) && !sending) {
    move = 'takeBack';
    moveAvailable = !handoff.moveBacks[id] && !cloudTasks.deletions[serverIdOf(id, server?.serverId, handoff, cloudTasks)];
  } else if (movable && location === 'device') {
    const moving = (phase !== undefined && MOVING_TO_CLOUD.has(phase)) || handoff.handOvers[id] !== undefined;
    // A read-only copy that is no move under way cannot be sent: its record is another computer's.
    if (moving || !entry.readOnly) {
      move = 'toCloud';
      moveAvailable = !moving;
    }
  } else if (movable && location === 'cloud') {
    move = 'toDevice';
    moveAvailable = !(phase !== undefined && MOVING_TO_DEVICE.has(phase)) && !handoff.moveBacks[id]
      && !cloudTasks.deletions[serverIdOf(id, server.serverId, handoff, cloudTasks)];
  }
  return {
    location,
    move,
    moveAvailable,
    waiting: phase === 'waitingForCloudBoundary' ? 'toCloud' : phase === 'waitingForDeviceBoundary' ? 'toDevice' : null,
    cancelling: phase === 'waitingForDeviceBoundary' && handoff.moveBacks[id]?.cancelling === true,
    uploading: phase === 'uploading',
  };
}

/**
 * The id the server knows the conversation `id` of this computer by while the conversation is in
 * the cloud, where its messages go (`tasks.send`) and whose run state it shows: the cloud task it
 * sent to the paired server, else a move of it to the paired server that the server accepted and
 * no move back has ended.
 */
export function cloudConversationOf(id: string, { snapshot, handoff, cloudTasks }: {
  snapshot: Pick<ConversationPlaceInput['snapshot'], 'server'>;
  handoff: Pick<HandoffRecords, 'conversations' | 'sent' | 'serverConversations'>;
  cloudTasks: Pick<CloudTaskRecords, 'links'>;
}): string | undefined {
  const server = snapshot.server;
  const linked = linkedCloudId(cloudTasks.links, id, server?.serverId);
  if (linked) return linked;
  const phase = handoff.conversations[id];
  if (!server || (phase !== undefined && phase !== 'cloud' && !MOVING_TO_DEVICE.has(phase))) return undefined;
  const sent = handoff.sent[id];
  if (sent?.serverId !== server.serverId || sent.deviceId !== server.deviceId) return undefined;
  const named = handoff.serverConversations[id];
  return named?.serverId === server.serverId ? named.conversationId : id;
}

/** The id the paired server knows the conversation `id` of this computer by, wherever it is. */
export function serverIdOf(
  id: string, serverId: string | undefined, handoff: Pick<HandoffRecords, 'serverConversations'>, cloudTasks: Pick<CloudTaskRecords, 'links'>,
): string {
  const named = handoff.serverConversations[id];
  return named !== undefined && named.serverId === serverId ? named.conversationId : linkedCloudId(cloudTasks.links, id, serverId) ?? id;
}

/** Whether the person can take the conversation back: the copy read under the present data says that nobody writes it. */
function takesBack(id: string, { snapshot: { status, server, dataEpoch }, entry, handoff, cloudTasks }: ConversationPlaceInput): boolean {
  if (status !== 'connected' || !server || dataEpoch === undefined || (entry && (!entry.readOnly || entry.importedFrom))) return false;
  const copy = cloudTasks.copies[serverIdOf(id, server.serverId, handoff, cloudTasks)];
  return copy !== undefined && sameLine(copy.line, { serverId: server.serverId, deviceId: server.deviceId, dataEpoch }) && nobodyWrites(copy.now);
}

function placeOf(
  id: string,
  phase: HandoffState | undefined,
  serverId: string | undefined,
  deviceId: string | undefined,
  handoff: ConversationPlaceInput['handoff'],
  cloudTasks: ConversationPlaceInput['cloudTasks'],
): ConversationPlace['location'] {
  if (phase === 'cloud' || (phase !== undefined && MOVING_TO_DEVICE.has(phase))) return 'cloud';
  if (phase !== undefined) return 'device';
  // The cloud task the conversation shows on the paired server.
  const linked = linkedCloudId(cloudTasks.links, id, serverId);
  if (!linked && (cloudTasks.sends[id] || cloudTasks.uploadRequests[id])) return 'cloud';
  if (serverId === undefined) return 'device';
  const listed = cloudTasks.conversations[serverIdOf(id, serverId, handoff, cloudTasks)];
  if (listed) return listed.location === 'cloud' ? 'cloud' : 'device';
  if (linked) return 'cloud';
  const sent = handoff.sent[id];
  return sent?.serverId === serverId && sent.deviceId === deviceId ? 'cloud' : 'device';
}

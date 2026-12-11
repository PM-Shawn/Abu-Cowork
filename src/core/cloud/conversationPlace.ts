import type { ConversationMeta } from '@/core/session/conversationStorage';
import type { useCloudTaskStore } from '@/stores/cloudTaskStore';
import type { CloudSnapshot } from './connection';
import type { HandoffState, useHandoffStore } from './handoffStore';

type HandoffRecords = ReturnType<typeof useHandoffStore.getState>;
type CloudTaskRecords = ReturnType<typeof useCloudTaskStore.getState>;

export interface ConversationPlaceInput {
  snapshot: Pick<CloudSnapshot, 'status' | 'server'>;
  /** The conversation's entry in the index of this computer; undefined while it is not listed. */
  entry: Pick<ConversationMeta, 'readOnly' | 'importedFrom'> | undefined;
  handoff: Pick<HandoffRecords, 'conversations' | 'outgoing' | 'incoming' | 'installed' | 'sent' | 'serverConversations'>;
  cloudTasks: Pick<CloudTaskRecords, 'links' | 'sends' | 'uploadRequests' | 'conversations'>;
}

export interface ConversationPlace {
  /** Where the conversation runs: the location tag beside its title. */
  location: 'device' | 'cloud';
  /** The move the conversation menu offers: 「交给云端继续」 or 「移回这台电脑」; null offers none. */
  move: 'toCloud' | 'toDevice' | null;
  /** Whether the offered move can be chosen now: a move under way holds it. */
  moveAvailable: boolean;
  /** The move that waits for the step in progress to finish, which the user can cancel. */
  waiting: 'toCloud' | 'toDevice' | null;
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
  const sending = location === 'cloud' && !cloudTasks.links[id] && Boolean(cloudTasks.sends[id] || cloudTasks.uploadRequests[id]);
  const movable = snapshot.status === 'connected' && server !== null && entry !== undefined && !entry.importedFrom && !sending;
  let move: ConversationPlace['move'] = null;
  let moveAvailable = false;
  if (movable && location === 'device') {
    const moving = (phase !== undefined && MOVING_TO_CLOUD.has(phase)) || handoff.outgoing[id] !== undefined;
    // A read-only copy that is no move under way cannot be sent: its record is another computer's.
    if (moving || !entry.readOnly) {
      move = 'toCloud';
      moveAvailable = !moving;
    }
  } else if (movable && location === 'cloud') {
    move = 'toDevice';
    moveAvailable = !(phase !== undefined && MOVING_TO_DEVICE.has(phase)) && !handoff.incoming[id] && !handoff.installed[id];
  }
  return {
    location,
    move,
    moveAvailable,
    waiting: phase === 'waitingForCloudBoundary' ? 'toCloud' : phase === 'waitingForDeviceBoundary' ? 'toDevice' : null,
    uploading: phase === 'uploading',
  };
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
  if (!cloudTasks.links[id] && (cloudTasks.sends[id] || cloudTasks.uploadRequests[id])) return 'cloud';
  if (serverId === undefined) return 'device';
  const named = handoff.serverConversations[id];
  const cloudId = named?.serverId === serverId ? named.conversationId : cloudTasks.links[id] ?? id;
  const listed = cloudTasks.conversations[cloudId];
  if (listed) return listed.location === 'cloud' ? 'cloud' : 'device';
  if (cloudTasks.links[id]) return 'cloud';
  const sent = handoff.sent[id];
  return sent?.serverId === serverId && sent.deviceId === deviceId ? 'cloud' : 'device';
}

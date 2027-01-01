/** Where a message that may have run did so, as the person can go and look. */
import { localIdForCloud } from '@/stores/cloudTaskStore';
import type { PlaceRecords } from './conversationDeletion';
import { conversationPlace, serverIdOf } from './conversationPlace';
import { localConversationId } from './handoffStore';

export interface RanInPlace {
  /** `here` also when nothing is known of the conversation any more: there is nothing to look at. */
  where: 'here' | 'cloud' | 'elsewhere';
  /** The conversation to open; absent while it cannot be read. */
  opens?: string;
}

/** `ranIn` is the id in the record of a message that `conversationId` of this computer shows. */
export function placeOfRun(conversationId: string, ranIn: string | undefined, { snapshot, index, handoff, cloudTasks }: PlaceRecords): RanInPlace {
  const serverId = snapshot.server?.serverId;
  if (ranIn === undefined || ranIn === conversationId || ranIn === serverIdOf(conversationId, serverId, handoff, cloudTasks)) return { where: 'here' };
  const localId = serverId === undefined ? ranIn
    : localIdForCloud(cloudTasks.links, ranIn, serverId) ?? localConversationId(ranIn, serverId);
  if (localId === conversationId) return { where: 'here' };
  const entry = index[localId];
  if (entry) {
    return { where: conversationPlace(localId, { snapshot, entry, handoff, cloudTasks }).location === 'cloud' ? 'cloud' : 'elsewhere', opens: localId };
  }
  const listed = cloudTasks.conversations[ranIn];
  if (!listed || (listed.serverId !== undefined && listed.serverId !== serverId)) return { where: 'here' };
  return { where: listed.location === 'cloud' ? 'cloud' : 'elsewhere', ...(snapshot.status === 'connected' && { opens: ranIn }) };
}

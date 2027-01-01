import type { TeamDefinition } from '@abu/protocol';
import { useChatStore } from '@/stores/chatStore';
import { useCloudTaskStore } from '@/stores/cloudTaskStore';

/** The server's definition of a cloud conversation's team, once read because this computer does not have the team. */
export function useServedTeam(conversationId: string | null | undefined): TeamDefinition | undefined {
  const teamId = useChatStore((s) => {
    const conversation = conversationId ? s.conversations[conversationId] : undefined;
    return conversation?.readOnly ? conversation.teamId : undefined;
  });
  return useCloudTaskStore((s) => (teamId ? s.teams[teamId] : undefined));
}

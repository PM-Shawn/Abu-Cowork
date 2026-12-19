import { useRef, useState, useSyncExternalStore } from 'react';
import { Menu } from '@/components/ds/menu';
import { Pressable } from '@/components/ds/pressable';
import { cloudConnection } from '@/core/cloud/connection';
import { useConversationPlace } from '@/hooks/useConversationMove';
import { useI18n } from '@/i18n';
import ConversationLocationBadge from './ConversationLocationBadge';
import ConversationMoveMenuItems from './ConversationMoveMenuItems';

/**
 * The location tag beside the conversation title, 「这台电脑」 or 「云端」, shown while a server is
 * paired or the conversation is in the cloud. While the server is connected the tag opens the
 * conversation's move (PRD S7): 「交给云端继续」 or 「移回这台电脑」. Once the tag has offered a move it
 * stays the same button for the conversation, unavailable while no move is offered, so a tag that
 * holds the focus keeps it.
 */
export default function ConversationLocationMenu({ conversationId }: { conversationId: string }) {
  const place = useConversationPlace(conversationId);
  const { t } = useI18n();
  const server = useSyncExternalStore(cloudConnection.subscribe, cloudConnection.getSnapshot).server;
  // What the menu chose runs once it has gone.
  const afterClose = useRef<(() => void) | null>(null);
  const [offeredFor, setOfferedFor] = useState<string | null>(null);
  if (place?.move && offeredFor !== conversationId) setOfferedFor(conversationId);
  if (!place || (place.location !== 'cloud' && server === null)) return null;
  const location = place.location === 'cloud' ? 'cloud' : 'local';
  const available = place.move !== null;
  if (!available && offeredFor !== conversationId) return <ConversationLocationBadge location={location} />;
  return (
    <Menu
      open={available ? undefined : false}
      trigger={(
        <Pressable className="ml-2 inline-flex shrink-0 items-center rounded-control not-aria-disabled:hover:bg-fill-hover"
          title={available ? t.cloud.switchLocation : undefined} aria-disabled={available ? undefined : true}>
          <ConversationLocationBadge location={location} menuAvailable={available} />
        </Pressable>
      )}
      onOpenChange={(open) => { if (open) afterClose.current = null; }}
      onCloseAutoFocus={() => {
        const run = afterClose.current;
        afterClose.current = null;
        run?.();
      }}
    >
      <ConversationMoveMenuItems conversationId={conversationId} onChoose={(run) => { afterClose.current = run; }} />
    </Menu>
  );
}

import { useI18n } from '@/i18n';
import { AppIcons } from '@/components/ds/icons';
import { MenuItem } from '@/components/ds/menu';
import { useConversationMoves, useConversationPlace } from '@/hooks/useConversationMove';

/**
 * The conversation menu's 「交给云端继续」 or 「移回这台电脑」 (PRD S7), while a server is connected;
 * 「取回到这台电脑」 for a conversation that nobody writes. A move that waits for the step in progress shows as such, with 取消. What an item chooses is
 * handed to `onChoose`, which runs it once the menu has gone: 交给云端继续 may ask a question.
 */
export default function ConversationMoveMenuItems({ conversationId, onChoose }: {
  conversationId: string;
  onChoose: (run: () => void) => void;
}) {
  const { t } = useI18n();
  const place = useConversationPlace(conversationId);
  const moves = useConversationMoves();
  if (!place?.move) return null;
  const move = place.move;
  if (place.waiting) {
    const waiting = place.waiting;
    return (
      <>
        <MenuItem icon={AppIcons.loading} disabled>
          {waiting === 'toCloud' ? t.cloud.waitingToMoveToCloud : t.cloud.waitingToMoveToDevice}
        </MenuItem>
        <MenuItem icon={AppIcons.close} onSelect={() => onChoose(() => { void moves.cancel(conversationId, waiting); })}>
          {t.common.cancel}
        </MenuItem>
      </>
    );
  }
  return (
    <MenuItem
      icon={move === 'toCloud' ? AppIcons.cloud : AppIcons.monitor}
      disabled={!place.moveAvailable}
      title={place.moveAvailable ? undefined : place.uploading ? t.cloud.uploading : t.cloudRun.localDispatchUnavailable}
      onSelect={() => onChoose(() => { void moves[move](conversationId); })}
    >
      {move === 'toCloud' ? t.cloud.moveToCloud : move === 'toDevice' ? t.cloud.moveToDevice : t.cloud.takeBackToDevice}
    </MenuItem>
  );
}

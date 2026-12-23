import { useI18n } from '@/i18n';
import { Button } from '@/components/ds/button';
import { Spinner } from '@/components/ds/spinner';
import { useConversationMoves, useConversationPlace } from '@/hooks/useConversationMove';

export default function HandoffWaitingBar({ conversationId }: { conversationId: string }) {
  const { t } = useI18n();
  const place = useConversationPlace(conversationId);
  const moves = useConversationMoves();
  if (!place?.waiting) return null;
  const waiting = place.waiting;
  const text = waiting === 'toCloud' ? t.cloud.waitingToMoveToCloud : t.cloud.waitingToMoveToDevice;
  return (
    <div data-testid="handoff-waiting" className="flex items-center gap-2 px-4 py-2 text-ui text-label-secondary">
      <Spinner size="sm" label={text} />
      {waiting && (
        <Button size="sm" variant="secondary" onClick={() => { void moves.cancel(conversationId, waiting); }}>
          {t.common.cancel}
        </Button>
      )}
    </div>
  );
}

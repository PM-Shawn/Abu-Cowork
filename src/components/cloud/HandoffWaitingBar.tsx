import { useI18n } from '@/i18n';
import { Button } from '@/components/ds/button';
import { Spinner } from '@/components/ds/spinner';
import { useConversationMoves, useConversationPlace } from '@/hooks/useConversationMove';

/**
 * Above the message field while the conversation changes place (PRD S7): 「做完这一步后交给云端」 or
 * 「做完这一步后移回这台电脑」 with 取消 while the step in progress finishes, then 「正在上传」 while
 * the folder goes to the cloud.
 */
export default function HandoffWaitingBar({ conversationId }: { conversationId: string }) {
  const { t } = useI18n();
  const place = useConversationPlace(conversationId);
  const moves = useConversationMoves();
  if (!place || (!place.waiting && !place.uploading)) return null;
  const waiting = place.waiting;
  const text = waiting === 'toCloud' ? t.cloud.waitingToMoveToCloud : waiting === 'toDevice' ? t.cloud.waitingToMoveToDevice : t.cloud.uploading;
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

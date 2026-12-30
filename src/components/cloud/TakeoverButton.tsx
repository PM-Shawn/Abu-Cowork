import { Button } from '@/components/ds/button';
import { isTakeoverWaitingFor, openCloudTakeover } from '@/core/cloud/takeover';
import { useI18n } from '@/i18n';

/**
 * 「在云端浏览器里接管」 in a paused cloud conversation whose waitingFor is `login`,
 * `verification` or `payment` (PRD S19, flow 2.3).
 */
export default function TakeoverButton({ conversationId, waitingFor }: { conversationId: string; waitingFor?: string | null }) {
  const { t } = useI18n();
  if (!isTakeoverWaitingFor(waitingFor)) return null;
  return (
    <Button size="sm" variant="primary" onClick={() => openCloudTakeover(conversationId)}>
      {t.cloud.takeoverAction}
    </Button>
  );
}

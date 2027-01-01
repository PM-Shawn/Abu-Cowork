import type { ConversationNow } from '@abu/protocol';
import { Button } from '@/components/ds/button';
import { useConversationMoves, useConversationPlace, useServerCopy } from '@/hooks/useConversationMove';
import { format, useI18n, type TranslationDict } from '@/i18n';

function whyNobodyWrites({ cloud }: TranslationDict, { writer, fromBackup, deviceName = cloud.otherComputer }: ConversationNow): string {
  if (fromBackup) return cloud.takeBackAfterRestoreInCloud;
  return writer === 'callerStale' ? cloud.takeBackAfterRestore : format(cloud.takeBackFromDevice, { deviceName });
}

/** Above the composer of a conversation that nobody writes: why, and 「取回到这台电脑」. */
export default function TakeBackBar({ conversationId }: { conversationId: string }) {
  const { t } = useI18n();
  const place = useConversationPlace(conversationId);
  const copy = useServerCopy(conversationId);
  const moves = useConversationMoves();
  if (place?.move !== 'takeBack' || !copy) return null;
  return (
    <div data-testid="take-back" className="flex items-center gap-2 px-4 py-2 text-ui text-label-secondary">
      <p className="min-w-0 flex-1">{whyNobodyWrites(t, copy.now)}</p>
      <Button size="sm" variant="secondary" busy={!place.moveAvailable} onClick={() => { void moves.takeBack(conversationId); }}>
        {t.cloud.takeBackToDevice}
      </Button>
    </div>
  );
}

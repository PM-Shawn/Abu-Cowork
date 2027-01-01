import { useState } from 'react';
import { Button } from '@/components/ds/button';
import { Spinner } from '@/components/ds/spinner';
import { useConversationDeletion } from '@/hooks/useConversationMove';
import { useI18n } from '@/i18n';

/** In place of the composer while a delete of the conversation is on record. It can be cancelled until its request goes out. */
export default function DeletingBar({ conversationId }: { conversationId: string }) {
  const { t } = useI18n();
  const deletion = useConversationDeletion(conversationId);
  const [cancelling, setCancelling] = useState<string>();
  if (!deletion) return null;
  const { cloudId, opId, asked } = deletion;
  const cancel = async () => {
    if (cancelling === opId) return;
    setCancelling(opId);
    try {
      const { cancelDeletion } = await import('@/core/cloud/conversationDeletion');
      await cancelDeletion(cloudId);
    } finally {
      setCancelling(undefined);
    }
  };
  return (
    <div role="status" data-testid="conversation-deleting" className="flex items-center gap-2 px-4 py-2 text-ui text-label-secondary">
      <Spinner size="sm" label={asked ? t.cloud.deletingConversation : t.cloud.deletingConversationWaits} />
      {!asked && (
        <Button size="sm" variant="secondary" busy={cancelling === opId} onClick={() => { void cancel(); }}>
          {t.cloud.cancelDeleteConversation}
        </Button>
      )}
    </div>
  );
}

import { useRef, useState } from 'react';
import { format, useI18n } from '@/i18n';
import { Button } from '@/components/ds/button';
import { useConfirm } from '@/components/ds/confirm-context';
import { AppIcons } from '@/components/ds/icons';
import { InlineMessage } from '@/components/ds/inline-message';
import { focusComposer } from '@/components/chat/composerFocus';
import { cloudSendFailureReason, formatCloudBytes } from '@/core/cloud/cloudTaskRuntime';
import { putOfferBack, retrySend, runOfferHere, runSendHere } from '@/core/cloud/cloudSend';
import { useCloudTaskStore, type CloudSendFailure } from '@/stores/cloudTaskStore';
import MayHaveRun from './MayHaveRun';
import { ranBefore, sendAgainQuestion } from './sendAgain';

/** Goes on by itself once the server is back, so it is no failure. */
const goesOn = (failure: CloudSendFailure | undefined) => failure?.kind === 'waiting' || failure?.kind === 'unconfirmed';

/** Trying again changes nothing about these. */
const isLasting = (failure: CloudSendFailure | undefined) => goesOn(failure) || failure?.kind === 'otherServer' || failure?.kind === 'nameConflict';

/** Under the message of a new cloud task: why it is not in the cloud, and what the person can do about it. */
export default function CloudSendNotice({ conversationId }: { conversationId: string }) {
  const { t } = useI18n();
  const send = useCloudTaskStore(state => state.sends[conversationId]);
  const offer = useCloudTaskStore(state => state.offers[conversationId]);
  const confirm = useConfirm();
  const [acting, setActing] = useState(false);
  const actingRef = useRef(false);
  const act = (action: () => Promise<void>) => async () => {
    if (actingRef.current) return;
    actingRef.current = true;
    setActing(true);
    try {
      await action();
    } finally {
      actingRef.current = false;
      setActing(false);
    }
  };

  if (send) {
    if (send.phase !== 'failed' && send.phase !== 'noSpace') return null;
    const { failure } = send;
    const reason = send.phase === 'noSpace' && send.neededBytes !== undefined && send.freeBytes !== undefined
      ? format(t.cloud.notEnoughSpace, { needed: formatCloudBytes(send.neededBytes), free: formatCloudBytes(send.freeBytes) })
      : cloudSendFailureReason(t, failure);
    const runHere = act(() => runSendHere(conversationId, question => confirm(question === 'switch'
      ? { title: t.cloud.runHereConfirmTitle, message: t.cloud.runHereConfirmMessage, confirmLabel: t.cloud.useThisComputer }
      : {
        title: t.cloud.runHereOfflineTitle, message: t.cloud.runHereOfflineMessage,
        confirmLabel: t.cloud.runHereAnyway, cancelLabel: t.cloud.keepWaitingForServer,
      })));
    return (
      <div className="max-w-2xl" data-testid="cloud-send-notice">
        <InlineMessage tone={goesOn(failure) ? 'info' : 'danger'} action={(
          <div className="flex items-center gap-2">
            {!isLasting(failure) && (
              <Button variant="secondary" size="sm" icon={AppIcons.retry} busy={acting} onClick={() => void act(() => retrySend(conversationId))()}>
                {failure?.kind === 'sourceChanged' ? t.cloud.uploadAgain : t.chat.runRetry}
              </Button>
            )}
            <Button variant="secondary" size="sm" busy={acting} onClick={() => void runHere()}>{t.cloud.useThisComputer}</Button>
          </div>
        )}>
          <p className="wrap-anywhere">{reason}</p>
        </InlineMessage>
      </div>
    );
  }
  if (!offer) return null;
  // The cloud took it, and the conversation was deleted there before this computer had a copy.
  const again = ranBefore(offer.task);
  return (
    <div className="max-w-2xl" data-testid="cloud-send-notice">
      <InlineMessage tone="info" action={(
        <div className="flex items-center gap-2">
          <Button variant="secondary" size="sm" busy={acting} onClick={() => void act(async () => {
            if (!again || await confirm(sendAgainQuestion(t, offer.task.text, conversationId, offer.task.record?.ranIn))) await runOfferHere(conversationId);
          })()}>
            {t.cloud.runOnThisComputer}
          </Button>
          <Button variant="secondary" size="sm" busy={acting} onClick={() => void act(async () => {
            await putOfferBack(conversationId);
            focusComposer();
          })()}>
            {t.cloud.editAndSend}
          </Button>
        </div>
      )}>
        {again ? <MayHaveRun conversationId={conversationId} ranIn={offer.task.record?.ranIn} /> : t.cloud.taskNotRun}
      </InlineMessage>
    </div>
  );
}

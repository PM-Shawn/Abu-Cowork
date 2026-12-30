import { useRef, useState } from 'react';
import { format, useI18n } from '@/i18n';
import type { TranslationDict } from '@/i18n/types';
import { focusComposer } from '@/components/chat/composerFocus';
import { Button } from '@/components/ds/button';
import { useConfirm } from '@/components/ds/confirm-context';
import { AppIcons } from '@/components/ds/icons';
import { InlineMessage } from '@/components/ds/inline-message';
import { dropMessage, retryMessage, returnMessage } from '@/core/cloud/cloudFollowUp';
import { cloudSendFailureReason, formatCloudBytes } from '@/core/cloud/cloudTaskRuntime';
import { editOffer } from '@/core/cloud/messageEdits';
import type { CloudMessage } from '@/stores/cloudTaskStore';
import MayHaveRun from './MayHaveRun';
import { ranBefore, sendAgainQuestion } from './sendAgain';

/** What the person reads under a message that has not run, and whether it goes on by itself. */
function shown(t: TranslationDict, { state, busy, failure, space, aside }: CloudMessage): { text: string; goesOn: boolean } {
  if (state === 'offered') return { text: aside ? t.cloud.messageUnsent : t.cloud.messageNotRun, goesOn: true };
  if (state === 'returning') return { text: failure?.kind === 'unconfirmed' ? t.cloud.messageReturnUnconfirmed : t.cloud.messageReturning, goesOn: true };
  if (space) return { text: format(t.cloud.attachmentsNotEnoughSpace, { needed: formatCloudBytes(space.neededBytes), free: formatCloudBytes(space.freeBytes) }), goesOn: false };
  if (failure?.kind === 'waiting') return { text: failure.asked ? t.cloud.messageCheckedOnceConnected : t.cloud.messageSendsOnceConnected, goesOn: true };
  if (failure) return { text: cloudSendFailureReason(t, failure), goesOn: false };
  return { text: busy ? t.cloud.messageWaitsForRun : t.cloud.messageSending, goesOn: true };
}

/** Under a later message of a cloud conversation: how far it is, and what the person can do with it. */
export default function CloudMessageNotice({ conversationId, message, onSend }: {
  conversationId: string;
  message: CloudMessage;
  /** Sends an offered message, or runs it where the conversation is now; absent while neither is possible. */
  onSend?: () => Promise<void>;
}) {
  const { t } = useI18n();
  const confirm = useConfirm();
  const [acting, setActing] = useState(false);
  const actingRef = useRef(false);
  const act = async (action: () => Promise<void>) => {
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

  const { state, failure, busy, problem, space, task } = message;
  if (state === 'accepted') return null;
  const { text, goesOn } = shown(t, message);
  const offered = state === 'offered';
  const underWay = state === 'sending' && !failure && !busy && !space;
  // A short message is on its way for a moment only; files can take long.
  if (state === 'returning' || (underWay && !task.filePaths.length && !task.imagePaths.length)) {
    return <p role="status" className="text-ui-sm text-label-tertiary" data-testid="cloud-message-notice">{text}</p>;
  }
  const send = async () => {
    if (ranBefore(task) && !await confirm(sendAgainQuestion(t, task.text, conversationId, task.record?.ranIn))) return;
    await onSend!();
  };
  const buttons = (
    <div className="flex items-center gap-2">
      {offered && onSend && <Button variant="secondary" size="sm" busy={acting} onClick={() => void act(send)}>{t.cloud.sendMessage}</Button>}
      {problem && (
        <Button variant="secondary" size="sm" icon={AppIcons.retry} busy={acting} onClick={() => void act(() => retryMessage(message))}>
          {problem === 'sourceChanged' ? t.cloud.uploadAgain : t.chat.runRetry}
        </Button>
      )}
      {/* The message field holds no image edit. */}
      {(!offered || !task.imageEdit) && (
        <Button variant="secondary" size="sm" busy={acting} onClick={() => void act(async () => {
          if (offered) await editOffer(conversationId, message.opId);
          else await returnMessage(message);
          // An image edit that is cancelled stays in the conversation.
          if (!task.imageEdit) focusComposer();
        })}>{offered ? t.cloud.editAndSend : task.imageEdit ? t.cloud.cancelSending : t.cloud.putBackInComposer}</Button>
      )}
      {offered && <Button variant="secondary" size="sm" busy={acting} onClick={() => void act(() => dropMessage(conversationId, message))}>{t.common.delete}</Button>}
    </div>
  );
  return (
    <div className="max-w-2xl" data-testid="cloud-message-notice">
      <InlineMessage tone={goesOn ? 'info' : 'danger'} action={buttons}>
        <p className="wrap-anywhere">{offered && ranBefore(task) ? <MayHaveRun conversationId={conversationId} ranIn={task.record?.ranIn} /> : text}</p>
        {offered && task.missing && <p className="wrap-anywhere">{format(t.cloud.messageFilesMissing, { names: task.missing.join(', ') })}</p>}
      </InlineMessage>
    </div>
  );
}

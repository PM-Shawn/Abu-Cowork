import { useRef, useState, type ReactNode } from 'react';
import type { Preparation } from '@abu/protocol';
import { Button } from '@/components/ds/button';
import { preparationReason } from '@/core/cloud/runFailure';
import { format, useI18n } from '@/i18n';
import type { CloudCopy, CloudRequest } from '@/stores/cloudTaskStore';

/** The wait a press on 「现在重试」 ends. */
export type SeenWait = { attempt: number } & ({ messageId: string } | { goalId: string; round: number });

/** What the conversation waits for, a message before the goal. `waiting` are the messages the list above the message field shows. */
function shownWait({ message, goal }: Preparation, waiting: ReadonlySet<string>) {
  if (message && waiting.has(message.messageId)) {
    return { of: 'message' as const, ...message, seen: { messageId: message.messageId, attempt: message.attempt } satisfies SeenWait };
  }
  return goal && { of: 'goal' as const, ...goal, seen: { goalId: goal.goalId, round: goal.round, attempt: goal.attempt } satisfies SeenWait };
}

/** Why the next message, or the next round of the goal, has not started in the cloud, and when it is tried again. */
export default function CloudWaitNote({ copy, waiting, asked, offline, onRetryNow }: {
  copy: Pick<CloudCopy, 'preparation' | 'hold' | 'goal'>;
  waiting: ReadonlySet<string>;
  /** What the server was asked about the conversation and has not answered. */
  asked: readonly CloudRequest[];
  offline: boolean;
  onRetryNow: (wait: SeenWait) => Promise<void>;
}) {
  const { t, locale } = useI18n();
  const [opening, setOpening] = useState(false);
  const openingRef = useRef(false);
  const wait = shownWait(copy.preparation, waiting);
  if (!wait) return null;
  const { of, retryAt, attempt, seen } = wait;
  const reason = preparationReason(wait.reason);
  if (retryAt === undefined) {
    const paused = copy.hold === 'none' ? [] : [t.queueStrip.conversationPaused, ...(copy.goal?.phase === 'paused' ? [t.queueStrip.goalPausedToo] : [])];
    return <Note parts={[t.cloud.messageNotRun, reason, ...paused]} />;
  }
  const at = { time: new Date(retryAt).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' }), count: attempt };
  const text = of === 'message' ? [t.queueStrip.notReady, reason, format(t.queueStrip.retryAt, at)] : [t.queueStrip.goalNotReady, reason, format(t.queueStrip.goalRetryAt, at)];
  const retry = async () => {
    if (openingRef.current) return;
    openingRef.current = true;
    setOpening(true);
    try {
      await onRetryNow(seen);
    } finally {
      openingRef.current = false;
      setOpening(false);
    }
  };
  return (
    <Note parts={text}>
      <Button variant="plain" size="sm" busy={opening || offline || asked.some(({ kind }) => kind === 'retryNow')} onClick={() => void retry()}>
        {t.queueStrip.retryNow}
      </Button>
    </Note>
  );
}

function Note({ parts, children }: { parts: string[]; children?: ReactNode }) {
  const { locale } = useI18n();
  return (
    <div className="flex max-w-3/4 items-center justify-end gap-2 text-ui-sm text-label-secondary" data-testid="cloud-wait-note">
      <p className="wrap-anywhere">{parts.map(part => part.trim()).filter(Boolean).join(locale === 'zh-CN' ? '' : ' ')}</p>
      {children}
    </div>
  );
}

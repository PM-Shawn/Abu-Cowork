import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Settling } from '@/components/ds/settling';
import { StatusIcon, type StatusTone } from '@/components/ds/status-icon';
import { FOCUS_RING } from '@/components/ds/styles';
import { useI18n } from '@/i18n';
import { cn } from '@/lib/utils';
import { usePreviewStore } from '@/stores/previewStore';
import { useToastStore } from '@/stores/toastStore';
import { userIsWritingAMessage } from './composerActivity';
import type { ArrivedQuestion } from './UserQuestionDock';

// The control a card opens on: the refusing button, or the one its owner marks.
const FIRST_FOCUS = '[data-approval-cancel], [data-wait-focus]';

export function TechnicalText({ value, scrollable }: { value: string; scrollable?: boolean }) {
  return <pre className={cn('rounded-control bg-code px-2 py-1.5 font-code text-ui-sm whitespace-pre-wrap break-all text-label',
    scrollable && 'max-h-40 overflow-auto')}><code>{value}</code></pre>;
}

/** What a card asks about: one height limit for all of it, so the buttons under it stay in view. */
export function ApprovalDetails({ children, titleId }: { children: ReactNode; titleId: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const [scrolls, setScrolls] = useState(false);
  useLayoutEffect(() => {
    const box = ref.current!;
    const measure = () => setScrolls(box.scrollHeight > box.clientHeight);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(box);
    observer.observe(box.firstElementChild!);
    return () => observer.disconnect();
  }, []);
  return (
    <div ref={ref} className={cn('max-h-40 overflow-y-auto', scrolls && cn('rounded-control', FOCUS_RING))}
      {...(scrolls && { role: 'group', tabIndex: 0, 'aria-labelledby': titleId })}>
      <div className="space-y-2.5">{children}</div>
    </div>
  );
}

/**
 * The card above the message field that waits for the user's decision, for a task on this computer
 * and for one in the cloud. Only its own buttons answer it. Its owner keys it by request.
 *
 * It opens on its refusing button. A user who is writing a message, or who has a window open, keeps
 * the focus, and `announce` gets the words for the page's live element. A window or a fullscreen
 * preview that covers the conversation gets one notice.
 */
export function ApprovalCard({ name, title, titleId, description, tone = 'warning', settleKey, offline, announce, children }: {
  name: string;
  title: string;
  titleId?: string;
  /** Everything the card asks, as plain text for a screen reader. */
  description: string;
  tone?: StatusTone;
  /** Changes when a button of the card changes its meaning. */
  settleKey?: unknown;
  /** Its buttons cannot answer at the moment. */
  offline?: boolean;
  announce?: (question: ArrivedQuestion | null) => void;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const card = useRef<HTMLDivElement>(null);
  const covered = usePreviewStore((state) => state.dsModalOpen || state.previewFullscreen);
  const arrival = useRef({ title, description, announce, covered, notice: t.chat.needsConfirmation });
  useEffect(() => {
    const item = arrival.current;
    const node = card.current!;
    if (item.covered) useToastStore.getState().addToast({ type: 'warning', title: item.notice });
    if (item.covered || userIsWritingAMessage() || document.querySelector('[data-ds-layer]:not([hidden])')) {
      item.announce?.({ header: item.title, question: item.description });
      return () => item.announce?.(null);
    }
    const button = node.querySelector<HTMLButtonElement>(FIRST_FOCUS)!;
    (button.disabled ? node : button).focus({ focusVisible: true });
  }, []);
  // The buttons of a cloud card wait for the server's list: the card keeps the focus for them meanwhile.
  useLayoutEffect(() => {
    const node = card.current!;
    const active = document.activeElement;
    if (offline && node.contains(active) && active?.matches('button:disabled')) {
      node.focus({ focusVisible: true });
    } else if (!offline && active === node) {
      node.querySelector<HTMLButtonElement>(FIRST_FOCUS)!.focus({ focusVisible: true });
    }
  }, [offline]);
  return (
    // A window that leaves from over the card uncovers its buttons: presses are held again.
    <Settling ref={card} tabIndex={-1} role="group" aria-label={name} aria-describedby={titleId} data-approval-card="" settleKey={`${covered} ${offline} ${String(settleKey)}`}
      className="space-y-2.5 rounded-panel border border-warning bg-surface px-3.5 py-3 outline-none focus-visible:ring-2 focus-visible:ring-focus">
      <h2 id={titleId} className="flex items-center gap-2 text-ui font-medium break-words text-label">
        <StatusIcon tone={tone} size="md" />
        {title}
      </h2>
      {children}
    </Settling>
  );
}

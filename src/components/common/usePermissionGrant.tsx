import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Button } from '@/components/ds/button';
import { InlineMessage } from '@/components/ds/inline-message';
import { lastInputWasPointer } from '@/components/ds/input-modality';
import { SegmentedControl } from '@/components/ds/segmented-control';
import { useI18n } from '@/i18n';
import type { PermissionDuration } from '@/stores/permissionStore';

export interface PermissionRequest {
  type: 'workspace' | 'shell' | 'file-write' | 'file-read';
  path?: string;
}

/**
 * The words and controls of a grant with a duration, shared by the window (`PermissionDialog`) and
 * the card above the message field (`chat/FileApproval`). Only a press on the allowing button
 * allows, and a grant for good takes a second press on purpose.
 */
export function usePermissionGrant({ type, onAllow, onDeny, size }: {
  type: PermissionRequest['type'];
  onAllow: (duration: PermissionDuration) => void;
  onDeny: () => void;
  size?: 'sm';
}): {
  title: string;
  description: string;
  capabilities: string[];
  warning: string;
  /** How long the grant lasts, and the question about a grant for good. */
  choice: ReactNode;
  buttons: ReactNode;
  /** The allowing button has become the one that grants for good. */
  asksForGood: boolean;
} {
  const [selectedDuration, setSelectedDuration] = useState<PermissionDuration>('session');
  const [asksForGood, setAsksForGood] = useState(false);
  const { t } = useI18n();

  // The question about a grant for good turns the allowing button, which was just pressed and
  // has the focus, into the button that grants for good. The focus moves to the button that
  // takes the question back, so a stray Enter or Space grants nothing.
  const cancelRef = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (!asksForGood) return;
    cancelRef.current?.focus({ preventScroll: true, ...(lastInputWasPointer() ? { focusVisible: false } : {}) });
  }, [asksForGood]);

  const config = {
    workspace: t.permission.workspace,
    shell: t.permission.shell,
    'file-write': t.permission.fileWrite,
    'file-read': t.permission.fileRead!,
  }[type];
  const durationOptions: Array<{ value: PermissionDuration; label: string }> = [
    { value: 'once', label: t.permission.durationOnce },
    { value: 'session', label: t.permission.durationSession },
    { value: '24h', label: t.permission.duration24h },
    { value: 'always', label: t.permission.durationAlways },
  ];
  const allowLabel = {
    once: t.permission.allowOnceButton,
    session: t.permission.allowSessionButton,
    '24h': t.permission.allow24hButton,
    always: t.permission.allowAlwaysButton,
  }[selectedDuration];

  return {
    title: config.title,
    description: config.description,
    capabilities: config.capabilities,
    warning: config.warning,
    asksForGood,
    choice: (
      <>
        <div>
          <p className="mb-2 text-ui-sm text-label-secondary">{t.permission.durationLabel}</p>
          {/* Arrow keys move the focus among the four; Enter, Space or a press chooses one. */}
          <SegmentedControl
            fullWidth
            label={t.permission.durationLabel}
            value={selectedDuration}
            onValueChange={(value) => {
              const chosen = durationOptions.find((option) => option.value === value);
              if (chosen) setSelectedDuration(chosen.value);
            }}
            options={durationOptions}
          />
        </div>
        {asksForGood && <InlineMessage tone="danger">{t.permission.durationAlwaysConfirm}</InlineMessage>}
      </>
    ),
    buttons: (
      <>
        <Button ref={cancelRef} size={size} variant="secondary" data-approval-cancel=""
          onClick={() => { if (asksForGood) setAsksForGood(false); else onDeny(); }}>
          {asksForGood ? t.common.cancel : t.permission.deny}
        </Button>
        <Button size={size} variant="primary"
          onClick={() => { if (selectedDuration === 'always' && !asksForGood) setAsksForGood(true); else onAllow(selectedDuration); }}>
          {asksForGood ? t.common.confirm : allowLabel}
        </Button>
      </>
    ),
  };
}

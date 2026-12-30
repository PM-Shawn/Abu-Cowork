import { useId } from 'react';
import PermissionDetails from '@/components/common/PermissionDetails';
import { usePermissionGrant } from '@/components/common/usePermissionGrant';
import { useI18n } from '@/i18n';
import type { PermissionDuration } from '@/stores/permissionStore';
import { ApprovalCard, ApprovalDetails } from './ApprovalCard';
import { useComposerFocusOnLeave } from './useComposerFocusOnLeave';
import type { ArrivedQuestion } from './UserQuestionDock';

/** The approval a task on this computer waits for to read or write under a path. */
export default function FileApproval({ type, path, onAllow, onDeny, onArrivedWithoutFocus }: {
  type: 'file-read' | 'file-write';
  path: string;
  onAllow: (duration: PermissionDuration) => void;
  onDeny: () => void;
  onArrivedWithoutFocus?: (question: ArrivedQuestion | null) => void;
}) {
  const { t } = useI18n();
  const titleId = useId();
  useComposerFocusOnLeave();
  const { title, description, capabilities, warning, choice, buttons, asksForGood } = usePermissionGrant({ type, onAllow, onDeny, size: 'sm' });
  return (
    <ApprovalCard name={t.cloud.waitingApproval} title={title} titleId={titleId} settleKey={asksForGood} announce={onArrivedWithoutFocus}
      description={[description, path, ...capabilities, warning].join('\n')}>
      <ApprovalDetails titleId={titleId}>
        <p className="text-ui-sm text-label-secondary">{description}</p>
        <PermissionDetails path={path} capabilities={capabilities} warning={warning} />
      </ApprovalDetails>
      {choice}
      <div className="flex flex-wrap justify-end gap-2">{buttons}</div>
    </ApprovalCard>
  );
}

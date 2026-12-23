import { useId } from 'react';
import PermissionDetails from '@/components/common/PermissionDetails';
import { Button } from '@/components/ds/button';
import { AppIcons } from '@/components/ds/icons';
import { useI18n } from '@/i18n';
import { ApprovalCard, ApprovalDetails } from './ApprovalCard';
import { useComposerFocusOnLeave } from './useComposerFocusOnLeave';
import type { ArrivedQuestion } from './UserQuestionDock';

/**
 * A task's request for the folder it works in. It names a folder to authorize, or only asks for
 * one. Choosing a folder opens the system folder picker; the owner authorizes the folder that
 * picker returns.
 */
export default function FolderApproval({ path, onAuthorize, onChooseFolder, onDeny, onArrivedWithoutFocus }: {
  path?: string;
  onAuthorize: () => void;
  onChooseFolder: () => void;
  onDeny: () => void;
  onArrivedWithoutFocus?: (question: ArrivedQuestion | null) => void;
}) {
  const { t } = useI18n();
  const titleId = useId();
  useComposerFocusOnLeave();
  const words = t.permission.folderSelect!;
  const deny = <Button size="sm" variant="secondary" data-approval-cancel="" onClick={onDeny}>{t.permission.deny}</Button>;
  if (!path) {
    return (
      <ApprovalCard name={t.cloud.waitingApproval} title={words.title} titleId={titleId} announce={onArrivedWithoutFocus}
        description={[words.description, words.hint].join('\n')}>
        <p className="text-ui-sm text-label-secondary">{words.description}</p>
        <p className="text-caption text-label-tertiary">{words.hint}</p>
        <div className="flex flex-wrap justify-end gap-2">
          {deny}
          <Button size="sm" variant="primary" icon={AppIcons.folderOpen} onClick={onChooseFolder}>{words.selectButton}</Button>
        </div>
      </ApprovalCard>
    );
  }
  return (
    <ApprovalCard name={t.cloud.waitingApproval} title={words.authorizeTitle} titleId={titleId} announce={onArrivedWithoutFocus}
      description={[words.authorizeDescription, path, ...words.authorizeCapabilities, words.authorizeWarning].join('\n')}>
      <ApprovalDetails titleId={titleId}>
        <p className="text-ui-sm text-label-secondary">{words.authorizeDescription}</p>
        <PermissionDetails path={path} capabilities={words.authorizeCapabilities} warning={words.authorizeWarning} />
      </ApprovalDetails>
      <div className="flex flex-wrap justify-end gap-2">
        {deny}
        <Button size="sm" variant="secondary" onClick={onChooseFolder}>{words.chooseDifferent}</Button>
        <Button size="sm" variant="primary" onClick={onAuthorize}>{words.authorizeButton}</Button>
      </div>
    </ApprovalCard>
  );
}

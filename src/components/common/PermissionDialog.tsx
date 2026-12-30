import { Dialog } from '@/components/ds/dialog';
import { Icon } from '@/components/ds/icon';
import { AppIcons } from '@/components/ds/icons';
import type { PermissionDuration } from '@/stores/permissionStore';
import PermissionDetails from './PermissionDetails';
import { usePermissionGrant, type PermissionRequest } from './usePermissionGrant';

interface PermissionDialogProps {
  request: PermissionRequest;
  onAllow: (duration: PermissionDuration) => void;
  onDeny: () => void;
}

// The kind of grant shows as an icon; the title says it in words.
const iconMap = {
  workspace: AppIcons.folderOpen,
  shell: AppIcons.terminal,
  'file-write': AppIcons.fileEdit,
  'file-read': AppIcons.folderOpen,
};

/**
 * The window that asks for access to a path or a folder the user has just picked: for a new task
 * and in the right panel. What a running task asks for is a card above the message field
 * (`chat/FileApproval`, `chat/FolderApproval`).
 *
 * An approval layer: no other window closes it or covers it, and one approval is on the page at
 * a time. It opens with the focus on Deny, so Enter and Space pressed as it appears deny.
 * Escape and the corner button deny as well; a press outside does nothing. Only a press on the
 * allowing button allows, and a grant for good takes a second press on purpose.
 *
 * Another path or another kind of grant is another window: it starts from the default
 * duration, without the question about a grant for good, and with the focus on Deny. An owner
 * that shows one request after another for the same path gives each a `key` of its own.
 */
export default function PermissionDialog(props: PermissionDialogProps) {
  return <PermissionWindow key={`${props.request.type}\n${props.request.path ?? ''}`} {...props} />;
}

function PermissionWindow({ request, onAllow, onDeny }: PermissionDialogProps) {
  const { title, description, capabilities, warning, choice, buttons, asksForGood } = usePermissionGrant({ type: request.type, onAllow, onDeny });
  return (
    <Dialog
      open
      layer="approval"
      role="alertdialog"
      size="md"
      closeButton
      outsidePress="ignore"
      // The question about a grant for good turns the allowing button into the one that grants
      // for good, at the same spot: the window holds pointer presses back again, as when it appeared.
      settleKey={asksForGood}
      // Escape and the corner button. The layer registry never closes an approval.
      onOpenChange={(next) => { if (!next) onDeny(); }}
      title={title}
      description={description}
      initialFocus={(content) => content.querySelector<HTMLElement>('[data-approval-cancel]')}
      header={(
        <div className="flex items-start gap-3">
          <Icon icon={iconMap[request.type]} size="lg" className="text-label-secondary" />
        </div>
      )}
      footer={buttons}
    >
      <div className="space-y-3">
        <PermissionDetails path={request.path} capabilities={capabilities} warning={warning} />
        {choice}
      </div>
    </Dialog>
  );
}

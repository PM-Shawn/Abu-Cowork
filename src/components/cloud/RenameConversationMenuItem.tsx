import { AppIcons } from '@/components/ds/icons';
import { MenuItem } from '@/components/ds/menu';
import { useRenameBlocked } from '@/hooks/useRenameBlocked';
import { useI18n } from '@/i18n';

/** 「重命名」 of a row menu. */
export default function RenameConversationMenuItem({ conversationId, disabledReason, onSelect }: {
  conversationId: string;
  disabledReason?: string;
  onSelect: () => void;
}) {
  const { t } = useI18n();
  const blocked = useRenameBlocked(conversationId);
  const reason = disabledReason ?? blocked;
  return (
    <MenuItem icon={AppIcons.rename} disabled={reason !== undefined} title={reason} onSelect={onSelect}>
      {t.sidebar.renameConversation}
    </MenuItem>
  );
}

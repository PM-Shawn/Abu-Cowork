import { useI18n } from '@/i18n';
import { Icon } from '@/components/ds/icon';
import { AppIcons } from '@/components/ds/icons';
import { Tag } from '@/components/ds/tag';
import type { RunLocation } from '@/stores/runLocationStore';

/**
 * Location badge beside the conversation title (PRD S3, Concept Table):
 * displays the cloud or the computer running the conversation.
 */
export default function ConversationLocationBadge({ location, deviceName }: { location: RunLocation; deviceName?: string }) {
  const { t } = useI18n();
  const isCloud = location === 'cloud';
  return (
    <span className="ml-2 inline-flex shrink-0">
      <Tag data-testid="conversation-location-badge">
        <Icon icon={isCloud ? AppIcons.cloud : AppIcons.monitor} size="sm" />
        <span>{isCloud ? t.cloud.title : deviceName ?? t.cloud.thisComputer}</span>
      </Tag>
    </span>
  );
}

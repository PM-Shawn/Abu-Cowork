import { format, useI18n } from '@/i18n';
import { Tooltip } from '@/components/ds/tooltip';
import { Icon } from '@/components/ds/icon';
import { AppIcons } from '@/components/ds/icons';
import { Tag } from '@/components/ds/tag';
import { cn } from '@/lib/utils';
import type { RunLocation } from '@/stores/runLocationStore';

/**
 * Location badge beside the conversation title (PRD S3, Concept Table):
 * displays the cloud or the computer running the conversation.
 */
export default function ConversationLocationBadge({ location, deviceName, menuAvailable }: {
  location: RunLocation; deviceName?: string; menuAvailable?: boolean;
}) {
  const { t } = useI18n();
  const isCloud = location === 'cloud';
  const badge = (
    <span className={cn('inline-flex shrink-0 items-center', menuAvailable === undefined && 'ml-2')}>
      <Tag data-testid="conversation-location-badge">
        <Icon icon={isCloud ? AppIcons.cloud : AppIcons.monitor} size="sm" />
        <span>{isCloud ? t.cloud.title : deviceName ?? t.cloud.thisComputer}</span>
        {menuAvailable && <Icon icon={AppIcons.expand} size="sm" />}
      </Tag>
    </span>
  );
  return !isCloud && deviceName && menuAvailable === undefined
    ? <Tooltip content={format(t.cloud.otherDeviceLocation, { name: deviceName })}>{badge}</Tooltip>
    : badge;
}

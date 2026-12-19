import { Select } from '@/components/ds/select';
import { AppIcons } from '@/components/ds/icons';
import { useI18n } from '@/i18n';
import type { AutomationLocation } from '@/types/schedule';

export default function AutomationLocationField({ value, onChange, cloudDisabled, deviceDisabled, localFolder, connected }: {
  value: AutomationLocation;
  onChange: (value: AutomationLocation) => void;
  cloudDisabled: boolean;
  connected?: boolean;
  deviceDisabled?: boolean;
  localFolder?: boolean;
}) {
  const { t } = useI18n();
  return (
    <div>
      <div className="mb-1 text-ui-sm font-medium text-label-secondary">{t.cloud.runLocation}</div>
      <Select label={t.cloud.runLocation} value={value} onValueChange={(next) => onChange(next === 'cloud' ? 'cloud' : 'device')} options={[
        { value: 'device', label: t.cloud.thisComputer, icon: AppIcons.monitor, disabled: deviceDisabled },
        { value: 'cloud', label: t.cloud.title, icon: AppIcons.cloud, disabled: cloudDisabled,
          description: cloudDisabled && !connected ? t.cloud.automationConnect : undefined },
      ]} />
      {value === 'device' && <p className="mt-1 text-caption text-label-tertiary">{t.cloud.computerMustBeOn}</p>}
      {value === 'cloud' && <p className="mt-1 text-caption text-label-tertiary">{t.cloud.automationCloudResults}</p>}
      {localFolder && <p className="mt-1 text-caption text-label-tertiary">{t.cloud.automationNeedsCloudFolder}</p>}
    </div>
  );
}

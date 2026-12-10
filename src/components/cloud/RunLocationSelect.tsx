import { useMemo, useRef, useState } from 'react';
import { useI18n } from '@/i18n';
import { AppIcons } from '@/components/ds/icons';
import { Select, type SelectOption } from '@/components/ds/select';
import ConnectServerPage from './ConnectServerPage';

type RunLocation = 'local' | 'cloud';

/**
 * 「这台电脑」「云端」 under the composer (PRD S1). Choosing 「云端」 opens 「连接服务器」; when
 * that page closes the run location is 「这台电脑」 again. Sending a task to the cloud is W13.
 */
export default function RunLocationSelect() {
  const { t } = useI18n();
  const [location, setLocation] = useState<RunLocation>('local');
  const [connectOpen, setConnectOpen] = useState(false);
  const openAfterClose = useRef(false);
  const options = useMemo<SelectOption[]>(() => [
    { value: 'local', label: t.cloud.thisComputer, icon: AppIcons.monitor },
    { value: 'cloud', label: t.cloud.title, icon: AppIcons.cloud },
  ], [t]);

  return (
    <>
      <Select
        value={location}
        options={options}
        label={t.cloud.runLocation}
        onValueChange={(value) => {
          setLocation(value as RunLocation);
          if (value === 'cloud') openAfterClose.current = true;
        }}
        onReselect={(value) => {
          if (value === 'cloud') openAfterClose.current = true;
        }}
        onCloseAutoFocus={() => {
          if (!openAfterClose.current) return;
          openAfterClose.current = false;
          setConnectOpen(true);
        }}
      />
      <ConnectServerPage
        open={connectOpen}
        onOpenChange={(open) => {
          setConnectOpen(open);
          if (!open) setLocation('local');
        }}
      />
    </>
  );
}

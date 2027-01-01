import { useEffect, useState } from 'react';
import { Select } from '@/components/ds/select';
import { Spinner } from '@/components/ds/spinner';
import { reportAutomationError } from '@/core/cloud/automationConnection';
import type { AutomationSession } from '@/core/cloud/scheduleLocation';
import { useI18n } from '@/i18n';

export default function AutomationFolderField({ session, value, onChange }: {
  session: AutomationSession;
  value: string;
  onChange: (value: string) => void;
}) {
  const { t } = useI18n();
  const [result, setResult] = useState<{ session: AutomationSession; folders: { id: string; name: string }[] | null }>();
  useEffect(() => {
    let mounted = true;
    void session.call('cloudFolders.list', {}).then(({ items }) => {
      if (mounted) setResult({ session, folders: items });
    }, (error: unknown) => {
      if (!mounted) return;
      setResult({ session, folders: null });
      reportAutomationError(error);
    });
    return () => { mounted = false; };
  }, [session]);
  const none = '__none__';
  const folders = result?.session === session ? result.folders : undefined;
  const options = folders?.map(({ id, name }) => ({ value: id, label: name })) ?? [];
  if (value && !options.some((folder) => folder.value === value)) options.push({ value, label: value });
  return (
    <div>
      <div className="mb-1 text-ui-sm font-medium text-label-secondary">{t.cloud.folder}</div>
      <Select label={t.cloud.folder} value={value || none} onValueChange={(next) => onChange(next === none ? '' : next)} options={[
        { value: none, label: t.schedule.bindSkillNone }, ...options,
      ]} />
      {folders === undefined && <Spinner bounded size="sm" label={t.common.loading} />}
      {folders?.length === 0 && <p className="mt-1 text-caption text-label-tertiary">{t.cloud.automationNoFolders}</p>}
    </div>
  );
}

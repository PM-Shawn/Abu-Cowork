import { useId, useState } from 'react';
import { Button } from '@/components/ds/button';
import { Checkbox } from '@/components/ds/checkbox';
import { Icon } from '@/components/ds/icon';
import { AppIcons } from '@/components/ds/icons';
import { cn } from '@/lib/utils';
import { useI18n } from '@/i18n';
import type { CloudExclusions, buildMigrationManifest } from '@/core/cloud/migrationManifest';

interface Props {
  manifest: ReturnType<typeof buildMigrationManifest>;
  exclusions: CloudExclusions;
  localOnly: readonly string[];
  busy: boolean;
  complete: boolean;
  onChange(exclusions: CloudExclusions): void;
}

const row = 'flex min-h-9 items-center justify-between px-3 py-2 text-ui font-normal';

function CountRow({ label, count }: { label: string; count: number }) {
  return <li className={cn(row, count === 0 && 'text-label-tertiary')}><span>{label}</span><span>{count}</span></li>;
}

export default function MigrationList({ manifest, exclusions, localOnly, busy, complete, onChange }: Props) {
  const { t } = useI18n();
  const sections = [
    { category: 'providers' as const, label: t.cloud.migrationModels, entries: manifest.providers },
    { category: 'connectors' as const, label: t.cloud.migrationConnectors,
      entries: manifest.connectors.map(({ id, definition }) => ({ id, name: definition.name })) },
  ];
  const [expanded, setExpanded] = useState({ providers: false, connectors: false });
  const listId = useId();

  return (
    <ul className="divide-y divide-separator rounded-panel border border-separator bg-surface text-ui text-label">
      <CountRow label={t.cloud.migrationMemory} count={manifest.counts.memory} />
      <CountRow label={t.cloud.migrationSkillsAndAgents} count={manifest.counts.skillsAndAgents} />
      {sections.map(({ category, label, entries }) => {
        if (!entries.length) return <CountRow key={category} label={label} count={0} />;
        const forceOpen = complete && category === 'connectors' && entries.some(entry => localOnly.includes(entry.id));
        const open = forceOpen || expanded[category];
        return <li key={category}>
          <Button
            variant="plain"
            disabled={forceOpen}
            className={cn(row, 'h-auto w-full')}
            aria-expanded={open}
            aria-controls={`${listId}-${category}`}
            onClick={() => setExpanded(previous => ({ ...previous, [category]: !previous[category] }))}
          >
            <span>{label}</span>
            <span className="flex items-center gap-2">
              <Icon icon={AppIcons.disclose} size="sm" className={cn(open && 'rotate-90')} />
              {entries.length}
            </span>
          </Button>
          <ul id={`${listId}-${category}`} hidden={!open} className="space-y-2 px-3 pb-2">
            {entries.map(({ id, name }) => {
              const excluded = exclusions[category].includes(id);
              const isLocalOnly = category === 'connectors' && localOnly.includes(id);
              return (
                <li key={id} className="flex items-center justify-between gap-2">
                  <Checkbox
                    label={name}
                    truncate
                    checked={!excluded && !isLocalOnly}
                    disabled={busy || complete}
                    onCheckedChange={checked => onChange({
                      ...exclusions, [category]: checked ? exclusions[category].filter(value => value !== id) : [...exclusions[category], id],
                    })}
                  />
                  {category === 'connectors' && (excluded || isLocalOnly) && (
                    <span className="shrink-0 whitespace-nowrap text-ui-sm text-label-secondary">{t.cloud.migrationLocalOnly}</span>
                  )}
                </li>
              );
            })}
          </ul>
        </li>;
      })}
      <CountRow label={t.cloud.migrationWebsitePermissions} count={manifest.counts.sitePermissions} />
    </ul>
  );
}

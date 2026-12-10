import { useId, useState } from 'react';
import { Button } from '@/components/ds/button';
import { Checkbox } from '@/components/ds/checkbox';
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
    <ul className="space-y-2 text-ui text-label">
      <li className="flex items-center justify-between"><span>{t.cloud.migrationMemory}</span><span>{manifest.counts.memory}</span></li>
      <li className="flex items-center justify-between"><span>{t.cloud.migrationSkillsAndAgents}</span><span>{manifest.counts.skillsAndAgents}</span></li>
      {sections.map(({ category, label, entries }) => (
        <li key={category}>
          <Button
            variant="plain"
            disabled={complete && category === 'connectors'}
            className="w-full justify-between"
            aria-expanded={expanded[category] || (complete && category === 'connectors')}
            aria-controls={`${listId}-${category}`}
            onClick={() => setExpanded(previous => ({ ...previous, [category]: !previous[category] }))}
          >
            <span>{label}</span><span>{entries.length}</span>
          </Button>
          <ul id={`${listId}-${category}`} hidden={!expanded[category] && !(complete && category === 'connectors')} className="space-y-2 pl-3">
            {entries.map(({ id, name }) => {
              const excluded = exclusions[category].includes(id);
              return (
                <li key={id} className="flex items-center justify-between gap-2">
                  <Checkbox
                    label={name}
                    checked={!excluded}
                    disabled={busy || complete}
                    onCheckedChange={checked => onChange({
                      ...exclusions, [category]: checked ? exclusions[category].filter(value => value !== id) : [...exclusions[category], id],
                    })}
                  />
                  {category === 'connectors' && (excluded || localOnly.includes(id)) && (
                    <span className="text-ui-sm text-label-secondary">{t.cloud.migrationLocalOnly}</span>
                  )}
                </li>
              );
            })}
          </ul>
        </li>
      ))}
      <li className="flex items-center justify-between"><span>{t.cloud.migrationWebsitePermissions}</span><span>{manifest.counts.sitePermissions}</span></li>
    </ul>
  );
}

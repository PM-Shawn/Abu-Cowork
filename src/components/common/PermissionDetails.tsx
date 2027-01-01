import { Icon } from '@/components/ds/icon';
import { AppIcons } from '@/components/ds/icons';
import { InlineMessage } from '@/components/ds/inline-message';
import { useI18n } from '@/i18n';

/** What a grant is about: the path, what Abu may do there, and the warning. */
export default function PermissionDetails({ path, capabilities, warning }: { path?: string; capabilities: string[]; warning: string }) {
  const { t } = useI18n();
  return (
    <div className="space-y-3">
      {/* The path, verbatim and whole: a long one wraps. */}
      {path && <div className="break-all rounded-control bg-code px-3 py-2 font-code text-ui-sm text-label">{path}</div>}
      <div>
        <p className="mb-2 text-ui font-medium text-label">{t.permission.abuCanDo}</p>
        <ul className="space-y-1">
          {capabilities.map((cap, i) => (
            <li key={i} className="flex items-center gap-2 text-ui text-label-secondary">
              <Icon icon={AppIcons.done} size="sm" className="text-success" />
              {cap}
            </li>
          ))}
        </ul>
      </div>
      <InlineMessage tone="warning">{warning}</InlineMessage>
    </div>
  );
}

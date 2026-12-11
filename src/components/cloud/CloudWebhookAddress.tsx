import { useEffect, useState } from 'react';
import { IconButton } from '@/components/ds/button';
import { AppIcons } from '@/components/ds/icons';
import { reportAutomationError } from '@/core/cloud/automationConnection';
import type { AutomationSession } from '@/core/cloud/scheduleLocation';
import { useI18n } from '@/i18n';

export default function CloudWebhookAddress({ session, triggerId }: { session: AutomationSession | null; triggerId: string }) {
  const { t } = useI18n();
  const [endpoint, setEndpoint] = useState<{ triggerId: string; url: string }>();
  const [copiedUrl, setCopiedUrl] = useState('');

  useEffect(() => {
    if (!session) return;
    let mounted = true;
    void session.call('triggers.webhookUrl', { triggerId }).then(({ url }) => {
      if (mounted) setEndpoint({ triggerId, url });
    }, (error: unknown) => {
      if (mounted) reportAutomationError(error);
    });
    return () => { mounted = false; };
  }, [session, triggerId]);

  const url = endpoint?.triggerId === triggerId ? endpoint.url : undefined;
  if (!url) return null;
  return (
    <div>
      <div className="mb-2 text-ui-sm text-label-tertiary">{t.trigger.httpEndpoint}</div>
      <div className="flex items-center gap-2">
        <code className="min-w-0 flex-1 truncate rounded-control bg-code px-3 py-2 font-code text-ui-sm text-label">POST {url}</code>
        <IconButton size="sm" icon={copiedUrl === url ? AppIcons.done : AppIcons.copy} label={t.trigger.copyEndpoint}
          onClick={() => { void navigator.clipboard.writeText(url).then(() => setCopiedUrl(url), reportAutomationError); }} />
      </div>
    </div>
  );
}

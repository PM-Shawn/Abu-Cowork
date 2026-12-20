import { useEffect, useState } from 'react';
import { Button } from '@/components/ds/button';
import { Spinner } from '@/components/ds/spinner';
import { AppIcons } from '@/components/ds/icons';
import { reportAutomationError } from '@/core/cloud/automationConnection';
import type { AutomationSession } from '@/core/cloud/scheduleLocation';
import { useI18n } from '@/i18n';

export default function CloudWebhookAddress({ session, triggerId }: { session: AutomationSession | null; triggerId: string }) {
  const { t } = useI18n();
  const [endpoint, setEndpoint] = useState<{ session: AutomationSession; triggerId: string; url: string | null }>();
  const [copy, setCopy] = useState<{ endpoint: typeof endpoint }>();
  useEffect(() => {
    if (!copy) return;
    const timer = setTimeout(() => setCopy(undefined), 2000);
    return () => clearTimeout(timer);
  }, [copy]);

  useEffect(() => {
    if (!session) return;
    let mounted = true;
    void session.call('triggers.webhookUrl', { triggerId }).then(({ url }) => {
      if (mounted) setEndpoint({ session, triggerId, url });
    }, (error: unknown) => {
      if (!mounted) return;
      setEndpoint({ session, triggerId, url: null });
      reportAutomationError(error);
    });
    return () => { mounted = false; };
  }, [session, triggerId]);

  if (!session) return null;
  if (endpoint?.session !== session || endpoint.triggerId !== triggerId) return <Spinner bounded size="sm" label={t.common.loading} />;
  const { url } = endpoint;
  if (!url) return null;
  const copied = copy?.endpoint === endpoint;
  return (
    <div>
      <div className="mb-2 text-ui-sm text-label-tertiary">{t.trigger.httpEndpoint}</div>
      <div className="flex items-center gap-2">
        <code className="min-w-0 flex-1 truncate rounded-control bg-code px-3 py-2 font-code text-ui-sm text-label">POST {url}</code>
        <Button size="sm" variant="secondary" icon={copied ? AppIcons.done : AppIcons.copy}
          onClick={() => { void navigator.clipboard.writeText(url).then(() => setCopy({ endpoint }), reportAutomationError); }}>
          {copied ? t.cloud.copied : t.cloud.copy}
        </Button>
      </div>
    </div>
  );
}

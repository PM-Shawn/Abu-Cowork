import type { CloudStatus } from '@/core/cloud/connection';
import type { TranslationDict } from '@/i18n/types';

export function connectionStatusText(status: CloudStatus, cloud: TranslationDict['cloud']): string {
  switch (status) {
    case 'loading':
    case 'connecting': return cloud.statusConnecting;
    case 'unpaired': return cloud.automationConnect;
    case 'connected': return cloud.statusConnected;
    case 'offline': return cloud.serverOffline;
    case 'failed': return cloud.unreachable;
    case 'serverTooOld':
    case 'clientTooOld': return cloud[status];
  }
}

import { createContext, useContext, useEffect, useSyncExternalStore } from 'react';
import { cloudConnection, type CloudConnection, type CloudSnapshot } from '@/core/cloud/connection';
import { isCloudAvailable } from '@/core/cloud/bridge';
import { installDesktopLibrarySync } from '@/core/cloud/migrationManifest';
import { installDeviceSkillSync } from '@/core/cloud/deviceSkillSync';
import { installTeamSync } from '@/core/cloud/teamSync';

/** The connection the cloud views use: the app's own, or one a test builds with its own host. */
export const CloudConnectionContext = createContext<CloudConnection>(cloudConnection);

/** The cloud server connection and its state; the first view that reads it starts it. */
export function useCloudConnection(): { connection: CloudConnection; snapshot: CloudSnapshot } {
  const connection = useContext(CloudConnectionContext);
  const snapshot = useSyncExternalStore(connection.subscribe, connection.getSnapshot);
  useEffect(() => {
    if (connection === cloudConnection && isCloudAvailable()) {
      installDesktopLibrarySync(connection);
      installDeviceSkillSync(connection);
      installTeamSync(connection);
    }
    void connection.start();
  }, [connection]);
  return { connection, snapshot };
}

export function useAutomationSession() {
  const connection = useContext(CloudConnectionContext);
  return useSyncExternalStore(connection.subscribe, connection.automationSession);
}

import { useContext, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { CloudConnectionContext } from '@/hooks/useCloudConnection';
import { useCloudTaskStore } from '@/stores/cloudTaskStore';

const STOP_RESEND_MS = 8000;

/** Whether the turn `loopId` belongs to is the one the cloud conversation `cloudId` works on now. */
export function useIsCloudTurnActive(cloudId: string | undefined, loopId: string | undefined): boolean {
  return useCloudTaskStore((s) => {
    const item = cloudId ? s.conversations[cloudId] : undefined;
    if (!item || (item.runId && item.runId !== loopId)) return false;
    return item.status === 'running' || item.status === 'retrying' || item.status === 'queued' || item.status === 'waiting';
  });
}

/** Stopping the run of a cloud conversation: one request at a time, sent again on demand when no answer came. */
export function useCloudStop(cloudId: string | undefined) {
  const cloud = useContext(CloudConnectionContext);
  const snapshot = useSyncExternalStore(cloud.subscribe, cloud.getSnapshot);
  const listed = useCloudTaskStore((s) => cloudId ? s.conversations[cloudId] : undefined);
  const origin = listed?.listOrigin;
  const offline = !!cloudId && (snapshot.status !== 'connected' || listed?.listRevision !== snapshot.revision
    || !snapshot.server || listed.serverId !== snapshot.server.serverId
    || !!(origin && (origin.deviceId !== snapshot.server.deviceId || (snapshot.dataEpoch && origin.dataEpoch !== snapshot.dataEpoch))));
  const request = useRef<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [retry, setRetry] = useState(false);
  useEffect(() => {
    if (!busy) return;
    const timer = setTimeout(() => { setRetry(true); setBusy(false); }, STOP_RESEND_MS);
    return () => clearTimeout(timer);
  }, [busy]);
  const stop = async () => {
    if (!cloudId || (request.current && !retry) || offline || cloud.getSnapshot() !== snapshot
      || useCloudTaskStore.getState().conversations[cloudId] !== listed) return;
    const id = request.current ?? crypto.randomUUID();
    request.current = id;
    setRetry(false);
    setBusy(true);
    try {
      await cloud.stopViewedTask(cloudId, id);
    } finally {
      if (request.current === id) {
        request.current = null;
        setBusy(false);
        setRetry(false);
      }
    }
  };
  return { stop, busy, retry, offline };
}

import { useContext, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { CloudConnectionContext } from '@/hooks/useCloudConnection';
import type { CloudSnapshot } from '@/core/cloud/connection';
import { lineOf } from '@/core/cloud/dataLine';
import { useCloudTaskStore, type CloudConversationState } from '@/stores/cloudTaskStore';

const STOP_RESEND_MS = 8000;

/** Whether the turn `loopId` belongs to is the one the cloud conversation `cloudId` works on now. */
export function useIsCloudTurnActive(cloudId: string | undefined, loopId: string | undefined): boolean {
  return useCloudTaskStore((s) => {
    const item = cloudId ? s.conversations[cloudId] : undefined;
    if (!item || (item.runId && item.runId !== loopId)) return false;
    return item.status === 'running' || item.status === 'retrying' || item.status === 'queued' || item.status === 'waiting';
  });
}

/** Whether the current connection has read the conversation, which a change of it on the server needs. */
export function readOnConnection(listed: CloudConversationState | undefined, snapshot: CloudSnapshot): boolean {
  const { server } = snapshot;
  const origin = listed?.listOrigin;
  return snapshot.status === 'connected' && !!server && listed?.listRevision === snapshot.revision && listed.serverId === server.serverId
    && (!origin || (origin.deviceId === server.deviceId && (!snapshot.dataEpoch || origin.dataEpoch === snapshot.dataEpoch)));
}

/** Stopping the run of a cloud conversation: one request at a time, sent again on demand when no answer came. */
export function useCloudStop(cloudId: string | undefined) {
  const cloud = useContext(CloudConnectionContext);
  const snapshot = useSyncExternalStore(cloud.subscribe, cloud.getSnapshot);
  const listed = useCloudTaskStore((s) => cloudId ? s.conversations[cloudId] : undefined);
  const offline = !!cloudId && !readOnConnection(listed, snapshot);
  const request = useRef<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [retry, setRetry] = useState(false);
  useEffect(() => {
    if (!busy) return;
    const timer = setTimeout(() => { setRetry(true); setBusy(false); }, STOP_RESEND_MS);
    return () => clearTimeout(timer);
  }, [busy]);
  const stop = async () => {
    const line = lineOf(snapshot);
    if (!cloudId || !line || (request.current && !retry) || offline || cloud.getSnapshot() !== snapshot
      || useCloudTaskStore.getState().conversations[cloudId] !== listed) return;
    const id = request.current ?? crypto.randomUUID();
    request.current = id;
    setRetry(false);
    setBusy(true);
    try {
      await cloud.stopViewedTask(line, cloudId, id);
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

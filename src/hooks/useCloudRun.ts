import { useContext, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { CloudConnectionContext } from '@/hooks/useCloudConnection';
import { askedOn, stopCloudRun } from '@/core/cloud/cloudFollowUp';
import type { CloudSnapshot } from '@/core/cloud/connection';
import { lineOf } from '@/core/cloud/dataLine';
import type { TranslationDict } from '@/i18n/types';
import { useCloudTaskStore, type CloudConversationState } from '@/stores/cloudTaskStore';

const STOP_RESEND_MS = 8000;

/** Whether the turn `loopId` is the one the listed cloud conversation works on now. */
export function isCloudTurnActive(item: Pick<CloudConversationState, 'runId' | 'status'> | undefined, loopId: string | undefined): boolean {
  if (!item || (item.runId && item.runId !== loopId)) return false;
  return item.status === 'running' || item.status === 'retrying' || item.status === 'queued' || item.status === 'waiting';
}

/** Whether the turn `loopId` belongs to is the one the cloud conversation `cloudId` works on now. */
export function useIsCloudTurnActive(cloudId: string | undefined, loopId: string | undefined): boolean {
  return useCloudTaskStore((s) => isCloudTurnActive(cloudId ? s.conversations[cloudId] : undefined, loopId));
}

/** Whether the current connection has read the conversation, which a change of it on the server needs. */
export function readOnConnection(listed: CloudConversationState | undefined, snapshot: CloudSnapshot): boolean {
  const { server } = snapshot;
  const origin = listed?.listOrigin;
  return snapshot.status === 'connected' && !!server && listed?.listRevision === snapshot.revision && listed.serverId === server.serverId
    && (!origin || (origin.deviceId === server.deviceId && (!snapshot.dataEpoch || origin.dataEpoch === snapshot.dataEpoch)));
}

/** Why nothing of the conversation can be changed on the server now; undefined when it can. */
export function cloudChangeBlocked(t: TranslationDict, listed: CloudConversationState | undefined, snapshot: CloudSnapshot): string | undefined {
  if (readOnConnection(listed, snapshot)) return undefined;
  const { status } = snapshot;
  return status === 'loading' || status === 'connecting' || status === 'connected' ? t.cloud.connecting : t.cloud.serverOffline;
}

/**
 * Stopping the run of a cloud conversation. The request is a record of the main process, so it is
 * still on its way after the view was left; when no answer came for a while, a press sends it again.
 */
export function useCloudStop(cloudId: string | undefined) {
  const cloud = useContext(CloudConnectionContext);
  const snapshot = useSyncExternalStore(cloud.subscribe, cloud.getSnapshot);
  const listed = useCloudTaskStore((s) => cloudId ? s.conversations[cloudId] : undefined);
  const asked = useCloudTaskStore((s) => cloudId ? askedOn(s.asking[cloudId], lineOf(snapshot)).find(({ kind }) => kind === 'stopTask')?.opId : undefined);
  const offline = !!cloudId && !readOnConnection(listed, snapshot);
  const starting = useRef(false);
  const [opening, setOpening] = useState(false);
  const [presses, setPresses] = useState(0);
  const [late, setLate] = useState<string>();
  const waiting = asked && `${asked}:${presses}`;
  useEffect(() => {
    if (!waiting) return;
    const timer = setTimeout(() => setLate(waiting), STOP_RESEND_MS);
    return () => clearTimeout(timer);
  }, [waiting]);
  const retry = !!waiting && late === waiting;
  const busy = opening || (!!waiting && !retry);
  const stop = async () => {
    const line = lineOf(snapshot);
    if (!cloudId || !line || starting.current || busy || offline || cloud.getSnapshot() !== snapshot
      || useCloudTaskStore.getState().conversations[cloudId] !== listed) return;
    starting.current = true;
    setOpening(true);
    setPresses(count => count + 1);
    try {
      await stopCloudRun(cloudId, line);
    } finally {
      starting.current = false;
      setOpening(false);
    }
  };
  return { stop, busy, retry, offline };
}

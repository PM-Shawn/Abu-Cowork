import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { CloudConnection } from '@/core/cloud/connection';
import { isCurrentCloudConnection } from '@/core/cloud/currentConnection';
import { CloudDisconnectedError, type PairedServer } from '@/core/cloud/client';
import { lineOf, type DataLine } from '@/core/cloud/dataLine';
import { getI18n } from '@/i18n';
import { useToastStore } from '@/stores/toastStore';

export function useCloudActionGuard(connection: CloudConnection, server: Pick<PairedServer, 'serverId' | 'deviceId'>, revision: number) {
  const active = useRef(false);
  useLayoutEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);
  return useCallback((notify = true) => {
    const valid = active.current && isCurrentCloudConnection(connection.getSnapshot(), server, revision);
    if (!valid && notify) useToastStore.getState().addToast({ type: 'error', title: getI18n().cloud.waitUnavailable });
    return valid;
  }, [connection, server, revision]);
}

export type ChangeResult = 'readFailed' | 'connectionChanged' | 'targetChanged' | 'submitted' | 'refreshFailed';

export function useCloudSettingsList<T>(
  connection: CloudConnection, server: PairedServer, revision: number, connected: boolean,
  initial: () => T[] | null, read: (line: DataLine) => Promise<T[]>, remember: (items: T[]) => void,
) {
  const current = useCloudActionGuard(connection, server, revision);
  const [items, setItems] = useState(initial);
  const [failure, setFailure] = useState<'failed' | 'retrying' | null>(null);
  const [ready, setReady] = useState(false);
  const reading = useRef<Promise<T[]> | null>(null);
  const latest = useRef<T[] | null>(null);
  /** The server data `latest` was read from; a change of a row goes to it only. */
  const readFrom = useRef<DataLine | null>(null);
  const changing = useRef(false);
  const [busy, setBusy] = useState(false);

  const reload = useCallback(async () => {
    latest.current = null;
    setReady(false);
    setFailure(previous => previous && 'retrying');
    const line = lineOf(connection.getSnapshot());
    const mine = line ? read(line) : Promise.reject<T[]>(new CloudDisconnectedError());
    reading.current = mine;
    const [result] = await Promise.allSettled([mine]);
    if (reading.current !== mine || !current(false)) return;
    if (result.status === 'rejected') {
      console.error('[cloud] reading the settings list failed:', result.reason);
      setFailure('failed');
      return;
    }
    latest.current = result.value;
    readFrom.current = line;
    remember(result.value);
    setItems(result.value);
    setFailure(null);
    setReady(true);
    return result.value;
  }, [connection, read, remember, current]);

  useEffect(() => {
    if (connected) void reload();
    return () => { reading.current = null; latest.current = null; };
  }, [reload, connected]);

  const canAct = (matches: (rows: T[]) => boolean) =>
    current() && !changing.current && latest.current !== null && matches(latest.current);
  // A different device can replace the target without sending this page an event.
  const change = async (matches: (rows: T[]) => boolean, send: (line: DataLine) => Promise<void>, leavesServer = false): Promise<ChangeResult> => {
    if (!current()) return 'connectionChanged';
    if (changing.current || !latest.current) return 'readFailed';
    if (!matches(latest.current)) return 'targetChanged';
    changing.current = true;
    setBusy(true);
    try {
      const rows = await reload();
      if (!current()) return 'connectionChanged';
      const line = readFrom.current;
      if (!rows || !line || latest.current !== rows) return 'readFailed';
      if (!matches(rows)) return 'targetChanged';
      await send(line);
      if (leavesServer) return 'submitted';
      return current(false) && await reload() ? 'submitted' : 'refreshFailed';
    } finally {
      changing.current = false;
      setBusy(false);
    }
  };
  return { items, failure, readOnly: !connected || !ready || busy, reload, change, canAct };
}

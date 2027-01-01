import { vi } from 'vitest';
import { CloudDataChangedError, CloudDisconnectedError, type CloudClient } from '@/core/cloud/client';
import { cloudConnection, type CloudSnapshot } from '@/core/cloud/connection';
import { lineOf, sameLine, type DataLine } from '@/core/cloud/dataLine';

function lineNow(snapshot: Pick<CloudSnapshot, 'server' | 'dataEpoch'>): DataLine {
  const line = lineOf(snapshot);
  if (!line) throw new CloudDisconnectedError();
  return line;
}

/**
 * Takes the place of the requests the app's connection sends. The suite answers them through `call`;
 * `on` keeps the server data each was bound to. `src/core/cloud/connection.test.ts` covers the check
 * of that data against the connection.
 */
export function fakeRequests() {
  const call = vi.fn<CloudClient['call']>();
  const on = vi.spyOn(cloudConnection, 'on').mockImplementation(() => ({
    call: call as CloudClient['call'],
    prepareCall: () => { throw new Error('This suite prepares no request'); },
  }));
  // The suite gives the snapshot.
  vi.spyOn(cloudConnection, 'currentLine').mockImplementation(() => lineNow(cloudConnection.getSnapshot()));
  return { call, on };
}

/**
 * The part of a hand-made connection that binds requests to server data: `call` answers those about
 * the data `getSnapshot` names, and the others fail as they do on the real connection.
 */
export function boundRequests(
  getSnapshot: () => { server: { serverId: string; deviceId: string } | null; dataEpoch?: string },
  call: (...args: never[]) => unknown,
) {
  const currentLine = () => lineNow(getSnapshot() as CloudSnapshot);
  return {
    currentLine,
    on: (line: DataLine) => ({
      call: (...args: never[]) => sameLine(line, currentLine()) ? call(...args) : Promise.reject(new CloudDataChangedError()),
    }),
  };
}

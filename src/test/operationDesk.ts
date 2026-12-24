import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { onTestFinished } from 'vitest';
import type { CloudTransport } from '@/core/cloud/client';
import type { DataLine } from '@/core/cloud/dataLine';
import type { Operation, SendResult, StepResult } from '@/core/cloud/operations';

const { createUploadRecords } = createRequire(import.meta.url)('../../electron/cloud/uploadRecords.cjs');
type ShellHost = typeof globalThis & { __ABU_SHELL__?: unknown };

/**
 * A computer with the main process's own record database: `invokeCloud('operations.…')` reaches it,
 * and `transport` writes the requests of records out as the main process does.
 */
export function operationDesk(line: DataLine) {
  mkdirSync(resolve('.agent'), { recursive: true });
  const home = mkdtempSync(resolve('.agent/operation-desk-'));
  let records = createUploadRecords(home);
  let window = { isDestroyed: () => false };
  const host = globalThis as ShellHost;
  const before = host.__ABU_SHELL__;
  const act = <T>(action: string, request: object = {}, sender: object = window): T =>
    JSON.parse(JSON.stringify(records.operations.dispatch(action, request, sender)));
  host.__ABU_SHELL__ = { cloud: async (action: string, request: object) => ({ ok: true, value: act(action, request) }) };
  onTestFinished(() => {
    host.__ABU_SHELL__ = before;
    records.close();
    rmSync(home, { recursive: true });
  });
  return {
    act,
    open: (...operations: object[]) => act<Operation[]>('operations.open', { operations }),
    list: () => act<Operation[]>('operations.list'),
    advance: (op: Operation, change: object) => act<StepResult>('operations.advance', { opId: op.opId, version: op.version, change }),
    /** The application closed and was opened again. */
    restart() {
      window.isDestroyed = () => true;
      window = { isDestroyed: () => false };
      records.close();
      records = createUploadRecords(home);
    },
    transport: (base: CloudTransport): CloudTransport => ({
      async open(server) {
        const link = await base.open(server);
        return {
          ...link,
          async sendRecorded(step, text) {
            const saved: SendResult = records.operations.markSent({ ...step, linkId: 1 }, JSON.parse(text), {
              sender: window, server: line, reads: { dataEpoch: () => line.dataEpoch, version: () => undefined },
            });
            if (saved.sent) await link.send(text);
            return saved;
          },
        };
      },
    }),
  };
}

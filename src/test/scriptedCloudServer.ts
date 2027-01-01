/**
 * A server for the desktop's real `CloudConnection` and `CloudClient`: it answers each request
 * from a script, sends events, and its link can be cut as a network loss cuts it. The desktop's
 * connection states, reconnection and event checks all run as they do against a real server.
 */
import { CloudRpcError, type CloudTransport } from '@/core/cloud/client';
import { CloudConnection } from '@/core/cloud/connection';
import hello from '../../protocol/fixtures/v2/session.hello.response.json';

export type ScriptedAnswer = (params: Record<string, unknown>) => unknown;

/** What an answer throws to cut the link while the request waits for its reply. */
export const CUT = Symbol('cut the link');

export const SCRIPTED_SERVER = { serverId: hello.result.serverId, deviceId: 'office', serverName: 'Server', serverEndpointId: 'endpoint' };

export function scriptedCloudServer(answers: Record<string, ScriptedAnswer>, options: { dataEpoch?: string; deviceId?: string } = {}) {
  let current: { lines: string[][]; ended: boolean; wake?: () => void } | null = null;
  let seq = 0;
  const calls: [string, Record<string, unknown>][] = [];
  const push = (line: object) => {
    if (!current || current.ended) return;
    current.lines.push([JSON.stringify(line)]);
    current.wake?.();
  };
  const cut = () => {
    if (!current) return;
    current.ended = true;
    current.wake?.();
    current = null;
  };
  const transport: CloudTransport = {
    open: async () => {
      const link: { lines: string[][]; ended: boolean; wake?: () => void } = { lines: [], ended: false };
      current = link;
      return {
        async send(line: string) {
          const { id, method, params } = JSON.parse(line) as { id?: number; method: string; params: Record<string, unknown> };
          if (id === undefined) return;
          calls.push([method, params]);
          if (method === 'session.hello') {
            push({ jsonrpc: '2.0', id, result: { ...hello.result, dataEpoch: options.dataEpoch ?? hello.result.dataEpoch } });
            return;
          }
          if (method === 'events.subscribe') {
            push({ jsonrpc: '2.0', id, result: { currentSeq: seq } });
            return;
          }
          const answer = answers[method];
          if (!answer) throw new Error('Unexpected request ' + method);
          try {
            const result = await answer(params);
            if (current === link) push({ jsonrpc: '2.0', id, result });
          } catch (error) {
            if (error === CUT) { if (current === link) cut(); return; }
            if (!(error instanceof CloudRpcError)) throw error;
            if (current === link) push({ jsonrpc: '2.0', id, error: { code: error.code, message: error.message } });
          }
        },
        async read() {
          while (!link.lines.length && !link.ended) await new Promise<void>((resolve) => { link.wake = resolve; });
          return link.lines.shift() ?? { closeCode: null };
        },
        close() {
          link.ended = true;
          link.wake?.();
          if (current === link) current = null;
        },
      };
    },
  };
  return {
    transport,
    calls,
    /** The methods the desktop asked for, in order. */
    methods: () => calls.map(([method]) => method),
    /** Sends an event under the number `at`, the next number by default. */
    emit(type: string, payload: unknown, at = seq + 1) {
      seq = Math.max(seq, at);
      push({ jsonrpc: '2.0', method: 'event', params: { seq: at, type, payload } });
    },
    /** The network drops the link. */
    cut,
    /** The desktop's connection to this server, as the app's own is made. */
    connection(): CloudConnection {
      return new CloudConnection({
        loadServer: async () => ({ ...SCRIPTED_SERVER, deviceId: options.deviceId ?? SCRIPTED_SERVER.deviceId }),
        register: async () => ({ kind: 'offline' }), forgetServer: async () => null,
        transport, cursor: () => ({ load: () => null, save: () => {} }), zones: { cn: null, global: null },
        appVersion: '1', platform: () => 'darwin', newRequestId: () => '00000000-0000-4000-8000-' + String(calls.length).padStart(12, '0'),
      });
    },
  };
}

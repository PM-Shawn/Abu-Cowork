import { RpcErrorCode } from '@abu/protocol';
import { CloudHostError } from '@/core/cloud/bridge';
import type { CloudLink, CloudTransport, PairedServer } from '@/core/cloud/client';
import { CloudConnection, type CloudConnectionDeps } from '@/core/cloud/connection';
import hello from '../../protocol/fixtures/v2/session.hello.response.json';

/** What the server sends back for a request; undefined leaves the request without an answer. */
export type ScriptedReply = { result: unknown } | { error: { code: number; message: string } } | undefined;

/**
 * A cloud server as the computer's link sees it. Only the transport is replaced: the connection
 * and its client are the real ones, with their states, their requests in flight and their
 * reconnecting. `answer` serves every request after the greeting; the link can be dropped (the
 * network is lost) and the server can be out of reach for the attempts that follow.
 */
export function scriptedServer(server: PairedServer) {
  let answer: (method: string, params: Record<string, unknown>) => ScriptedReply | Promise<ScriptedReply> = (method) => {
    throw new Error(`The scripted server has no answer for ${method}`);
  };
  const requests: Array<{ method: string; dataEpoch?: string; params: Record<string, unknown> }> = [];
  let epoch = hello.result.dataEpoch;
  let current: { deliver(line: string): void; end(): void } | null = null;
  let seq = 0;
  let reachable = true;
  const transport: CloudTransport = {
    open: async (): Promise<CloudLink> => {
      if (!reachable) throw new CloudHostError('unreachable', 'The server cannot be reached');
      const queue: string[] = [];
      let ended = false;
      let wake: (() => void) | undefined;
      const link = {
        deliver(line: string) {
          if (ended) return;
          queue.push(line);
          wake?.();
        },
        end() {
          ended = true;
          wake?.();
        },
      };
      current = link;
      const reply = (id: number, body: Exclude<ScriptedReply, undefined>) => link.deliver(JSON.stringify({ jsonrpc: '2.0', id, ...body }));
      return {
        async send(line) {
          if (ended) throw new CloudHostError('closed', 'The link is closed');
          const { id, method, dataEpoch, params } = JSON.parse(line) as { id?: number; method: string; dataEpoch?: string; params: Record<string, unknown> };
          if (id === undefined) return;
          if (method === 'session.hello') return reply(id, { result: { ...hello.result, serverId: server.serverId, dataEpoch: epoch } });
          if (dataEpoch !== epoch) return reply(id, { error: { code: RpcErrorCode.dataEpochChanged, message: 'Other server data' } });
          if (method === 'events.subscribe') return reply(id, { result: { currentSeq: seq } });
          requests.push({ method, dataEpoch, params });
          // The answer comes in its own time: a request the script leaves unanswered was still sent.
          void Promise.resolve().then(() => answer(method, params)).then((body) => { if (body) reply(id, body); });
        },
        async read() {
          while (queue.length === 0 && !ended) await new Promise<void>((resolve) => { wake = resolve; });
          return queue.length > 0 ? queue.splice(0) : { closeCode: null };
        },
        close: () => link.end(),
      };
    },
  };
  return {
    transport,
    /** The requests received after the greeting, oldest first. */
    requests,
    sent: (method: string) => requests.filter((request) => request.method === method).map((request) => request.params),
    answerWith(next: typeof answer) { answer = next; },
    /** The link ends without a word from the server, as when the network is lost. */
    drop() { current?.end(); },
    /** The server holds other data from now on, as after a restored backup, which also ends the link. */
    restore(next: string) { epoch = next; current?.end(); },
    setReachable(value: boolean) { reachable = value; },
    emit(type: string, payload: unknown, conversationId?: string) {
      current?.deliver(JSON.stringify({ jsonrpc: '2.0', method: 'event', params: { seq: ++seq, type, ...(conversationId ? { conversationId } : {}), payload } }));
    },
  };
}

/** The app's connection to `server`, over the scripted server's link. */
export function scriptedConnection(server: PairedServer, transport: CloudTransport, overrides: Partial<CloudConnectionDeps> = {}): CloudConnection {
  return new CloudConnection({
    register: async () => ({ kind: 'offline' }),
    loadServer: async () => server,
    forgetServer: async () => null,
    transport,
    cursor: () => ({ load: () => null, save: () => {} }),
    zones: { cn: null, global: null },
    appVersion: '0.63.0',
    platform: () => 'darwin',
    newRequestId: () => '7d1f0a2e-3c4b-4d5e-8f60-718293a4b5c6',
    ...overrides,
  });
}

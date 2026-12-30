import { ALPN, CAPABILITIES, MIN_CLIENT_PROTOCOL, PROTOCOL_VERSION } from '@abu/protocol';
import { native } from './native';
import type { ServerIdentity } from '../store/identity';
import { getSetting } from '../store/settings';
import type { Store } from '../store/store';
import { registerCoreMethods } from './coreMethods';
import { createEventLog, type EventLog } from './events';
import type { GateClient } from './gate';
import { createHttpConnectionHandler, type BrowserConnectionHandler } from './https';
import { IdempotencyCache } from './idempotency';
import { LinkServer, MethodRouter, SessionRegistry, type ServerVersions } from './session';
import { TransferRegistry } from './transfers';

export function defaultVersions(serverVersion: string): ServerVersions {
  return { serverVersion, protocolVersion: PROTOCOL_VERSION, minClientProtocol: MIN_CLIENT_PROTOCOL, capabilities: CAPABILITIES };
}

export interface LinkServices {
  endpointId: string;
  router: MethodRouter;
  registry: SessionRegistry;
  events: EventLog;
  transfers: TransferRegistry;
  stop(): Promise<void>;
}

/**
 * Binds the server's iroh endpoint (UDP `bindPort`, the same number as the TCP pairing entry)
 * and starts answering sessions, bulk transfers and forwarded browser connections.
 */
export async function startLinkServices(input: {
  store: Store;
  identity: ServerIdentity;
  versions: ServerVersions;
  bindPort: number;
  gate: () => GateClient | undefined;
  trialPending?: () => boolean;
  browser?: () => BrowserConnectionHandler | undefined;
  leaveDevices?: (deviceIds: readonly string[]) => void;
}): Promise<LinkServices> {
  const gate = input.gate();
  const relayUrls = gate ? [gate.config.relayUrl] : [];
  const endpoint = await native.LinkEndpoint.bind({
    secretKey: input.identity.endpointKey.seed,
    relayUrls,
    alpns: [ALPN.session, ALPN.bulk, ALPN.http],
    bindPort: input.bindPort,
    disableRelay: relayUrls.length === 0,
  });
  if (endpoint.endpointId !== input.identity.endpointId) throw new Error('iroh derived a different EndpointId from the server key');

  const router = new MethodRouter();
  const registry = new SessionRegistry(input.trialPending);
  const events = createEventLog(input.store);
  const transfers = new TransferRegistry(input.store.now);
  registerCoreMethods(router, { store: input.store, registry, transfers, gate: input.gate, leaveDevices: input.leaveDevices });
  const server = new LinkServer({
    endpoint,
    store: input.store,
    identity: input.identity,
    versions: input.versions,
    events,
    router,
    registry,
    idempotency: new IdempotencyCache(input.store),
    transfers,
    gateEndpointId: () => getSetting(input.store, 'gateEndpointId'),
    http: createHttpConnectionHandler(input.browser ?? (() => undefined)),
  });
  server.start();
  return { endpointId: endpoint.endpointId, router, registry, events, transfers, stop: () => server.stop() };
}

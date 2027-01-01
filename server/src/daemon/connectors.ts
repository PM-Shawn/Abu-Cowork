import { createHash, randomUUID } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { methods } from '@abu/protocol';
import type { DeviceToolDefinition } from '@abu/protocol/worker';
import type { z } from 'zod';
import { cancelledBy, CONNECTOR_ENVIRONMENT_PREFIX, connectorEnvironmentLimits, proxyEnvironment, throwFailures, withCleanup, type EnvHandle, type ExecSession } from '../env/driver';
import { permittedAddresses } from '../env/egressProxy';
import { selectProbeDriver } from '../env/select';
import type { Store } from '../store/store';
import type { SelectConnectorDriver } from './runConnectors';

type ProbeMethod = typeof methods['connectors.probe'];
export type Connector = z.output<ProbeMethod['params']>['connector'];
export type StdioConnector = Extract<Connector, { transport: 'stdio' }>;
export type HttpConnector = Extract<Connector, { transport: 'http' }>;
type ProbeOutcome = z.output<ProbeMethod['result']>;
export type ConnectorProbe = (connector: Connector) => Promise<ProbeOutcome>;
export type DeviceConnectors = NonNullable<z.output<typeof methods['migration.apply']['params']>['deviceTools']>;

/** How long a connector may take to start and list its tools, in a probe and at a run's start. */
export const PROBE_TIMEOUT_MS = 60_000;
export { cancelledBy, CONNECTOR_ENVIRONMENT_PREFIX };
const STDIO_PROBE_BYTES = 8 * 1024 * 1024;

export function replaceDeviceTools(store: Store, deviceId: string, entries: DeviceConnectors): void {
  store.transaction(() => {
    store.db.prepare('DELETE FROM device_connectors WHERE owner_device_id = ?').run(deviceId);
    const insert = store.db.prepare(`
      INSERT INTO device_connectors (owner_device_id, connector_id, name, reason, tools) VALUES (?, ?, ?, ?, ?)
    `);
    for (const entry of entries) insert.run(deviceId, entry.connectorId, entry.name, entry.reason, JSON.stringify(entry.tools));
  });
}

function deviceToolRoutes(store: Store) {
  const rows = store.db.prepare(`
    SELECT device_connectors.tools, devices.id, devices.name FROM device_connectors
    JOIN devices ON devices.id = device_connectors.owner_device_id
    WHERE devices.removed_at IS NULL
    ORDER BY devices.id, device_connectors.connector_id
  `).all() as { tools: string; id: string; name: string }[];
  const definitions: DeviceToolDefinition[] = rows.flatMap(row => (JSON.parse(row.tools) as DeviceConnectors[number]['tools']).map(tool => ({
      ...tool, description: `${tool.description} (${row.name})`,
      location: 'device' as const, deviceId: row.id, externalEffect: 'always' as const,
  })));
  const unique = new Map(definitions.map(tool => [JSON.stringify([tool.deviceId, tool.name]), tool]));
  return Array.from(unique, ([identity, tool]) => {
    const suffix = createHash('sha256').update(identity).digest('hex').slice(0, 12);
    const prefix = tool.name.slice(0, 44).replace(/[^a-zA-Z0-9_-]/gu, '_');
    const name = `device_${prefix}_${suffix}`;
    return { tool: { ...tool, name }, localName: tool.name };
  });
}

export function listDeviceTools(store: Store): DeviceToolDefinition[] {
  return deviceToolRoutes(store).map(route => route.tool);
}

export function resolveDeviceToolName(store: Store, deviceId: string, workerName: string): string | undefined {
  return deviceToolRoutes(store).find(({ tool }) => tool.deviceId === deviceId && tool.name === workerName)?.localName;
}

export function createConnectorProbe(deps: {
  resolve(host: string): Promise<string[]>;
  stdio(connector: StdioConnector, signal: AbortSignal, remaining: () => number): Promise<boolean>;
}): ConnectorProbe {
  const local = (reason: string): ProbeOutcome => ({ status: 'localOnly', reason });
  const ready: ProbeOutcome = { status: 'ready' };
  return async connector => {
    const abort = new AbortController();
    const end = performance.now() + PROBE_TIMEOUT_MS;
    const remaining = () => Math.max(0, Math.ceil(end - performance.now()));
    const deadline = Promise.withResolvers<ProbeOutcome>();
    const timer = setTimeout(() => {
      deadline.resolve(local('timeout'));
      abort.abort();
    }, PROBE_TIMEOUT_MS);
    const classify = async (): Promise<ProbeOutcome> => {
      if (connector.transport === 'stdio') {
        const success = await deps.stdio(connector, abort.signal, remaining);
        if (abort.signal.aborted || remaining() === 0) return local('timeout');
        return success ? ready : local('startupFailed');
      }
      const url = new URL(connector.url);
      if (!['http:', 'https:'].includes(url.protocol)) return local('unsupportedAddress');
      const host = url.hostname.replace(/^\[|\]$/gu, '').toLowerCase().replace(/\.$/u, '');
      if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return local('privateAddress');
      const addresses = isIP(host) ? [host] : await deps.resolve(host);
      const allowed = permittedAddresses(addresses, []);
      return addresses.length > 0 && allowed.length === addresses.length ? ready : local('privateAddress');
    };
    try {
      return connector.transport === 'stdio' ? await classify() : await Promise.race([classify(), deadline.promise]);
    } catch (failure) {
      if (connector.transport === 'stdio') throw failure;
      console.error('[connectors] HTTP connector probe failed');
      return local('probeFailed');
    } finally {
      clearTimeout(timer);
    }
  };
}

/** A connector environment: no task folder, the connector image of `imageVersion`, capped at 1 CPU and 1 GiB. */
export function connectorEnvironment(id: string, imageVersion: string) {
  return { workspace: { kind: 'empty' as const, id }, imageVersion, imageKind: 'connector' as const, limits: connectorEnvironmentLimits() };
}

// A daemon's probes and runs share one budget, even after a run releases its worker slot.
const environments = new Map<string, Map<string, symbol>>();

export function connectorEnvironmentCount(dataDir: string): number {
  return environments.get(dataDir)?.size ?? 0;
}

export function connectorEnvironmentOwner(dataDir: string, id: string): symbol | undefined {
  return environments.get(dataDir)?.get(id);
}

export function releaseConnectorEnvironment(dataDir: string, id: string, owner: symbol | undefined): void {
  const ids = environments.get(dataDir);
  if (!owner || ids?.get(id) !== owner) return;
  ids.delete(id);
  if (!ids.size) environments.delete(dataDir);
}

export function reserveConnectorEnvironment(dataDir: string) {
  const ids = environments.get(dataDir) ?? new Map<string, symbol>();
  const id = CONNECTOR_ENVIRONMENT_PREFIX + randomUUID();
  if (ids.has(id)) throw new Error('Connector environment already reserved');
  const owner = Symbol(id);
  ids.set(id, owner);
  environments.set(dataDir, ids);
  let created = false;
  return {
    id,
    get held() { return connectorEnvironmentOwner(dataDir, id) === owner; },
    releaseUnused() { if (!created) releaseConnectorEnvironment(dataDir, id, owner); },
    async use<T>(env: EnvHandle, run: () => Promise<T>) {
      created = true;
      return withCleanup(run, async () => {
        await env.destroy();
        releaseConnectorEnvironment(dataDir, id, owner);
      });
    },
  };
}

/** Starts a stdio connector in its environment; its credentials reach that process alone. */
export function startStdioConnector(env: EnvHandle, connector: StdioConnector): ExecSession {
  return env.exec([connector.command, ...connector.args ?? []], {
    cwd: '/workspace', env: { ...connector.env, ...proxyEnvironment }, stdin: true,
  });
}

/** The SDK can initiate close itself without awaiting it. Keep its result for the session owner. */
export function connectorSession(transport: Transport, signal: AbortSignal, remaining: () => number) {
  const client = new Client({ name: 'Abu', version: '1.0.0' });
  const closeTransport = transport.close.bind(transport);
  let closing: Promise<PromiseSettledResult<void>[]> | undefined;
  const disconnect = () => closing ??= Promise.allSettled([Promise.try(closeTransport)]);
  transport.close = async () => { await disconnect(); };

  // The SDK's request signal covers neither the SSE endpoint nor the initialized notification.
  async function duringStartup<T>(start: () => Promise<T>): Promise<T> {
    signal.throwIfAborted();
    const cancelled = Promise.withResolvers<never>();
    const abort = () => {
      cancelled.reject(signal.reason);
      void disconnect();
    };
    signal.addEventListener('abort', abort, { once: true });
    try {
      return await Promise.race([start(), cancelled.promise]);
    } finally {
      signal.removeEventListener('abort', abort);
      if (signal.aborted) await disconnect();
    }
  }

  return {
    client,
    connect: () => duringStartup(() => client.connect(transport, { timeout: remaining() })),
    listTools: () => duringStartup(() => client.listTools({}, { timeout: remaining() })),
    disconnect,
    async close() { throwFailures(await disconnect()); },
  };
}

/** An MCP client and its transport over the streams of a connector process in its environment. */
export function stdioClient(process: ExecSession, signal: AbortSignal, remaining: () => number) {
  const stdin = process.stdin;
  if (!stdin) throw new Error('Connector environment did not open stdin');
  // The SDK's stream-backed stdio transport also works on the client side of existing streams.
  const transport = new StdioServerTransport(process.stdout, stdin, { maxBufferSize: STDIO_PROBE_BYTES });
  process.stderr.resume();
  const session = connectorSession(transport, signal, remaining);
  // The transport leaves errors of its output to the caller. A program the environment could not
  // start fails the first write, and the session ends with this connector alone.
  stdin.on('error', session.disconnect);
  void process.exit.then(session.disconnect, session.disconnect);
  return session;
}

export async function probeStdioSession(process: ExecSession, signal: AbortSignal, remaining = () => PROBE_TIMEOUT_MS): Promise<boolean> {
  const session = stdioClient(process, signal, remaining);
  try {
    return await session.connect()
      .then(session.listTools)
      .then(() => true, () => false);
  } finally {
    await session.close();
  }
}

/**
 * Stdio connectors start in the connector image of `imageVersion`, the version of the task image.
 * A daemon started without task environments (`imageVersion` undefined) runs no connector, as a host with no driver.
 */
export function serverConnectorProbe(store: Pick<Store, 'dataDir'>, imageVersion: string | undefined, select: SelectConnectorDriver = selectProbeDriver): ConnectorProbe {
  return createConnectorProbe({
    resolve: host => lookup(host, { all: true }).then(records => records.map(record => record.address), () => []),
    async stdio(connector, signal, remaining) {
      if (imageVersion === undefined) return false;
      const driver = await select(signal, remaining, store.dataDir).then(value => value, (failure: unknown) => {
        if (cancelledBy(signal, failure)) return null;
        throw failure;
      });
      if (!driver || signal.aborted || remaining() === 0) return false;
      const reservation = reserveConnectorEnvironment(store.dataDir);
      const { id } = reservation;
      return driver.withProbeDirectories(store.dataDir, id, async () => {
        if (signal.aborted || remaining() === 0) return false;
        const env = await driver.create(id, connectorEnvironment(id, imageVersion), signal).then(handle => handle, (failure: unknown) => {
          reservation.releaseUnused();
          if (cancelledBy(signal, failure)) return null;
          // Without its environment the server cannot start the connector, so it stays on the desktop
          // that has it and the rest of the migration goes on (S2 「只能在这台电脑上用」).
          console.error(`[connectors] connector environment ${id} could not be created: ${failure instanceof Error ? failure.message : String(failure)}`);
          return null;
        });
        if (!env) return false;
        return reservation.use(env, async () => {
          if (signal.aborted || remaining() === 0) return false;
          return await probeStdioSession(startStdioConnector(env, connector), signal, remaining);
        });
      }).finally(reservation.releaseUnused);
    },
  });
}

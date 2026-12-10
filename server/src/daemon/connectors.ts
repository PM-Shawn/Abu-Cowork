import { createHash, randomUUID } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { mkdirSync, rmSync } from 'node:fs';
import { isIP } from 'node:net';
import { totalmem } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { methods } from '@abu/protocol';
import type { DeviceToolDefinition } from '@abu/protocol/worker';
import type { z } from 'zod';
import { environmentLimits, proxyEnvironment, type ExecSession } from '../env/driver';
import { permittedAddresses } from '../env/egressProxy';
import { selectEnvDriver } from '../env/select';
import type { Store } from '../store/store';

type ProbeMethod = typeof methods['connectors.probe'];
export type Connector = z.output<ProbeMethod['params']>['connector'];
type StdioConnector = Extract<Connector, { transport: 'stdio' }>;
type ProbeOutcome = z.output<ProbeMethod['result']>;
export type ConnectorProbe = (connector: Connector) => Promise<ProbeOutcome>;
export type DeviceConnectors = NonNullable<z.output<typeof methods['migration.apply']['params']>['deviceTools']>;

const PROBE_TIMEOUT_MS = 60_000;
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
  stdio(connector: StdioConnector, signal: AbortSignal): Promise<boolean>;
}): ConnectorProbe {
  const local = (reason: string): ProbeOutcome => ({ status: 'localOnly', reason });
  const ready: ProbeOutcome = { status: 'ready' };
  return async connector => {
    const abort = new AbortController();
    const deadline = Promise.withResolvers<ProbeOutcome>();
    const timer = setTimeout(() => {
      deadline.resolve(local('timeout'));
      abort.abort();
    }, PROBE_TIMEOUT_MS);
    const classify = async (): Promise<ProbeOutcome> => {
      if (connector.transport === 'stdio') {
        return await deps.stdio(connector, abort.signal) ? ready : local('startupFailed');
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
      return await Promise.race([classify(), deadline.promise]);
    } finally {
      clearTimeout(timer);
    }
  };
}

export async function probeStdioSession(process: ExecSession, signal: AbortSignal): Promise<boolean> {
  const stdin = process.stdin;
  if (!stdin) throw new Error('Connector environment did not open stdin');
  // The SDK's stream-backed stdio transport also works on the client side of existing streams.
  const transport = new StdioServerTransport(process.stdout, stdin, { maxBufferSize: STDIO_PROBE_BYTES });
  const client = new Client({ name: 'Abu', version: '1.0.0' });
  process.stderr.resume();
  const close = () => transport.close();
  void process.exit.then(close, close);
  try {
    return await client.connect(transport, { signal, timeout: PROBE_TIMEOUT_MS })
      .then(() => client.listTools({}, { signal, timeout: PROBE_TIMEOUT_MS }))
      .then(() => true, () => false);
  } finally {
    await client.close();
  }
}

export function serverConnectorProbe(store: Store): ConnectorProbe {
  return createConnectorProbe({
    resolve: host => lookup(host, { all: true }).then(records => records.map(record => record.address), () => []),
    async stdio(connector, signal) {
      const id = `connector-${randomUUID()}`;
      const workspace = join(store.dataDir, 'workspaces', id);
      const skills = join(store.dataDir, 'envs', id, 'skills');
      const driver = selectEnvDriver();
      mkdirSync(workspace, { recursive: true, mode: 0o770 });
      mkdirSync(skills, { recursive: true, mode: 0o770 });
      try {
        const env = await driver.create(id, {
          workspace: { kind: 'empty', id },
          imageVersion: process.env.ABU_CONNECTOR_IMAGE_VERSION ?? 'connector',
          limits: environmentLimits(totalmem()),
        });
        try {
          if (signal.aborted) return false;
          const child = env.exec([connector.command, ...connector.args ?? []], {
            cwd: '/workspace', env: { ...connector.env, ...proxyEnvironment }, stdin: true,
          });
          return await probeStdioSession(child, signal);
        } finally {
          await env.destroy();
        }
      } finally {
        rmSync(workspace, { recursive: true, force: true });
      }
    },
  });
}

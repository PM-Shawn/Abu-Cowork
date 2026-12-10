import { createHash, createPublicKey, verify } from 'node:crypto';
import dns from 'node:dns/promises';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { duplexPair } from 'node:stream';
import { createInterface } from 'node:readline';
import { Pkcs10CertificateRequest, X509CertificateGenerator } from '@peculiar/x509';
import { base64urlnopad } from '@scure/base';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { GateClient } from '../link/gate';
import { endpointIdOf, generateEd25519 } from '../link/keys';
import { RpcFailure } from '../link/rpcFailure';
import { ACME_RETRY_DELAY_MS, WebhookTls } from './tls';
import { CloudClient } from '@/core/cloud/client';
import { createServerIdentity } from '../store/identity';
import { testStore } from '../testing/fixtures';
import { newRequestId, memoryCursor } from '../testing/linkFixture';
import { registerDevice } from '../store/devices';
import { defaultVersions } from '../link/services';
import { MethodRouter, Session, SessionRegistry } from '../link/session';
import { createEventLog } from '../link/events';
import { IdempotencyCache } from '../link/idempotency';
import { TransferRegistry } from '../link/transfers';
import { createCloudFolders, registerCloudFolderMethods } from '../daemon/cloudFolders';
import { registerAutomationMethods } from './schedules';
import { SqliteSchedules, SqliteTriggers } from './stores';

const zone = 'example.test';
const host = `scheduler.${zone}`;
const generation = 2;
const day = 86_400_000;
const start = 1_800_000_000_000;
const challengeToken = 'test-dns-challenge';
let signingKey: CryptoKey;
let dataDir: string;

beforeAll(async () => {
  const ca = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  signingKey = ca.privateKey;
});

beforeEach(() => {
  mkdirSync('.agent', { recursive: true });
  dataDir = mkdtempSync(join('.agent', 'webhook-acme-'));
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

interface DnsAction {
  type: string;
  host: string;
  generation: number;
  value: string;
  remove: boolean;
}

async function startAuthority() {
  const addressKey = generateEd25519();
  const state = { now: start, orders: 0, denyChallenge: false };
  const updates: DnsAction[] = [];
  const txt = new Set<string>();
  const subjects: string[] = [];
  let certificate = '';
  let expectedTxt: string;
  let nonce = 0;
  vi.spyOn(dns, 'resolveCname').mockResolvedValue([]);
  vi.spyOn(dns, 'resolveTxt').mockImplementation(async name => name === `_acme-challenge.${host}` ? [...txt].map(value => [value]) : []);

  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks).toString('utf8');
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json', 'replay-nonce': `nonce-${++nonce}` });
      res.end(JSON.stringify(data));
    };
    const acmeUrl = (path: string) => `${origin}${path}`;
    switch (req.url) {
      case '/directory':
        return json(200, { newNonce: acmeUrl('/nonce'), newAccount: acmeUrl('/account'), newOrder: acmeUrl('/order') });
      case '/nonce':
        return json(200, {});
      case '/account': {
        const { jwk } = decodeSignedPart(JSON.parse(body).protected);
        const thumbprint = createHash('sha256').update(JSON.stringify(jwk)).digest('base64url');
        expectedTxt = createHash('sha256').update(`${challengeToken}.${thumbprint}`).digest('base64url');
        res.setHeader('location', acmeUrl('/account/1'));
        return json(201, { status: 'valid' });
      }
      case '/order': {
        const { identifiers } = decodeSignedPart(JSON.parse(body).payload);
        subjects.push(String((identifiers as { value: string }[])[0].value));
        state.orders += 1;
        res.setHeader('location', acmeUrl(`/order/${state.orders}`));
        return json(201, { status: 'pending', authorizations: [acmeUrl('/authz')], finalize: acmeUrl('/finalize') });
      }
      case '/authz':
        return json(200, {
          status: 'pending', identifier: { type: 'dns', value: host },
          challenges: [{ type: 'dns-01', status: 'pending', url: acmeUrl('/challenge'), token: challengeToken }],
        });
      case '/challenge':
        return state.denyChallenge || !txt.has(expectedTxt)
          ? json(400, { detail: 'DNS validation rejected' })
          : json(200, { status: 'valid' });
      case '/finalize': {
        const { csr } = decodeSignedPart(JSON.parse(body).payload);
        const request = new Pkcs10CertificateRequest(Buffer.from(String(csr), 'base64url'));
        const cert = await X509CertificateGenerator.create({
          serialNumber: state.orders.toString(16).padStart(2, '0'), subject: request.subject, issuer: 'CN=ACME Test CA',
          publicKey: request.publicKey, signingKey, extensions: request.extensions,
          notBefore: new Date(state.now - day), notAfter: new Date(state.now + 90 * day),
        });
        certificate = cert.toString('pem');
        return json(200, { status: 'valid', certificate: acmeUrl('/certificate') });
      }
      case '/certificate':
        res.writeHead(200, { 'content-type': 'application/pem-certificate-chain' });
        return res.end(certificate);
      case '/v1/acme': {
        const { message, signature } = JSON.parse(body) as { message: string; signature: string };
        const { publicKey, zone: signedZone, action } = JSON.parse(message) as { publicKey: string; zone: string; action: DnsAction };
        const signer = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: base64urlnopad.encode(addressKey.publicKey) }, format: 'jwk' });
        const trusted = publicKey === endpointIdOf(addressKey.publicKey) && signedZone === zone &&
          verify(null, Buffer.from(`abu-gate/1\n${message}`), signer, Buffer.from(signature, 'base64url'));
        if (!trusted || action.host !== host || action.generation !== generation || action.type !== 'acme') return json(403, { error: 'bad signature or address' });
        updates.push(action);
        if (action.remove) txt.delete(action.value);
        else txt.add(action.value);
        return json(200, {});
      }
      default:
        return json(404, { detail: 'Unknown endpoint' });
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const config = { zone, managementUrl: origin, relayUrl: '', pairHost: '', pairPort: 0, pairTls: false };
  const gate = new GateClient(config, generateEd25519(), () => state.now);
  const tls = () => new WebhookTls({ dataDir, now: () => state.now, address: () => ({ gate, host, generation, addressKey }), directoryUrl: `${origin}/directory` });
  const close = () => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return { tls, state, updates, subjects, close };
}

function decodeSignedPart(part: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as Record<string, unknown>;
}

it('returns the ACME refusal to the paired desktop without saving the trigger, then returns a stable HTTPS webhook URL on success', async () => {
  const authority = await startAuthority();
  const manager = authority.tls();
  const { store, dispose } = testStore();
  const identity = createServerIdentity(store);
  const device = registerDevice(store, { publicKey: 'desktop', name: 'Office', type: 'desktop', appVersion: '0.63.0', protocolVersion: 1 });
  const [desktop, server] = duplexPair();
  const incoming = server[Symbol.asyncIterator]();
  const readLines = createInterface({ input: desktop })[Symbol.asyncIterator]();
  const sessionStream = {
    read: async () => { const next = await incoming.next(); return next.done ? null : next.value; },
    write: async (bytes: Uint8Array) => { server.write(bytes); },
  };
  const router = new MethodRouter();
  const session = new Session({ acceptBi: async () => sessionStream } as never, device, {
    store, identity, versions: defaultVersions('0.63.0'), events: createEventLog(store),
    router, registry: new SessionRegistry(), idempotency: new IdempotencyCache(store),
  });
  const serving = session.run();
  const transport = { open: async () => ({
    send: async (line: string) => { desktop.write(line); },
    read: async () => { const next = await readLines.next(); return next.done ? { closeCode: 0 } : [next.value]; },
    close: () => { desktop.end(); server.end(); },
  }) };
  const client = new CloudClient({ server: { serverId: identity.serverId, serverEndpointId: identity.endpointId,
    serverName: identity.name, deviceId: device.deviceId }, transport, cursor: memoryCursor(),
    appVersion: '0.63.0', platform: 'darwin', onReset: () => {} });
  const triggers = new SqliteTriggers(store);
  registerAutomationMethods(router, { schedules: new SqliteSchedules(store), triggers,
    origin: () => 'https://' + host, ensureCertificate: () => manager.ensureCertificate(), sourcesChanged: () => {}, checkSource: () => {} });
  registerCloudFolderMethods(router, createCloudFolders(store, new TransferRegistry(store.now)));
  const trigger = {
    id: 'monitor', name: 'Monitor', status: 'active', location: 'cloud', timezone: 'UTC',
    source: { type: 'http' }, filter: { type: 'always' }, action: { prompt: 'Report' },
    debounce: { enabled: false, windowSeconds: 10 }, totalRuns: 0, createdAt: 1, updatedAt: 2, runs: [],
  } as const;
  try {
    expect(await client.connect()).toBe('connected');
    expect(authority.state.orders).toBe(0);
    authority.state.denyChallenge = true;
    const save = { trigger: { ...trigger, runs: [] }, clientRequestId: newRequestId() };
    await expect(client.call('triggers.upsert', save)).rejects.toThrow(/DNS validation rejected/);
    expect(await client.call('triggers.list', {})).toEqual({ items: [] });
    authority.state.denyChallenge = false;
    await expect(client.call('triggers.upsert', save)).rejects.toThrow(/DNS validation rejected/);
    await expect(client.call('triggers.upsert', { ...save, clientRequestId: newRequestId() })).rejects.toThrow(/DNS validation rejected/);
    expect(authority.state.orders).toBe(1);
    authority.state.now += ACME_RETRY_DELAY_MS;
    await client.call('triggers.adopt', { ...save, clientRequestId: newRequestId() });
    const { url } = await client.call('triggers.webhookUrl', { triggerId: trigger.id });
    expect(new URL(url).origin).toBe('https://' + host);
    expect(new URL(url).pathname).toMatch(/^\/hooks\/monitor\/[A-Za-z0-9_-]{43}$/u);
    await client.call('triggers.upsert', { ...save, clientRequestId: newRequestId() });
    expect(await client.call('triggers.webhookUrl', { triggerId: trigger.id })).toEqual({ url });
    expect(authority.state.orders).toBe(2);
    await client.call('triggers.release', { triggerId: trigger.id, clientRequestId: newRequestId() });
    await client.call('triggers.adopt', { ...save, clientRequestId: newRequestId() });
    await expect(client.call('triggers.delete', { triggerId: trigger.id, releasedOnly: true, clientRequestId: newRequestId() })).rejects.toThrow('runs in the cloud');
    expect((await client.call('triggers.list', {})).items[0]?.location).toBe('cloud');
    store.db.prepare('INSERT INTO cloud_folders (id,name,created_at) VALUES (?,?,?)').run('reports', 'Reports', 1);
    expect(await client.call('cloudFolders.list', {})).toEqual({ items: [{ id: 'reports', name: 'Reports', createdAt: 1 }] });
  } finally {
    client.close();
    await serving;
    session.dispose();
    dispose();
    await authority.close();
  }
});

it('only orders on first demand and shares concurrent requests for a certificate', async () => {
  const { tls, state, updates, subjects, close } = await startAuthority();
  try {
    const manager = tls();
    await expect(manager.renewIfDue()).resolves.toBe(false);
    expect(manager.context()).toBeUndefined();
    expect(state.orders).toBe(0);
    expect(existsSync(join(dataDir, 'tls'))).toBe(false);

    await Promise.all([manager.ensureCertificate(), manager.ensureCertificate()]);
    await tls().ensureCertificate();
    expect(tls().context()).toBeDefined();
    expect(state.orders).toBe(1);
    expect(subjects).toEqual([host]);
    expect(updates).toEqual([
      { type: 'acme', host, generation, value: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/u), remove: false },
      { ...updates[0], remove: true },
    ]);
  } finally {
    await close();
  }
});

it('returns the ACME failure, removes the challenge record, and orders again only an hour after the failure', async () => {
  const { tls, state, updates, close } = await startAuthority();
  try {
    const manager = tls();
    state.denyChallenge = true;
    await expect(manager.ensureCertificate()).rejects.toBeInstanceOf(RpcFailure);
    expect(updates.map(action => action.remove)).toEqual([false, true]);
    expect(manager.context()).toBeUndefined();
    state.denyChallenge = false;
    state.now += ACME_RETRY_DELAY_MS - 1;
    await expect(manager.ensureCertificate()).rejects.toThrow('DNS validation rejected');
    expect(state.orders).toBe(1);
    state.now += 1;
    await manager.ensureCertificate();
    expect(state.orders).toBe(2);
    expect(manager.context()).toBeDefined();
  } finally {
    await close();
  }
});

it('renews at 30 days and keeps serving the valid certificate when a renewal fails', async () => {
  const { tls, state, close } = await startAuthority();
  try {
    await tls().ensureCertificate();
    const restarted = tls();
    const initial = restarted.context();
    state.now = start + 59 * day;
    await expect(restarted.renewIfDue()).resolves.toBe(false);
    expect(state.orders).toBe(1);

    state.now += day;
    state.denyChallenge = true;
    await expect(restarted.renewIfDue()).rejects.toThrow('DNS validation rejected');
    expect(restarted.context()).toBe(initial);
    expect(state.orders).toBe(2);
    await expect(restarted.renewIfDue()).resolves.toBe(false);
    expect(state.orders).toBe(2);

    state.now += day;
    state.denyChallenge = false;
    await expect(restarted.renewIfDue()).resolves.toBe(true);
    expect(state.orders).toBe(3);
    expect(restarted.context()).toBeDefined();
    expect(restarted.context()).not.toBe(initial);
  } finally {
    await close();
  }
});

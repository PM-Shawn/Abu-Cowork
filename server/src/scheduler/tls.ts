import { createHash, generateKeyPairSync, randomUUID, X509Certificate } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createSecureContext, type SecureContext } from 'node:tls';
import { RpcErrorCode } from '@abu/protocol';
import { axios, Client, crypto as acmeCrypto, directory } from 'acme-client';
import { z } from 'zod';
import type { GateClient } from '../link/gate';
import type { Ed25519Key } from '../link/keys';
import { RpcFailure } from '../link/rpcFailure';
import type { Clock } from '../store/store';

const DAY_MS = 86_400_000;
const RENEWAL_WINDOW_MS = 30 * DAY_MS;
/**
 * After a failed order, saving a webhook trigger answers with that failure for an hour and
 * orders nothing: Let's Encrypt allows 5 failed validations per host and hour, and repeated
 * saves would otherwise spend them and lock the address out.
 */
export const ACME_RETRY_DELAY_MS = 60 * 60_000;
const bundleSchema = z.strictObject({ key: z.string(), cert: z.string() });
type CertificateBundle = z.infer<typeof bundleSchema>;

axios.defaults.timeout = 15_000;

interface RegisteredAddress {
  gate: GateClient;
  addressKey: Ed25519Key;
  host: string;
  generation: number;
}

interface Certificate {
  context: SecureContext;
  validFrom: number;
  validUntil: number;
}

interface WebhookTlsOptions {
  dataDir: string;
  now: Clock;
  address: () => RegisteredAddress | undefined;
  directoryUrl?: string;
}

function readCertificate(bundle: CertificateBundle, host: string): Certificate {
  const cert = new X509Certificate(bundle.cert);
  if (!cert.checkHost(host, { subject: 'never', wildcards: false })) throw new Error(`Certificate does not cover ${host}`);
  return {
    context: createSecureContext({ ...bundle, minVersion: 'TLSv1.2' }),
    validFrom: cert.validFromDate.getTime(),
    validUntil: cert.validToDate.getTime(),
  };
}

function currentlyValid(certificate: Certificate | undefined, now: number): certificate is Certificate {
  return certificate !== undefined && now >= certificate.validFrom && now < certificate.validUntil;
}

function errorDetail(error: unknown): string {
  if (!(error instanceof Error)) return 'Unknown ACME error';
  return error.message.replace(/\s+/gu, ' ').trim().slice(0, 500) || 'Unknown ACME error';
}

/** A certificate is created on demand and its private key stays on this server. */
export class WebhookTls {
  private readonly tlsDir: string;
  private readonly directoryUrl: string;
  private readonly options: WebhookTlsOptions;
  private readonly certificates = new Map<string, Certificate>();
  private readonly issuing = new Map<string, Promise<void>>();
  private readonly renewalAttempts = new Map<string, number>();
  /** The last failed order of each host, while it answers new requests. */
  private readonly failures = new Map<string, { at: number; detail: string }>();

  constructor(options: WebhookTlsOptions) {
    this.options = options;
    this.tlsDir = join(options.dataDir, 'tls');
    this.directoryUrl = options.directoryUrl ?? directory.letsencrypt.production;
  }

  context(): SecureContext | undefined {
    const address = this.options.address();
    if (!address) return undefined;
    const certificate = this.load(address.host);
    return currentlyValid(certificate, this.options.now()) ? certificate.context : undefined;
  }

  async ensureCertificate(): Promise<void> {
    const address = this.options.address();
    if (!address) throw new RpcFailure(RpcErrorCode.invalidParams, 'A registered server address is required for webhook callbacks');
    const now = this.options.now();
    if (currentlyValid(this.load(address.host), now)) return;
    const failure = this.failures.get(address.host);
    if (failure && now - failure.at < ACME_RETRY_DELAY_MS) {
      throw new RpcFailure(RpcErrorCode.certificateFailed, `Webhook certificate request failed: ${failure.detail}`);
    }
    try {
      await this.issue(address);
      this.failures.delete(address.host);
    } catch (error) {
      const detail = errorDetail(error);
      this.failures.set(address.host, { at: now, detail });
      throw new RpcFailure(RpcErrorCode.certificateFailed, `Webhook certificate request failed: ${detail}`);
    }
  }

  async renewIfDue(): Promise<boolean> {
    const address = this.options.address();
    if (!address) return false;
    const certificate = this.load(address.host);
    if (!certificate) return false;
    const now = this.options.now();
    if (certificate.validUntil - now > RENEWAL_WINDOW_MS) return false;
    const previous = this.renewalAttempts.get(address.host);
    if (previous !== undefined && now - previous < DAY_MS) return false;
    this.renewalAttempts.set(address.host, now);
    await this.issue(address);
    return true;
  }

  private bundlePath(host: string): string {
    return join(this.tlsDir, `${createHash('sha256').update(host).digest('hex')}.json`);
  }

  private load(host: string): Certificate | undefined {
    const existing = this.certificates.get(host);
    if (existing) return existing;
    const path = this.bundlePath(host);
    if (!existsSync(path)) return undefined;
    const bundle = bundleSchema.parse(JSON.parse(readFileSync(path, 'utf8')));
    const certificate = readCertificate(bundle, host);
    this.certificates.set(host, certificate);
    return certificate;
  }

  private accountKey(): Buffer {
    mkdirSync(this.tlsDir, { recursive: true, mode: 0o700 });
    const path = join(this.tlsDir, 'acme-account.pem');
    if (existsSync(path)) return readFileSync(path);
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const key = Buffer.from(privateKey.export({ type: 'pkcs8', format: 'pem' }));
    writeFileSync(path, key, { mode: 0o600, flag: 'wx' });
    return key;
  }

  private issue(address: RegisteredAddress): Promise<void> {
    const existing = this.issuing.get(address.host);
    if (existing) return existing;
    const task = this.requestCertificate(address).finally(() => this.issuing.delete(address.host));
    this.issuing.set(address.host, task);
    return task;
  }

  private async requestCertificate({ gate, addressKey, host, generation }: RegisteredAddress): Promise<void> {
    const client = new Client({ directoryUrl: this.directoryUrl, accountKey: this.accountKey() });
    await client.createAccount({ termsOfServiceAgreed: true });
    const key = await acmeCrypto.createPrivateEcdsaKey();
    const [, csr] = await acmeCrypto.createCsr({ altNames: [host] }, key);
    const order = await client.createOrder({ identifiers: [{ type: 'dns', value: host }] });
    const [authorization, ...other] = await client.getAuthorizations(order);
    if (other.length || authorization?.identifier.value !== host || authorization.identifier.type !== 'dns') {
      throw new Error(`ACME order did not return the DNS authorization for ${host}`);
    }
    if (authorization.status !== 'valid') {
      const challenge = authorization.challenges.find(item => item.type === 'dns-01');
      if (!challenge) throw new Error(`ACME did not offer a DNS-01 challenge for ${host}`);
      const value = await client.getChallengeKeyAuthorization(challenge);
      await gate.updateAcmeChallenge(addressKey, host, generation, value, false);
      try {
        await client.verifyChallenge(authorization, challenge);
        await client.completeChallenge(challenge);
        await client.waitForValidStatus(challenge);
      } finally {
        await gate.updateAcmeChallenge(addressKey, host, generation, value, true);
      }
    }
    const bundle = { key: key.toString('utf8'), cert: await client.getCertificate(await client.finalizeOrder(order, csr)) };
    const certificate = readCertificate(bundle, host);
    if (!currentlyValid(certificate, this.options.now())) throw new Error(`ACME returned a certificate outside its validity period for ${host}`);
    const path = this.bundlePath(host);
    const staging = `${path}.${randomUUID()}`;
    writeFileSync(staging, JSON.stringify(bundle), { mode: 0o600, flag: 'wx' });
    try {
      renameSync(staging, path);
    } finally {
      rmSync(staging, { force: true });
    }
    this.certificates.set(host, certificate);
  }
}

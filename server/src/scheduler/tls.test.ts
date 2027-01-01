import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from 'acme-client';
import { expect, it, vi } from 'vitest';
import { GateClient } from '../link/gate';
import { generateEd25519 } from '../link/keys';
import { ACME_RETRY_DELAY_MS, WebhookTls } from './tls';

it('returns the certificate failure code for the first request and throughout the retry delay', async () => {
  const account = vi.spyOn(Client.prototype, 'createAccount').mockRejectedValue(new Error('DNS validation rejected'));
  let time = 1_800_000_000_000;
  const now = () => time;
  const gate = new GateClient({ zone: 'example.test', managementUrl: 'https://example.test', relayUrl: '',
    pairHost: '', pairPort: 0, pairTls: false }, generateEd25519(), now);
  const address = { gate, host: 'scheduler.example.test', generation: 1, addressKey: generateEd25519() };
  mkdirSync('.agent', { recursive: true });
  const dataDir = mkdtempSync(join('.agent', 'webhook-tls-'));
  try {
    const tls = new WebhookTls({ dataDir, now, address: () => address });
    const failure = { code: -32017, message: 'Webhook certificate request failed: DNS validation rejected' };
    await expect(tls.ensureCertificate()).rejects.toMatchObject(failure);
    time += ACME_RETRY_DELAY_MS - 1;
    await expect(tls.ensureCertificate()).rejects.toMatchObject(failure);
    expect(account).toHaveBeenCalledTimes(1);
  } finally {
    account.mockRestore();
    rmSync(dataDir, { recursive: true });
  }
});

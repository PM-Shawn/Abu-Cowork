import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createLibrary } from '../daemon/library';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { manualClock, testDir, testStore, type TestDir } from '../testing/fixtures';
import { TransferRegistry, TRANSFER_TTL_MS } from './transfers';

const content = Buffer.from('library content');
const sha256 = createHash('sha256').update(content).digest('hex');
const file = { path: 'memory/preferences.md', sha256, size: content.length };
const deviceId = 'desktop-a';
const end = new Error('Test connection finished');

it('binds single-use screencasts to the paired device and cancels active delivery on revocation', async () => {
  const registry = new TransferRegistry(manualClock());
  const started = Promise.withResolvers<void>();
  const sent: Uint8Array[] = [];
  const id = registry.offerScreencast(deviceId, async (write, signal) => {
    await write(content);
    const stopped = Promise.withResolvers<void>();
    signal.addEventListener('abort', () => stopped.resolve(), { once: true });
    started.resolve();
    await stopped.promise;
  });
  const header = Buffer.from(JSON.stringify({ kind: 'screencast', transferId: id, offset: 0 }) + '\n');
  const connection = () => {
    let accepted = false;
    return { close() {}, async acceptBi() {
      if (accepted) throw end;
      accepted = true;
      return { async read() { return header; }, async write(bytes: Uint8Array) { sent.push(bytes); }, async finish() {} };
    } };
  };
  await registry.serve(connection(), 'another-device', () => {});
  expect(sent).toEqual([]);
  const transfer = registry.serve(connection(), deviceId, () => {});
  await started.promise;
  await registry.serve(connection(), deviceId, () => {});
  expect(sent).toEqual([content]);
  registry.revoke(deviceId);
  await expect(transfer).rejects.toBe(end);
  expect(registry.has(id)).toBe(false);
});

describe('bulk library uploads', () => {
  let dir: TestDir;
  let transfers: TransferRegistry;

  beforeEach(() => {
    dir = testDir();
    transfers = new TransferRegistry(manualClock());
  });
  afterEach(() => dir.remove());

  async function upload(transferId: string, offset: number, bytes: Uint8Array, owner = deviceId) {
    const header = Buffer.from(JSON.stringify({ kind: 'upload', transferId, offset }) + '\n');
    const reads = [Buffer.concat([header, bytes]), null];
    const replies: Uint8Array[] = [];
    const stream = {
      read: async () => reads.shift() ?? null,
      write: async (chunk: Uint8Array) => { replies.push(chunk); },
      finish: async () => {},
    };
    let accepted = false;
    const connection = {
      acceptBi: async () => {
        if (accepted) throw end;
        accepted = true;
        return stream;
      },
      close: () => { throw new Error('Unexpected connection close'); },
    };
    await expect(transfers.serve(connection, owner, () => {})).rejects.toBe(end);
    return JSON.parse(Buffer.concat(replies).toString('utf8')) as unknown;
  }

  it('rejects SHA-256 mismatches and never exposes unconfirmed data', async () => {
    const transferId = transfers.offerUpload(deviceId, dir.path, { ...file, sha256: 'a'.repeat(64) });
    expect(transfers.confirmedUpload(deviceId, transferId, file)).toBeUndefined();
    expect(await upload(transferId, 0, content)).toEqual({ ok: false, reason: 'digestMismatch' });
    expect(transfers.confirmedUpload(deviceId, transferId, { ...file, sha256: 'a'.repeat(64) })).toBeUndefined();
  });

  it('reserves available space and releases the reservation after a rejected digest', async () => {
    transfers = new TransferRegistry(manualClock(), () => file.size);
    const first = transfers.offerUpload(deviceId, dir.path, file);
    expect(() => transfers.offerUpload(deviceId, dir.path, file)).toThrow();
    expect(await upload(first, 0, Buffer.alloc(file.size))).toEqual({ ok: false, reason: 'digestMismatch' });
    expect(transfers.offerUpload(deviceId, dir.path, file)).toBeTypeOf('string');
    expect(() => transfers.offerUpload(deviceId, dir.path, { ...file, size: file.size + 1 })).toThrow();
  });

  it('releases reservations when a device replaces, cancels or lets an offer expire', () => {
    const clock = manualClock();
    transfers = new TransferRegistry(clock, () => file.size);
    transfers.offerUpload(deviceId, dir.path, file, 'first');
    const replacement = transfers.offerUpload(deviceId, dir.path, { ...file, sha256: 'b'.repeat(64) }, 'replacement');
    transfers.cancelUpload(deviceId, replacement);
    transfers.offerUpload(deviceId, dir.path, file);
    clock.advance(TRANSFER_TTL_MS);
    expect(transfers.offerUpload('other', dir.path, file)).toBeTypeOf('string');
  });

  it('rejects size mismatches and incorrect resume offsets, then accepts the correct resume', async () => {
    const transferId = transfers.offerUpload(deviceId, dir.path, file);
    expect(await upload(transferId, 0, content.subarray(0, 4))).toEqual({ ok: false, reason: 'sizeMismatch' });
    expect(await upload(transferId, 3, content.subarray(3))).toEqual({ ok: false, reason: 'offsetMismatch' });
    expect(await upload(transferId, 4, content.subarray(4), 'desktop-b')).toEqual({ ok: false, reason: 'unknownTransfer' });
    expect(await upload(transferId, 4, content.subarray(4))).toEqual({ ok: true });
    expect(transfers.confirmedUpload(deviceId, transferId, file)).toBeTypeOf('string');
    expect(transfers.confirmedUpload('desktop-b', transferId, file)).toBeUndefined();
    expect(transfers.confirmedUpload(deviceId, transferId, { ...file, path: 'memory/other.md' })).toBeUndefined();
  });

  it('withdraws the uploads and staged downloads of a removed device and keeps the others', async () => {
    const transferId = transfers.offerUpload(deviceId, dir.path, file);
    expect(await upload(transferId, 0, content.subarray(0, 4))).toEqual({ ok: false, reason: 'sizeMismatch' });
    const staged = join(dir.path, 'staged-download');
    writeFileSync(staged, content);
    const download = transfers.offerFileDownload(deviceId, staged);
    const kept = transfers.offerUpload('desktop-b', dir.path, file);
    transfers.revoke(deviceId);
    expect(transfers.has(download)).toBe(false);
    expect(existsSync(staged)).toBe(false);
    expect(existsSync(join(dir.path, transferId))).toBe(false);
    expect(await upload(transferId, 4, content.subarray(4))).toEqual({ ok: false, reason: 'unknownTransfer' });
    expect(transfers.uploadOffset(kept)).toBe(0);
  });

  it('resumes an offer at the staged byte count and applies the transfer only once', async () => {
    const fixture = testStore();
    try {
      const library = createLibrary(fixture.store, transfers, () => 0);
      const offer = { ...file, clientRequestId: '00000000-0000-4000-8000-000000000001' };
      const first = library.offer(deviceId, offer);
      await upload(first.transferId, 0, content.subarray(0, 4));
      const retry = library.offer(deviceId, offer);
      expect(retry).toEqual({ ...first, offset: 4 });
      expect(await upload(retry.transferId, retry.offset, content.subarray(retry.offset))).toEqual({ ok: true });
      const change = { ...file, transferId: first.transferId };
      const result = library.apply(deviceId, change);
      expect(result.status).toBe('applied');
      const path = join(fixture.store.dataDir, 'home', '.abu', file.path);
      expect(readFileSync(path)).toEqual(content);
      writeFileSync(path, 'newer');
      library.scan();
      const before = library.pull(deviceId, null).changes;
      expect(library.apply(deviceId, change)).toEqual(result);
      const restarted = createLibrary(fixture.store, new TransferRegistry(fixture.clock), () => 0);
      expect(restarted.apply(deviceId, change)).toEqual(result);
      expect(restarted.apply('other', change).status).toBe('failed');
      expect(readFileSync(path, 'utf8')).toBe('newer');
      expect(library.pull(deviceId, null).changes.map(item => item.hlc)).toEqual(before.map(item => item.hlc));
    } finally {
      fixture.dispose();
    }
  });
});

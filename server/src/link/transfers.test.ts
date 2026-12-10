import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { manualClock, testDir, type TestDir } from '../testing/fixtures';
import { TransferRegistry } from './transfers';

const content = Buffer.from('library content');
const sha256 = createHash('sha256').update(content).digest('hex');
const file = { path: 'memory/preferences.md', sha256, size: content.length };
const deviceId = 'desktop-a';
const end = new Error('Test connection finished');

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
    await expect(transfers.serve(connection, owner)).rejects.toBe(end);
    return JSON.parse(Buffer.concat(replies).toString('utf8')) as unknown;
  }

  it('rejects SHA-256 mismatches and never exposes unconfirmed data', async () => {
    const transferId = transfers.offerUpload(deviceId, dir.path, { ...file, sha256: 'a'.repeat(64) });
    expect(transfers.confirmedUpload(deviceId, transferId, file)).toBeUndefined();
    expect(await upload(transferId, 0, content)).toEqual({ ok: false, reason: 'digestMismatch' });
    expect(transfers.confirmedUpload(deviceId, transferId, { ...file, sha256: 'a'.repeat(64) })).toBeUndefined();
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
});

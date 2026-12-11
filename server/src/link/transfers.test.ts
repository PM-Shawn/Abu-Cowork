import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { RpcErrorCode } from '@abu/protocol';
import { createLibrary } from '../daemon/library';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { manualClock, testDir, testStore, type TestDir } from '../testing/fixtures';
import { SPEED_TEST_DEADLINE_MS, TransferRegistry, TRANSFER_TTL_MS } from './transfers';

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

  it('answers an owner that fails to take the upload with an internal error, keeps its cause in the log and releases the reservation', async () => {
    transfers = new TransferRegistry(manualClock(), () => file.size);
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const first = transfers.offerUpload(deviceId, dir.path, file, 'request', () => { throw new Error('disk detached at /srv/private'); });
    try {
      expect(await upload(first, 0, content)).toEqual({
        ok: false, reason: 'refused', error: { code: RpcErrorCode.internalError, message: 'The server could not keep the uploaded file' },
      });
      expect(log).toHaveBeenCalledOnce();
      expect(String(log.mock.calls[0][1])).toContain('disk detached');
    } finally {
      log.mockRestore();
    }
    expect(existsSync(join(dir.path, first))).toBe(false);
    expect(transfers.offerUpload(deviceId, dir.path, file)).toBeTypeOf('string');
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

describe('speed tests', () => {
  const BLOCK = Buffer.alloc(64 * 1024 * 1024);

  /**
   * Sends the test data of a speed test, `blocks` blocks of 64 MiB, each read moving the clock
   * on by `step` ms, and the read of its end by `endStep` ms. Tells how many blocks the server
   * read, its reply and whether it closed the connection.
   */
  async function speedTest(transfers: TransferRegistry, clock: ReturnType<typeof manualClock>, transferId: string, blocks: number, step = 0,
    endStep = 0) {
    const header = Buffer.from(JSON.stringify({ kind: 'upload', transferId, offset: 0 }) + '\n');
    let read = 0;
    let headerSent = false;
    const replies: Uint8Array[] = [];
    let closed = false;
    const stream = {
      read: async () => {
        if (!headerSent) {
          headerSent = true;
          return header;
        }
        if (read === blocks) {
          clock.advance(endStep);
          return null;
        }
        read++;
        clock.advance(step);
        return BLOCK;
      },
      write: async (chunk: Uint8Array) => { replies.push(chunk); },
      finish: async () => {},
    };
    let accepted = false;
    const connection = {
      acceptBi: async () => {
        if (accepted || closed) throw end;
        accepted = true;
        return stream;
      },
      close: () => { closed = true; },
    };
    await transfers.serve(connection, deviceId, () => {}).catch((error: unknown) => { if (error !== end) throw error; });
    return { read, reply: JSON.parse(Buffer.concat(replies).toString('utf8')) as unknown, closed };
  }

  it('stops reading test data once it passes 1 GiB, answers sizeMismatch and closes the connection', async () => {
    const clock = manualClock();
    const transfers = new TransferRegistry(clock);
    const result = await speedTest(transfers, clock, transfers.offerSpeedTest(deviceId), 40);
    expect(result).toEqual({ read: 17, reply: { ok: false, reason: 'sizeMismatch' }, closed: true });
  });

  it('ends a speed test that runs past its deadline', async () => {
    const clock = manualClock();
    const transfers = new TransferRegistry(clock);
    const result = await speedTest(transfers, clock, transfers.offerSpeedTest(deviceId), 10, SPEED_TEST_DEADLINE_MS / 4);
    expect(result).toEqual({ read: 5, reply: { ok: false, reason: 'expired' }, closed: true });
  });

  it('answers expired when the end of the test data arrives after the deadline', async () => {
    const clock = manualClock();
    const transfers = new TransferRegistry(clock);
    // The one block is read in time; the end of the stream arrives past the deadline.
    const result = await speedTest(transfers, clock, transfers.offerSpeedTest(deviceId), 1, 0, SPEED_TEST_DEADLINE_MS + 1);
    expect(result).toEqual({ read: 1, reply: { ok: false, reason: 'expired' }, closed: true });
  });

  it('answers expired and closes the connection at the deadline while a read is still waiting', async () => {
    vi.useFakeTimers();
    try {
      const transfers = new TransferRegistry(manualClock());
      const header = Buffer.from(JSON.stringify({ kind: 'upload', transferId: transfers.offerSpeedTest(deviceId), offset: 0 }) + '\n');
      let headerSent = false;
      const replies: Uint8Array[] = [];
      let closed = false;
      const stream = {
        read: async () => {
          if (headerSent) return new Promise<Uint8Array | null>(() => {});
          headerSent = true;
          return header;
        },
        write: async (chunk: Uint8Array) => { replies.push(chunk); },
        finish: async () => {},
      };
      let accepted = false;
      const connection = {
        acceptBi: async () => {
          if (accepted || closed) throw end;
          accepted = true;
          return stream;
        },
        close: () => { closed = true; },
      };
      const serving = transfers.serve(connection, deviceId, () => {});
      await vi.advanceTimersByTimeAsync(SPEED_TEST_DEADLINE_MS);
      await serving;
      expect({ reply: JSON.parse(Buffer.concat(replies).toString('utf8')) as unknown, closed }).toEqual({
        reply: { ok: false, reason: 'expired' }, closed: true,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps one unused speed test offer for each computer', async () => {
    const clock = manualClock();
    const transfers = new TransferRegistry(clock);
    const first = transfers.offerSpeedTest(deviceId);
    const other = transfers.offerSpeedTest('desktop-b');
    const second = transfers.offerSpeedTest(deviceId);
    expect((await speedTest(transfers, clock, first, 1)).reply).toEqual({ ok: false, reason: 'unknownTransfer' });
    expect((await speedTest(transfers, clock, second, 1)).reply).toEqual({ ok: true });
    expect(other).not.toBe(second);
  });
});

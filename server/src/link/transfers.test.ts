import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { MAX_LIBRARY_FILE_BYTES, RpcErrorCode } from '@abu/protocol';
import { createLibrary } from '../daemon/library';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { manualClock, testDir, testStore, type TestDir } from '../testing/fixtures';
import { SPEED_TEST_DEADLINE_MS, TransferRegistry, TRANSFER_TTL_MS } from './transfers';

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

describe('bulk uploads', () => {
  let dir: TestDir;
  let transfers: TransferRegistry;

  beforeEach(() => {
    dir = testDir();
    transfers = new TransferRegistry(manualClock());
  });
  afterEach(() => dir.remove());

  async function upload(transferId: string, offset: number, bytes: Uint8Array, owner = deviceId, kind = 'upload') {
    const header = Buffer.from(JSON.stringify({ kind, transferId, offset }) + '\n');
    const reads = [Buffer.concat([header, bytes.subarray(0, 2)]), bytes.subarray(2), null];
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

  describe('restore uploads', () => {
    const offer = () => transfers.offerRestoreUpload(deviceId, dir.path, content.length, '../request');
    const send = (id: string, offset: number, bytes: Uint8Array, owner = deviceId) => upload(id, offset, bytes, owner, 'restore');

    it('renews an upload on progress and resume, then expires it after one idle interval', async () => {
      const clock = manualClock();
      transfers = new TransferRegistry(clock);
      const { transferId } = offer();
      const header = Buffer.from(JSON.stringify({ kind: 'restore', transferId, offset: 0 }) + '\n');
      const chunks = [content.subarray(0, 2), content.subarray(2, 5), null];
      const read = vi.fn(async () => {
        clock.advance(TRANSFER_TTL_MS - 1);
        transfers.sweep();
        return chunks.shift() ?? null;
      }).mockResolvedValueOnce(header);
      const acceptBi = vi.fn().mockResolvedValueOnce({ read, write: vi.fn(), finish: vi.fn() }).mockRejectedValue(end);
      await expect(transfers.serve({ acceptBi, close: vi.fn() }, deviceId, () => {})).rejects.toBe(end);
      expect(offer()).toEqual({ transferId, offset: 5 });
      clock.advance(TRANSFER_TTL_MS - 1);
      expect(await send(transferId, 5, content.subarray(5))).toEqual({ ok: true });
      clock.advance(TRANSFER_TTL_MS);
      transfers.sweep();
      expect(readdirSync(dir.path)).toEqual([]);
    });

    it('releases the previous restore reservation of just this computer before checking space', async () => {
      transfers = new TransferRegistry(manualClock(), () => content.length * 2);
      const other = transfers.offerRestoreUpload('other', dir.path, content.length, 'other');
      const first = offer();
      await send(first.transferId, 0, content.subarray(0, 3));
      const next = transfers.offerRestoreUpload(deviceId, dir.path, content.length, 'next');
      expect(readdirSync(dir.path).sort()).toEqual([other.transferId, next.transferId].sort());
      expect(transfers.unreservedBytes(dir.path)).toBe(0);
    });

    it('reports a disk refusal on the stream and keeps the prefix for a retry', async () => {
      let space = content.length;
      transfers = new TransferRegistry(manualClock(), () => space);
      const { transferId } = offer();
      await send(transferId, 0, content.subarray(0, 4));
      space = 0;
      expect(await send(transferId, 4, content.subarray(4))).toMatchObject({
        ok: false, reason: 'refused', error: { code: RpcErrorCode.diskFull },
      });
      space = content.length;
      expect(offer()).toEqual({ transferId, offset: 4 });
      expect(await send(transferId, 4, content.subarray(4))).toEqual({ ok: true });
    });

    it.each(['unknown', 'excess', 'confirmed'])('bounds reads after stream rejection (%s)', async mode => {
      const { transferId } = offer();
      if (mode === 'confirmed') await send(transferId, 0, content);
      const header = { kind: 'restore', transferId: mode === 'unknown' ? 'gone' : transferId, offset: mode === 'confirmed' ? content.length : 0 };
      const chunk = Buffer.alloc(256 * 1024);
      const read = vi.fn().mockResolvedValueOnce(Buffer.from(JSON.stringify(header) + '\n'))
        .mockResolvedValueOnce(chunk).mockResolvedValueOnce(chunk).mockResolvedValueOnce(chunk).mockRejectedValue(end);
      const close = vi.fn();
      const write = vi.fn();
      await transfers.serve({ acceptBi: async () => ({ read, write, finish: vi.fn() }), close }, deviceId, () => {});
      expect(close).toHaveBeenCalledOnce();
      expect(JSON.parse(write.mock.calls[0][0].toString())).toMatchObject({ ok: false });
    });

    it('releases pending archives on link shutdown and refuses delayed offers', () => {
      offer();
      transfers.stopRestoreUploads();
      expect(readdirSync(dir.path)).toEqual([]);
      expect(offer).toThrow(/stopping/);
    });

    it('closes a rejected stream even when the sender never finishes writing', async () => {
      vi.useFakeTimers();
      try {
        const header = Buffer.from(JSON.stringify({ kind: 'restore', transferId: 'gone', offset: 0 }) + '\n');
        const read = vi.fn().mockResolvedValueOnce(header).mockReturnValue(new Promise(() => {}));
        const close = vi.fn();
        const serving = transfers.serve({ acceptBi: async () => ({ read, write: vi.fn(), finish: vi.fn() }), close }, deviceId, () => {});
        await vi.advanceTimersByTimeAsync(5000);
        await serving;
        expect(close).toHaveBeenCalledOnce();
      } finally { vi.useRealTimers(); }
    });

    it('keeps the confirmed file open throughout verification and protects a running commit', async () => {
      const clock = manualClock();
      transfers = new TransferRegistry(clock);
      const { transferId } = offer();
      await send(transferId, 0, content);
      await transfers.withRestoreUpload(deviceId, transferId, async (path, handle) => {
        clock.advance(TRANSFER_TTL_MS);
        transfers.sweep();
        expect(() => transfers.offerRestoreUpload(deviceId, dir.path, content.length, 'next')).toThrow();
        renameSync(path, path + '.original');
        writeFileSync(path, 'replacement');
        expect(await handle.readFile()).toEqual(content);
      });
    });

    it('resumes only the original device and request, and confirms only the complete archive', async () => {
      const first = offer();
      const { transferId } = first;
      expect(first.offset).toBe(0);
      expect(offer()).toEqual(first);
      expect(() => transfers.offerRestoreUpload(deviceId, dir.path, content.length + 1, '../request')).toThrow(/changed/);
      expect(transfers.offerRestoreUpload('other', dir.path, content.length, '../request').transferId).not.toBe(transferId);
      expect(await send(transferId, 0, content.subarray(0, 4))).toEqual({ ok: false, reason: 'sizeMismatch' });
      expect(transfers.confirmedRestoreUpload(deviceId, transferId)).toBeUndefined();
      expect(offer()).toEqual({ transferId, offset: 4 });
      expect(await send(transferId, 4, content.subarray(4), 'other')).toEqual({ ok: false, reason: 'unknownTransfer' });
      expect(await send(transferId, 3, content.subarray(3))).toEqual({ ok: false, reason: 'offsetMismatch' });
      expect(await upload(transferId, 4, content.subarray(4))).toEqual({ ok: false, reason: 'unknownTransfer' });
      expect(await send(transferId, 4, content.subarray(4))).toEqual({ ok: true });
      expect(offer()).toEqual({ transferId, offset: content.length });
      expect(await send(transferId, content.length, Buffer.alloc(0))).toEqual({ ok: true });
      expect(transfers.confirmedRestoreUpload('other', transferId)).toBeUndefined();
      expect(transfers.confirmedUpload(deviceId, transferId, file)).toBeUndefined();
      const path = transfers.confirmedRestoreUpload(deviceId, transferId)!;
      expect(dirname(path)).toBe(dir.path);
      expect(readFileSync(path)).toEqual(content);
      transfers.revoke(deviceId);
      expect(existsSync(path)).toBe(false);
    });

    it('keeps ordinary uploads and speed tests separate from restore streams', async () => {
      const id = transfers.offerUpload(deviceId, dir.path, file);
      expect(await send(id, 0, content)).toEqual({ ok: false, reason: 'unknownTransfer' });
      expect(await upload(id, 0, content)).toEqual({ ok: true });
      expect(transfers.confirmedRestoreUpload(deviceId, id)).toBeUndefined();
      expect(await send(transfers.offerSpeedTest(deviceId), 0, content)).toEqual({ ok: false, reason: 'unknownTransfer' });
    });

    it('resumes after transport failure without acknowledging a partial stream', async () => {
      const { transferId } = offer();
      const header = Buffer.from(JSON.stringify({ kind: 'restore', transferId, offset: 0 }) + '\n');
      const broken = new Error('Connection interrupted');
      const writes = vi.fn();
      const stream = {
        read: vi.fn().mockResolvedValueOnce(header).mockResolvedValueOnce(content.subarray(0, 5)).mockRejectedValue(broken),
        write: writes, finish: vi.fn(),
      };
      await expect(transfers.serve({ acceptBi: async () => stream, close: vi.fn() }, deviceId, () => {})).rejects.toBe(broken);
      expect(writes).not.toHaveBeenCalled();
      expect(offer()).toEqual({ transferId, offset: 5 });
      expect(await send(transferId, 5, content.subarray(5))).toEqual({ ok: true });
      expect(readFileSync(transfers.confirmedRestoreUpload(deviceId, transferId)!)).toEqual(content);
    });

    it('rejects excess bytes, removes the prefix and releases the reservation', async () => {
      transfers = new TransferRegistry(manualClock(), () => content.length);
      const { transferId } = offer();
      expect(await send(transferId, 0, content.subarray(0, 4))).toMatchObject({ ok: false });
      expect(await send(transferId, 4, content.subarray(3))).toEqual({ ok: false, reason: 'sizeMismatch' });
      expect(transfers.confirmedRestoreUpload(deviceId, transferId)).toBeUndefined();
      expect(readdirSync(dir.path)).toEqual([]);
      expect(offer().offset).toBe(0);
    });

    it('reserves the advertised bytes across offers and expires unfinished restores', async () => {
      const clock = manualClock();
      transfers = new TransferRegistry(clock, () => content.length);
      expect(() => transfers.offerRestoreUpload(deviceId, dir.path, content.length + 1, 'large')).toThrow();
      expect(readdirSync(dir.path)).toEqual([]);
      const { transferId } = offer();
      expect(() => transfers.offerRestoreUpload('other', dir.path, 1, 'second')).toThrow();
      await send(transferId, 0, content.subarray(0, 4));
      clock.advance(TRANSFER_TTL_MS);
      transfers.sweep();
      expect(readdirSync(dir.path)).toEqual([]);
      expect(await send(transferId, 4, content.subarray(4))).toEqual({ ok: false, reason: 'unknownTransfer' });
      expect(offer().transferId).not.toBe(transferId);
    });

    it('allows archives above the library limit and rejects invalid sizes', () => {
      transfers = new TransferRegistry(manualClock(), () => Number.MAX_SAFE_INTEGER);
      for (const size of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
        expect(() => transfers.offerRestoreUpload(deviceId, dir.path, size, 'invalid')).toThrow();
      }
      expect(transfers.offerRestoreUpload(deviceId, dir.path, MAX_LIBRARY_FILE_BYTES + 1, 'large').offset).toBe(0);
    });

    it('compares the full staged digest with the bytes received across streams', async () => {
      const { transferId } = offer();
      await send(transferId, 0, content.subarray(0, 4));
      const [name] = readdirSync(dir.path);
      writeFileSync(join(dir.path, name), 'xxxx');
      expect(await send(transferId, 4, content.subarray(4))).toEqual({ ok: false, reason: 'digestMismatch' });
      expect(transfers.confirmedRestoreUpload(deviceId, transferId)).toBeUndefined();
      expect(readdirSync(dir.path)).toEqual([]);
    });

    it('does not follow a replaced archive when resuming or confirming', async () => {
      const target = join(dir.path, 'target');
      writeFileSync(target, 'safe');
      const { transferId } = offer();
      await send(transferId, 0, content.subarray(0, 4));
      const path = join(dir.path, readdirSync(dir.path).find(name => name !== 'target')!);
      unlinkSync(path);
      symlinkSync(target, path);
      expect(await send(transferId, 4, content.subarray(4))).toEqual({ ok: false, reason: 'digestMismatch' });
      expect(readFileSync(target, 'utf8')).toBe('safe');
      const replacement = offer();
      expect(await send(replacement.transferId, 0, content)).toEqual({ ok: true });
      const confirmed = transfers.confirmedRestoreUpload(deviceId, replacement.transferId)!;
      unlinkSync(confirmed);
      symlinkSync(target, confirmed);
      expect(transfers.confirmedRestoreUpload(deviceId, replacement.transferId)).toBeUndefined();
    });

    it('never writes or removes a file through a substituted restore directory', async () => {
      const directory = join(dir.path, 'restore');
      const { transferId } = transfers.offerRestoreUpload(deviceId, directory, content.length, 'request');
      const target = join(dir.path, transferId);
      writeFileSync(target, 'untouched');
      renameSync(directory, join(dir.path, 'old'));
      symlinkSync(dir.path, directory, 'dir');
      expect(await send(transferId, 0, content)).toEqual({ ok: false, reason: 'digestMismatch' });
      expect(readFileSync(target, 'utf8')).toBe('untouched');
    });
  });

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

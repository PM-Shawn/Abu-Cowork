import { createHash } from 'node:crypto';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { create as createTar } from 'tar';
import { expect, it, vi } from 'vitest';
import { TransferRegistry } from '../../server/src/link/transfers';
import { testDir, manualClock } from '../../server/src/testing/fixtures';
import { createBackupHost } from './backup.cjs';

const server = { serverId: 'server', deviceId: 'desktop' };
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

it('writes a verified backup from the transfer registry and preserves edited or unrelated copies', async () => {
  const dir = testDir();
  const transfers = new TransferRegistry(manualClock());
  const bytes = Buffer.alloc(700_000, 0x41);
  const transferId = transfers.offerDownload(server.deviceId, 'backup', async () => bytes);
  const transfer = { id: 'archive', createdAt: 1, size: bytes.length, sha256: hash(bytes), kind: 'backup', offset: 0, transferId, fileName: 'Abu.abubackup' };
  const done = new Error('Connection finished');
  const download = async (_server: unknown, header: unknown, write: (chunk: Uint8Array) => Promise<void>) => {
    let accepted = false;
    const read = vi.fn().mockResolvedValueOnce(Buffer.from(JSON.stringify(header) + '\n'));
    await expect(transfers.serve({
      async acceptBi() {
        if (accepted) throw done;
        accepted = true;
        return { read, write, finish: async () => {} };
      },
      close: () => { throw new Error('Unexpected bulk close'); },
    }, server.deviceId, () => {})).rejects.toBe(done);
  };
  const target = join(dir.path, 'chosen.abubackup');
  const dialogs = { showOpenDialog: async () => ({ filePaths: [dir.path] }), showSaveDialog: async () => ({ filePath: target }) };
  const host = createBackupHost(dir.path, () => ({ download }), dialogs);
  const call = (action: string, params: Record<string, unknown>) => host.dispatch('backup.' + action, params, server);
  try {
    const { token } = await call('choose', { mode: 'auto' });
    const saved = await call('receive', { token, transfer });
    expect(hash(await readFile(saved.path))).toBe(transfer.sha256);
    const unrelated = 'Abu-00000000-0000-4000-8000-000000000001.abubackup';
    await writeFile(join(dir.path, unrelated), bytes);
    await call('remove', { token, name: unrelated, sha256: transfer.sha256 });
    expect(hash(await readFile(join(dir.path, unrelated)))).toBe(transfer.sha256);
    await writeFile(saved.path, 'edited');
    await call('remove', { token, name: saved.name, sha256: transfer.sha256 });
    expect(await readFile(saved.path, 'utf8')).toBe('edited');
    await writeFile(saved.path, bytes);
    const chosenAgain = await call('choose', { mode: 'auto' });
    await call('remove', { token: chosenAgain.token, name: saved.name, sha256: transfer.sha256 });
    await expect(readFile(saved.path)).rejects.toMatchObject({ code: 'ENOENT' });
    await writeFile(target, 'earlier backup');
    for (const invalid of [{ sha256: '0'.repeat(64) }, { size: bytes.length + 1 }]) {
      const choice = await call('choose', { mode: 'manual' });
      await expect(call('receive', { token: choice.token, transfer: { ...transfer, ...invalid } })).rejects.toThrow('SHA-256');
      expect(await readFile(target, 'utf8')).toBe('earlier backup');
    }
  } finally { await host.close(); dir.remove(); }
}, 30_000);

it('inspects the selected archive and uploads from the same open file after a path replacement', async () => {
  const dir = testDir();
  const path = join(dir.path, 'selected.abubackup');
  const upload = vi.fn(async (_server, _header, source, digest) => {
    const handle = await source();
    expect(hash(await handle.readFile())).toBe(digest);
    return { ok: true };
  });
  const host = createBackupHost(dir.path, () => ({ upload }), { showOpenDialog: async () => ({ filePaths: [path] }) });
  try {
    await writeFile(join(dir.path, 'format.json'), '{"version":2}');
    await writeFile(join(dir.path, 'identity.age'), 'encrypted identity');
    await writeFile(join(dir.path, 'payload.age'), Buffer.alloc(600_000));
    await createTar({ cwd: dir.path, file: path, portable: true }, ['format.json', 'identity.age', 'payload.age']);
    const selected = await host.dispatch('backup.open', {}, server);
    expect(selected.format).toEqual({ version: 2 });
    expect(Buffer.from(selected.encryptedIdentity).toString()).toBe('encrypted identity');
    await rename(path, path + '.original');
    await writeFile(path, 'different content');
    const request = { token: selected.token, header: { kind: 'restore', offset: 0, transferId: 'transfer' } };
    await host.dispatch('backup.upload', request, server);
    await host.dispatch('backup.close', { token: selected.token }, server);
    await expect(host.dispatch('backup.upload', request, server)).rejects.toThrow('Unknown restore file');
    expect(upload).toHaveBeenCalledOnce();
  } finally { await host.close(); dir.remove(); }
}, 30_000);

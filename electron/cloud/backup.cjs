'use strict';

const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { Parser, Header } = require('tar');
const { z } = require('zod');

const ownedName = z.string().regex(/^Abu-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\.abubackup$/);
const filters = [{ name: 'Abu', extensions: ['abubackup'] }];

async function inspectArchive(file) {
  const metadata = [];
  const names = ['format.json', 'identity.age', 'payload.age'];
  let index = 0;
  let ended = false;
  let trailing = 0;
  let content = [];
  const parser = new Parser({ strict: true });
  const first = Buffer.alloc(512);
  if ((await file.read(first, 0, first.length, 0)).bytesRead !== 512 || !new Header(first).cksumValid) throw new Error('Invalid backup archive');
  const hash = createHash('sha256');
  const buffer = Buffer.alloc(256 * 1024);
  let size = 0;
  for (;;) {
    const { bytesRead } = await file.read(buffer, 0, buffer.length, size);
    if (!bytesRead) break;
    const chunk = Buffer.from(buffer.subarray(0, bytesRead));
    hash.update(chunk);
    const start = size;
    size += bytesRead;
    if (!ended) parser.push(chunk);
    for (let event = ended ? undefined : parser.next(); event; event = parser.next()) {
      if (event.type === 'entry') {
        const { entry } = event;
        if (entry.ignore || entry.path !== names[index++] || entry.type !== 'File') throw new Error('Invalid backup archive');
        if (index <= 2 && entry.size > 16384) throw new Error('Invalid backup archive');
        content = [];
      } else if (event.type === 'body') {
        if (index <= 2) content.push(event.data);
      } else if (event.type === 'entryEnd') {
        if (index <= 2) metadata.push(Buffer.concat(content));
      } else ended = true;
    }
    if (ended) {
      // Two empty blocks end an archive. The parser stops at the first, which its offset includes,
      // and reads nothing after it.
      const rest = chunk.subarray(Math.max(0, parser.offset - start));
      if (rest.some(byte => byte !== 0)) throw new Error('Invalid backup archive');
      trailing += rest.length;
    }
  }
  if (trailing < 512 || index !== 3) throw new Error('Invalid backup archive');
  return { size, sha256: hash.digest('hex'), format: JSON.parse(metadata[0]), encryptedIdentity: new Uint8Array(metadata[1]) };
}

async function sha256Of(file) {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

/** @param {() => ReturnType<typeof import('./operations.cjs').createOperations>} operations the records that tell the server of a saved backup */
function createBackupHost(dataDir, links, dialogs, operations) {
  const archives = new Map();
  const destinations = new Map();
  const restoreRecord = path.join(dataDir, 'backup-restore.json');
  const prepareRecord = z.strictObject({
    serverId: z.string(), deviceId: z.string(), sha256: z.hash('sha256'), clientRequestId: z.uuid(),
  });
  // Older records have no send marker and may already have a receipt on the server.
  const pendingRestores = z.array(prepareRecord.extend({ commitRequestId: z.uuid(), sent: z.boolean().optional() }));
  function readRestores(privatePaths) {
    privatePaths.push(restoreRecord);
    if (!fs.existsSync(restoreRecord)) return [];
    const saved = JSON.parse(fs.readFileSync(restoreRecord, 'utf8'));
    if (Array.isArray(saved)) return pendingRestores.parse(saved);
    // Upgrade a pending upload saved before the desktop kept both IDs.
    const entries = [{ ...prepareRecord.parse(saved), commitRequestId: randomUUID(), sent: true }];
    saveRestores(entries, privatePaths);
    return entries;
  }
  function saveRestores(entries, privatePaths) {
    if (!entries.length) return fs.rmSync(restoreRecord);
    const stage = restoreRecord + '.' + randomUUID();
    privatePaths.push(stage);
    const fd = fs.openSync(stage, 'wx', 0o600);
    let saved = false;
    try {
      try {
        fs.writeFileSync(fd, JSON.stringify(entries));
        fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
      fs.renameSync(stage, restoreRecord);
      saved = true;
    } finally {
      if (!saved) fs.rmSync(stage, { force: true });
    }
  }
  function restoreRequest({ serverId, deviceId }, sha256, privatePaths) {
    const entries = readRestores(privatePaths);
    const previous = entries.find(entry => entry.serverId === serverId && entry.deviceId === deviceId && entry.sha256 === sha256);
    if (previous) return previous;
    const entry = { serverId, deviceId, sha256, clientRequestId: randomUUID(), commitRequestId: randomUUID(), sent: false };
    saveRestores([...entries, entry], privatePaths);
    return entry;
  }
  function markRestoreSent({ serverId, deviceId }, clientRequestId, privatePaths = []) {
    const entries = readRestores(privatePaths);
    const pending = entries.find(entry => entry.serverId === serverId && entry.deviceId === deviceId && entry.clientRequestId === clientRequestId);
    if (!pending) throw new Error('Unknown restore request');
    if (pending.sent === true) return;
    pending.sent = true;
    saveRestores(entries, privatePaths);
  }
  const dialog = () => dialogs ?? require('electron').dialog;
  const directoryRecord = (server, token) => path.join(dataDir, 'backup-directory-' + createHash('sha256')
    .update(JSON.stringify([server.serverId, server.deviceId, z.uuid().parse(token)])).digest('hex') + '.json');
  const copyRecord = (server, directory, name) => path.join(dataDir, 'backup-copy-' + createHash('sha256')
    .update(JSON.stringify([server.serverId, server.deviceId, directory, name])).digest('hex') + '.json');
  async function directoryFor(server, token, privatePaths) {
    const recordPath = directoryRecord(server, token);
    privatePaths.push(recordPath);
    const record = JSON.parse(await fsp.readFile(recordPath, 'utf8'));
    privatePaths.push(record.directory);
    const changed = () => Object.assign(new Error('Backup directory changed'), { code: 'directoryChanged' });
    if (record.token !== token || await fsp.realpath(record.directory) !== record.directory) throw changed();
    const stat = await fsp.stat(record.directory);
    if (stat.dev !== record.dev || stat.ino !== record.ino) throw changed();
    return record.directory;
  }
  /**
   * Puts a saved backup in its place, with the record that tells the server. Nothing else runs
   * between the steps, so a record found in `saving` is one the application closed on.
   */
  function place(stage, destination, { serverId, deviceId }, dataEpoch, transfer) {
    const records = operations();
    const opId = randomUUID();
    const { version } = records.openBackup({
      opId, kind: 'backupSaved', line: { serverId, deviceId, dataEpoch }, method: 'backup.saved', params: { id: transfer.id },
      backupFile: { path: destination, sha256: transfer.sha256.toLowerCase() },
    });
    let placed = false;
    try {
      fs.renameSync(stage, destination);
      placed = true;
    } finally {
      if (!placed) records.dispatch('operations.withdraw', { opId });
    }
    records.fileSaved({ opId, version });
  }
  return {
    markRestoreSent,
    async dispatch(action, request, server, privatePaths = []) {
      const title = request.title;
      if (title !== undefined) z.string().max(200).parse(title);
      if (action === 'backup.choose') {
        const token = randomUUID();
        if (request.mode === 'manual') {
          const chosen = await dialog().showSaveDialog({ title, defaultPath: 'Abu.abubackup', filters });
          if (chosen.canceled) return null;
          destinations.set(token, { serverId: server.serverId, path: chosen.filePath });
          return { token, path: chosen.filePath };
        }
        if (request.mode !== 'auto') throw new Error('Invalid backup destination');
        const chosen = await dialog().showOpenDialog({ title, properties: ['openDirectory'] });
        if (chosen.canceled) return null;
        privatePaths.push(chosen.filePaths[0]);
        const directory = await fsp.realpath(chosen.filePaths[0]);
        privatePaths.push(directory);
        const { dev, ino } = await fsp.stat(directory);
        const record = directoryRecord(server, token);
        const stage = record + '.' + token;
        privatePaths.push(stage, record);
        await fsp.writeFile(stage, JSON.stringify({ token, directory, dev, ino }), { flag: 'wx', mode: 0o600, flush: true });
        await fsp.rename(stage, record);
        return { token, path: directory };
      }
      if (action === 'backup.receive' && request.verifyOnly !== true) {
        const transfer = require('../../protocol/src/index.ts').methods['backup.download'].result.parse(request.transfer);
        if (transfer.offset !== 0) throw new Error('Invalid backup download offset');
        const manual = destinations.get(request.token);
        if (manual && manual.serverId !== server.serverId) throw new Error('Unknown backup destination');
        destinations.delete(request.token);
        const name = manual ? path.basename(manual.path) : ownedName.parse(request.name);
        const destination = manual?.path ?? path.join(await directoryFor(server, request.token, privatePaths), name);
        const stage = path.join(path.dirname(destination), '.' + randomUUID() + '.partial');
        privatePaths.push(destination, stage);
        const file = await fsp.open(stage, 'wx', 0o600);
        try {
          const hash = createHash('sha256');
          let size = 0;
          try {
            const { kind, offset, transferId } = transfer;
            await links().download(server, { kind, offset, transferId }, async chunk => {
              size += chunk.length;
              if (size > transfer.size) throw new Error('Backup exceeds its advertised size');
              hash.update(chunk);
              await file.writeFile(chunk);
            });
            if (size !== transfer.size || hash.digest('hex') !== transfer.sha256.toLowerCase()) throw new Error('Backup size or SHA-256 does not match');
            await file.sync();
          } finally { await file.close(); }
          if (manual) place(stage, destination, server, request.dataEpoch, transfer);
          else {
            const { dev, ino } = await fsp.stat(stage);
            const receipt = copyRecord(server, path.dirname(destination), name);
            privatePaths.push(receipt);
            await fsp.writeFile(receipt, JSON.stringify({ dev, ino, sha256: transfer.sha256.toLowerCase() }), { flag: 'wx', mode: 0o600, flush: true });
            await fsp.link(stage, destination);
          }
          return { name: path.basename(destination), path: destination };
        } finally { await fsp.rm(stage, { force: true }); }
      }
      if (action === 'backup.finishSaving') {
        // The application closed while the file was put in its place. Answers whether it is there.
        const records = operations();
        const { opId, state, version, backupFile } = records.dispatch('operations.get', { opId: request.opId });
        if (state !== 'saving') return true;
        privatePaths.push(backupFile.path);
        const saved = fs.lstatSync(backupFile.path, { throwIfNoEntry: false })?.isFile() === true && await sha256Of(backupFile.path) === backupFile.sha256;
        if (saved) records.fileSaved({ opId, version });
        else records.dispatch('operations.withdraw', { opId });
        return saved;
      }
      if (action === 'backup.remove' || action === 'backup.receive') {
        const directory = await directoryFor(server, request.token, privatePaths);
        const name = ownedName.parse(request.name);
        const target = path.join(directory, name);
        const receipt = copyRecord(server, directory, name);
        privatePaths.push(target, receipt);
        if (!fs.existsSync(receipt)) return;
        const saved = JSON.parse(await fsp.readFile(receipt, 'utf8'));
        const stat = fs.lstatSync(target, { throwIfNoEntry: false });
        if (!stat?.isFile() || saved.dev !== stat.dev || saved.ino !== stat.ino || saved.sha256 !== request.sha256.toLowerCase()) return;
        const sha256 = await sha256Of(target);
        const current = fs.lstatSync(target, { throwIfNoEntry: false });
        if (current?.ino === stat.ino && current.dev === stat.dev && current.ctimeMs === stat.ctimeMs && sha256 === saved.sha256) {
          if (action === 'backup.receive') return { name, path: target };
          await fsp.unlink(target);
          await fsp.unlink(receipt);
        }
        return;
      }
      if (action === 'backup.open') {
        const chosen = await dialog().showOpenDialog({ title, filters, properties: ['openFile'] });
        if (chosen.canceled) return null;
        privatePaths.push(chosen.filePaths[0]);
        const file = await fsp.open(chosen.filePaths[0], 'r');
        const token = randomUUID();
        try {
          if (!(await file.stat()).isFile()) throw new Error('Expected a backup file');
          const metadata = await inspectArchive(file);
          const pending = restoreRequest(server, metadata.sha256, privatePaths);
          archives.set(token, { file, path: chosen.filePaths[0], ...pending });
          return { token, path: chosen.filePaths[0], clientRequestId: pending.clientRequestId, commitRequestId: pending.commitRequestId, ...metadata };
        } finally { if (!archives.has(token)) await file.close(); }
      }
      const archive = archives.get(request.token);
      if (!archive || archive.serverId !== server.serverId || archive.deviceId !== server.deviceId) throw new Error('Unknown restore file');
      privatePaths.push(archive.path);
      if (action === 'backup.upload') {
        const header = require('../../protocol/src/index.ts').bulkHeaderSchema.parse(request.header);
        if (header.kind !== 'restore') throw new Error('Invalid restore transfer');
        markRestoreSent(server, archive.clientRequestId, privatePaths);
        const result = await links().upload(server, header, async () => archive.file, archive.sha256);
        if (!result.ok) throw new Error(result.reason === 'refused' ? result.error.message : result.reason);
        return;
      }
      if (action !== 'backup.close') throw new Error('Unknown backup action');
      archives.delete(request.token);
      await archive.file.close();
      // Another selection may have sent this request while the password dialog was open.
      if (request.restored !== true && [...archives.values()].some(other => other.commitRequestId === archive.commitRequestId)) return;
      const entries = readRestores(privatePaths);
      const remaining = entries.filter(entry => entry.commitRequestId !== archive.commitRequestId ||
        (request.restored !== true && entry.sent !== false));
      if (remaining.length !== entries.length) saveRestores(remaining, privatePaths);
    },
    async forget() {
      await this.close();
      fs.rmSync(restoreRecord, { force: true });
    },
    async close() {
      const files = [...archives.values()];
      archives.clear();
      destinations.clear();
      await Promise.all(files.map(({ file }) => file.close()));
    },
  };
}

module.exports = { createBackupHost, inspectArchive };

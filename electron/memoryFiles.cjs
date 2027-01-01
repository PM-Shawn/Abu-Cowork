const fs = require('node:fs');
const path = require('node:path');
const { assertMemoryFilename, isMemoryFilename, isMemoryType, MAX_MEMORY_FILES, memoryHash, memoryHeader,
  readMemoryEntry, isPrivateFilename, memoryCollisionFilename } = require('./generated/projectRuntime.cjs');
const { checked, stat, writeAtomic, readEntry, readRegular, identity, memoryContentHash, rebuildIndex,
  verifyStagedMemory } = require('./projectFiles.cjs');

const IMPORTED = '.memory-imported-v1';

function memoryPath(root, filename) {
  assertMemoryFilename(filename);
  const file = checked(root, 'memory/' + filename);
  const info = stat(file);
  if (info && !info.isFile()) throw new Error('Not a regular memory file');
  return file;
}

async function filenames(root) {
  const dir = checked(root, 'memory');
  if (!stat(dir)) return [];
  const files = await fs.promises.readdir(dir, { withFileTypes: true });
  return files.filter(file => isMemoryFilename(file.name))
    .map(file => file.name).sort();
}

function checkSpelling(names, filename) {
  if (names.some(name => name !== filename && name.normalize().toLowerCase() === filename.normalize().toLowerCase())) {
    throw new Error('Ambiguous memory filename');
  }
}

async function checkMemory(root, filename, requireMissing = false) {
  const dir = checked(root, 'memory');
  const info = stat(dir);
  if (info && !info.isDirectory()) throw new Error('Invalid memory directory');
  if (filename !== undefined) {
    const file = memoryPath(root, filename);
    const names = await filenames(root);
    checkSpelling(names, filename);
    if (requireMissing && (names.includes(filename) || stat(file))) throw new Error('Project memory exists');
    if (names.length > MAX_MEMORY_FILES) throw new Error('Memory scan limit exceeded');
  }
}

async function confirmOne(root, filename) {
  const file = memoryPath(root, filename);
  checkSpelling(await filenames(root), filename);
  if (!stat(file)) return;
  const result = await readRegular(file);
  return { filename, identity: result.identity, digest: memoryHash(result.raw) };
}

const SNAPSHOT_BATCH_SIZE = 8;

async function snapshot(root, strict = true, incoming) {
  async function readItem(filename) {
    const file = memoryPath(root, filename);
    const id = identity(file);
    const entry = await readEntry(root, 'memory/' + filename);
    if (!strict && entry.status === 'invalid') return;
    if (entry.status !== 'present' || id !== identity(file)) throw new Error('Invalid or changed memory');
    const timestamp = stat(file).mtimeMs;
    const header = memoryHeader(file.replaceAll('\\', '/'), entry,
      Number(entry.fields.created) || timestamp, Number(entry.fields.updated) || timestamp);
    return { ...header, identity: id, digest: memoryHash(entry.raw), contentHash: memoryContentHash(entry),
      duplicate: incoming && entry.content === incoming.content
        && (entry.isPrivate || (header.name === incoming.fields.name && header.type === incoming.fields.type)) };
  }
  const names = await filenames(root);
  const items = [];
  for (let i = 0; i < names.length; i += SNAPSHOT_BATCH_SIZE) {
    const batch = await Promise.all(names.slice(i, i + SNAPSHOT_BATCH_SIZE).map(readItem));
    for (const item of batch) if (item) items.push(item);
  }
  return items;
}

async function verifyConfirmation(root, items) {
  if (!Array.isArray(items)) throw new Error('Invalid memory confirmation');
  const seen = new Set();
  for (const item of items) {
    const file = memoryPath(root, item.filename);
    const entry = await readEntry(root, 'memory/' + item.filename);
    if (seen.has(item.filename) || entry.status !== 'present'
      || item.digest !== memoryHash(entry.raw) || item.identity !== identity(file)) {
      throw new Error('Memory changed during confirmation');
    }
    seen.add(item.filename);
  }
}

async function markImported(root, imported = null, pending) {
  await fs.promises.mkdir(root, { recursive: true });
  const marker = checked(root, IMPORTED);
  await writeAtomic(marker, JSON.stringify({ imported, pending }));
}

// A retained stage is the only unpublished copy. A published file can subsequently
// change names, become private or disappear without authorizing a second import.
async function importedHashes(root) {
  const { imported, pending } = JSON.parse((await readRegular(checked(root, IMPORTED))).raw);
  if (imported !== null && (!Array.isArray(imported) || imported.some(hash => !/^[a-f0-9]{64}$/.test(hash)))) {
    throw new Error('Invalid import marker');
  }
  if (!pending) return imported;
  const { importHash, filename, digest, stage, stageIdentity } = pending;
  if (!imported || !/^[a-f0-9]{64}$/.test(importHash) || !/^\.abu-write-[a-f0-9-]{36}$/.test(stage)) {
    throw new Error('Invalid pending import');
  }
  const file = memoryPath(root, filename);
  const temp = checked(root, 'memory/' + stage);
  if (stat(temp)) {
    const staged = await readRegular(temp);
    if (memoryHash(staged.raw) !== digest) throw new Error('Changed import stage');
    if (staged.identity === stageIdentity) {
      if (!stat(file)) await fs.promises.link(temp, file);
      else if (identity(file) !== stageIdentity) throw new Error('Occupied import destination');
    }
    await fs.promises.unlink(temp);
  }
  if (stat(file)) {
    const existing = await readEntry(root, 'memory/' + filename);
    if (existing.status !== 'present') throw new Error('Invalid import destination');
    if (memoryHash(existing.raw) !== digest) console.info('[memory] Keeping a changed import');
  }
  await rebuildIndex(root);
  imported.push(importHash);
  await markImported(root, imported);
  return imported;
}

async function beginImport(root) {
  const marker = checked(root, IMPORTED);
  let imported = [];
  if (stat(marker)) {
    imported = await importedHashes(root);
    if (imported === null) return null;
  } else {
    // Older installations have an index but no per-import marker.
    if (stat(checked(root, 'memory/MEMORY.md'))) {
      await markImported(root);
      return null;
    }
    await markImported(root, imported);
  }
  return imported;
}

async function removeLocal(root, filename, checkpoint, automatic = false, confirmed, replacementHash, registerDeletion) {
  const file = memoryPath(root, filename);
  checkpoint('memoryDelete', file);
  const entry = await readEntry(root, 'memory/' + filename);
  if (replacementHash) {
    if (entry.status !== 'present' || entry.isPrivate || memoryContentHash(entry) !== replacementHash) return 0;
  } else if (entry.status === 'missing' && !confirmed) return 0;
  if (entry.status !== 'present') throw new Error('Invalid memory');
  if (automatic && entry.isPrivate) return 0;
  if (confirmed && !replacementHash
    && (confirmed.digest !== memoryHash(entry.raw) || confirmed.identity !== identity(file))) {
    throw new Error('Changed memory');
  }
  if (!automatic && registerDeletion) await registerDeletion([file]);
  await fs.promises.unlink(memoryPath(root, filename));
  return 1;
}

// A partial clear must report the failure even if repairing the index succeeds.
async function withIndexRepair(root, operation, legacy) {
  const [result] = await Promise.allSettled([operation()]);
  if (result.status === 'fulfilled') return result.value;
  await rebuildIndex(root);
  if (legacy && stat(path.join(legacy, 'memory'))?.isDirectory()) await rebuildIndex(legacy, true);
  throw result.reason;
}

async function clearLocal(root, items, checkpoint, registerDeletion) {
  await verifyConfirmation(root, items);
  await markImported(root);
  return withIndexRepair(root, async () => {
    for (const item of items) await removeLocal(root, item.filename, checkpoint, false, item, undefined, registerDeletion);
    checkpoint('memoryIndex', root);
    await rebuildIndex(root);
    return items.length;
  });
}

async function saveMemory(root, request, context) {
  const { importHash } = request;
  if (importHash === undefined) return persistMemory(root, request, context);
  if (typeof importHash !== 'string' || !/^[a-f0-9]{64}$/.test(importHash)) throw new Error('Invalid import hash');
  const imported = await importedHashes(root);
  if (imported === null || imported.includes(importHash)) throw new Error('Import already completed');
  const name = await persistMemory(root, request, context, imported);
  await markImported(root, [...imported, importHash]);
  return name;
}

async function persistMemory(root, request, { checkpoint, globalRoot, invalidate }, imported) {
  const { content, originalHash, replaces } = request;
  let { filename } = request;
  const adding = originalHash === undefined;
  if (typeof content !== 'string') throw new Error('Invalid memory content');
  const incoming = await readMemoryEntry(async () => content);
  if (incoming.status !== 'present' || ((adding || incoming.fields.type !== undefined) && !isMemoryType(incoming.fields.type))
    || (incoming.isPrivate && !isPrivateFilename(filename) && adding)) throw new Error('Invalid memory');
  if (replaces !== undefined) {
    if (!adding) throw new Error('Unexpected memory replacement');
    assertMemoryFilename(replaces);
  }
  let file = memoryPath(root, filename);
  const names = await filenames(root);
  checkSpelling(names, filename);
  if (names.length > MAX_MEMORY_FILES) throw new Error('Memory scan limit exceeded');
  const automatic = request.extractionEpoch !== undefined || replaces !== undefined;
  const entries = adding && (automatic || names.length >= MAX_MEMORY_FILES) ? await snapshot(root, false, incoming) : [];
  const candidates = entries.filter(item => !item.private);
  const replace = candidates.find(item => item.filename === replaces && item.contentHash === request.replacesHash);
  if (replaces !== undefined && !replace) return;
  if (automatic && entries.some(item => item.duplicate)) return;
  if (automatic && root !== globalRoot &&
      (await snapshot(globalRoot, false, incoming)).some(item => item.private && item.duplicate)) return;
  if (!adding) {
    const previous = await readEntry(root, 'memory/' + filename);
    if (previous.status !== 'present' || memoryHash(previous.raw) !== originalHash) throw new Error('Changed memory');
    if (incoming.isPrivate && !previous.isPrivate && !isPrivateFilename(filename)) throw new Error('Private rename required');
  } else {
    let n = 1;
    while (stat(file)) {
      const existing = await readEntry(root, 'memory/' + filename);
      if (existing.status !== 'present') throw new Error('Invalid memory');
      if (!incoming.isPrivate && !existing.isPrivate && existing.content === incoming.content
        && ['name', 'description', 'type'].every(field => existing.fields[field] === incoming.fields[field])) {
        return filename;
      }
      filename = memoryCollisionFilename(request.filename, ++n, incoming.isPrivate ? incoming.fields.created ?? '' : undefined);
      file = memoryPath(root, filename);
    }
  }
  const victim = replace ?? (names.length >= MAX_MEMORY_FILES
    ? candidates.filter(item => item.filename !== replaces).sort((a, b) => a.updated - b.updated)[0] : undefined);
  if (adding && names.length >= MAX_MEMORY_FILES && !victim) throw new Error('No public memory to evict');
  if ((incoming.isPrivate && !request.touch) || (victim && !automatic)) invalidate(root);
  await fs.promises.mkdir(checked(root, 'memory'), { recursive: true });
  checkpoint('memoryWrite', file);
  const publish = () => writeAtomic(memoryPath(root, filename), content, adding, async temp => {
    const staged = await verifyStagedMemory(temp, content);
    if (replace) {
      const current = await readEntry(root, 'memory/' + replaces);
      if (current.status !== 'present' || current.isPrivate || memoryContentHash(current) !== request.replacesHash) return 'cancel';
    }
    if (imported) {
      await markImported(root, imported, { filename, importHash: request.importHash, digest: memoryHash(content),
        stage: path.basename(temp), stageIdentity: staged.identity });
      return 'retain';
    }
    if (!adding) {
      if (!request.touch) {
        checkpoint('memoryIndex', root);
        await rebuildIndex(root, false, new Set(), { filename, entry: staged.entry });
      }
      if (memoryHash((await readRegular(file)).raw) !== originalHash) throw new Error('Changed memory');
    }
  });
  if (!adding) {
    await withIndexRepair(root, publish);
    return filename;
  }
  if (!await publish()) return;
  const published = identity(file);
  checkpoint('memorySaved', file);
  const saved = await readEntry(root, 'memory/' + filename);
  if (saved.status !== 'present' || saved.raw !== content) throw new Error('Memory verification failed');
  await rebuildIndex(root);
  if (victim && victim.filename !== filename) {
    const removed = await removeLocal(root, victim.filename, checkpoint, true, victim, replace?.contentHash);
    if (!removed && replace) {
      await removeLocal(root, filename, checkpoint, false, { digest: memoryHash(content), identity: published });
      await rebuildIndex(root);
      return;
    }
    await rebuildIndex(root);
  }
  return filename;
}

module.exports = { beginImport, checkMemory, snapshot, confirmOne, verifyConfirmation, identity, markImported,
  removeLocal, clearLocal, saveMemory, withIndexRepair };

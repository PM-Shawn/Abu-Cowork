const fs = require('node:fs');
const path = require('node:path');
const { memoryHash, privateFilename, privateContent, readMemoryEntry } = require('./generated/projectRuntime.cjs');
const { checked, stat, writeAtomic, isMemory, memoryContentHash, rebuildIndex, readRegular, verifyStagedMemory } = require('./projectFiles.cjs');

// A public source has no private flag for startup to recognize after interruption.
const intentName = (filename, raw) => '.abu-privatizing-' + memoryHash(filename + '\0' + raw);

async function finishRename(original, raw, target, expectedHash, track) {
  const saved = await readMemoryEntry(async () => (await readRegular(target)).raw);
  if (saved.status !== 'present' || !saved.isPrivate || memoryHash(saved.raw) !== expectedHash) {
    throw new Error('Private memory verification failed');
  }
  if ((await readRegular(original)).raw !== raw) throw new Error('Memory changed during rename');
  await track(path.basename(original), path.basename(target));
  await fs.promises.unlink(original);
}

async function makePrivate(root, filename, entry, checkpoint, track, replacement, edit = false) {
  const original = checked(root, 'memory/' + filename);
  const data = privateContent(replacement ?? entry);
  let name = privateFilename(filename, entry.fields.created);
  const prepare = async temp => {
    const staged = await verifyStagedMemory(temp, data);
    if (!staged.entry.isPrivate) throw new Error('Invalid private memory');
    if (edit) {
      checkpoint('memoryIndex', root);
      await rebuildIndex(root, false, new Set(name === filename ? [] : [filename]), { filename: name, entry: staged.entry });
      if ((await readRegular(original)).raw !== entry.raw) throw new Error('Changed memory');
    }
  };
  if (name === filename) {
    if (data !== entry.raw) await writeAtomic(original, data, false, prepare);
    return name;
  }
  let target = checked(root, 'memory/' + name);
  if (stat(target) && (await readRegular(target)).raw !== data) {
    name = privateFilename(filename, entry.fields.created, memoryHash(entry.raw));
    target = checked(root, 'memory/' + name);
  }
  const intent = entry.isPrivate ? null : checked(root, intentName(filename, entry.raw));
  const expectedHash = memoryHash(data);
  const prepareRename = async temp => {
    await prepare(temp);
    if (intent) await writeAtomic(intent, JSON.stringify({ name, expectedHash }));
  };
  if (!stat(target)) {
    const info = stat(original);
    await writeAtomic(target, data, true, prepareRename);
    await fs.promises.utimes(target, info.atimeMs / 1000, info.mtimeMs / 1000);
  } else await prepareRename(target);
  checkpoint('privateWritten', target);
  await finishRename(original, entry.raw, target, expectedHash, track);
  if (intent) await fs.promises.unlink(intent);
  checkpoint('privateDeleted', root);
  return name;
}

async function preparePrivateNames(home, checkpoint, track, renamed, blocked, skip) {
  const base = checked(home, '.abu');
  const projects = checked(base, 'projects');
  const roots = [base];
  if (stat(projects)) {
    for (const folder of await fs.promises.readdir(projects, { withFileTypes: true })) {
      if (folder.isDirectory() && !folder.name.startsWith('.migrating-')) roots.push(path.join(projects, folder.name));
    }
  }
  async function processDirectory(root) {
    const dir = path.join(root, 'memory');
    if (!stat(dir)?.isDirectory() || await skip(root)) return;
    const skipped = new Set();
    const intents = new Set((await fs.promises.readdir(root, { withFileTypes: true }))
      .filter(file => file.isFile() && /^\.abu-privatizing-[a-f0-9]{64}$/.test(file.name)).map(file => file.name));
    for (const file of await fs.promises.readdir(dir, { withFileTypes: true })) {
      if (!file.isFile() || !isMemory('memory/' + file.name)) continue;
      const entry = await readMemoryEntry(async () => (await readRegular(path.join(dir, file.name))).raw);
      if (entry.status !== 'present') {
        skipped.add(file.name);
        if (entry.status !== 'missing') console.warn('[memory] Skipped memory', entry.status);
        continue;
      }
      const record = async (from, to) => {
        await track(root, from, to, memoryContentHash(entry), !entry.isPrivate);
        renamed.add(path.join(root, memoryHash(from)));
      };
      if (entry.isPrivate) {
        await makePrivate(root, file.name, entry, checkpoint, record);
      } else if (intents.size && intents.has(intentName(file.name, entry.raw))) {
        const intent = checked(root, intentName(file.name, entry.raw));
        const { name, expectedHash } = JSON.parse(await fs.promises.readFile(intent, 'utf8'));
        if (name === file.name || (name !== privateFilename(file.name, entry.fields.created)
          && name !== privateFilename(file.name, entry.fields.created, memoryHash(entry.raw)))) {
          throw new Error('Invalid private memory destination');
        }
        const target = checked(root, 'memory/' + name);
        if (stat(target)) {
          await finishRename(checked(root, 'memory/' + file.name), entry.raw, target, expectedHash, record);
        }
      }
    }
    if (!skipped.size) {
      for (const intent of intents) await fs.promises.unlink(checked(root, intent));
    }
    checkpoint('privateIndex', root);
    await rebuildIndex(root, true, skipped);
  }
  for (const root of roots) {
    const [result] = await Promise.allSettled([processDirectory(root)]);
    if (result.status === 'rejected') {
      blocked.add(root);
      console.error('[memory] Private memory preparation failed', result.reason.code ?? result.reason.name);
    }
  }
}

module.exports = { preparePrivateNames, makePrivate };

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { verifyConfirmation, identity, markImported } = require('./memoryFiles.cjs');
const { privateFilename, isPrivateFilename, memoryHash } = require('./generated/projectRuntime.cjs');
const { RECORD, SKILL_IMPORT, checked, stat, writeAtomic, inventory, copyVerified, isMemory, readEntry,
  memoryContentHash, withAccessHistory, rebuildIndex } = require('./projectFiles.cjs');

const under = (file, dir) => file === dir || file.startsWith(dir + '/');
const original = file => file.sourcePath ?? file.path;
const tracked = (entry, target = entry.path) => ({
  path: target, sha256: entry.sha256, ...(target === entry.path ? {} : { sourcePath: entry.path }),
});
async function save(root, record, name = RECORD) {
  const file = checked(root, name);
  const text = JSON.stringify(record, null, 2) + '\n';
  if (!stat(file) || await fs.promises.readFile(file, 'utf8') !== text) await writeAtomic(file, text);
}

function legacyRoot(projects, source) {
  if (!source) return null;
  const info = stat(path.join(projects, source));
  if (info?.isSymbolicLink()) {
    console.warn('[projects] Skipping linked project', source);
    return null;
  }
  if (info && !info.isDirectory()) throw new Error('Invalid legacy directory');
  return info ? checked(projects, source) : null;
}

function skillRoot(relative) {
  const parts = relative.split('/');
  if (parts[1] !== 'drafts') return parts.slice(0, 2).join('/');
  return parts.slice(0, parts[2] === '.trash' ? 4 : 3).join('/');
}

function matches(files, previous, unit) {
  const current = [...files.values()].filter(file => under(file.path, unit));
  return current.length === previous.length && previous.every(file =>
    !file.skipped && files.get(file.path)?.sha256 === file.sha256);
}

// Keep the old directory until the verified replacement and its manifest agree.
const SKILL_STAGE = '.abu-skill-update';

async function finishSkillUpdate(root, record, checkpoint, progress) {
  const stage = checked(root, SKILL_STAGE);
  if (record.skillUpdate) {
    const { unit, files, local = [] } = record.skillUpdate;
    if (!unit.startsWith('skills/') || skillRoot(unit) !== unit || !files.length
      || [...files, ...local].some(file => skillRoot(file.path) !== unit)) throw new Error('Invalid skill update');
    const expected = files.concat(local.filter(item => !files.some(file => file.path === item.path)));
    const dest = checked(root, unit);
    const next = checked(stage, unit);
    const backup = checked(stage, 'previous');
    let conflict = false;
    if (stat(next)) {
      if (!matches((await inventory(stage, false, unit)).files, expected, unit)) throw new Error('Incomplete skill update');
      await fs.promises.mkdir(path.dirname(dest), { recursive: true });
      if (stat(dest)) {
        const before = record.skillUpdate.local ?? record.files.filter(file => under(file.path, unit));
        conflict = !!stat(backup) || !matches((await inventory(root, false, unit)).files, before, unit);
        if (!conflict) {
          await fs.promises.rename(dest, backup);
          checkpoint('skillMoved', dest);
        }
      }
      if (!conflict) {
        await fs.promises.rename(next, dest);
        checkpoint('skillPublished', dest);
      }
    }
    // The atomic rename consumes next. Later edits belong to the user.
    if (!matches((await inventory(root, false, unit)).files, expected, unit)) conflict = true;
    if (conflict) console.warn('[projects] Keeping local skill', unit);
    record.files = record.files.filter(file => !under(file.path, unit))
      .concat(conflict ? files.map(file => ({ ...file, skipped: true })) : files);
    delete record.skillUpdate;
    await save(root, record, progress);
  }
  if (stat(stage)) await fs.promises.rm(stage, { recursive: true });
}

async function updateSkill(old, root, record, unit, incoming, checkpoint, progress, local) {
  const stage = checked(root, SKILL_STAGE);
  await fs.promises.mkdir(stage);
  for (const file of incoming) await copyVerified(old, stage, file, file.path, checkpoint);
  record.skillUpdate = { unit, files: incoming.map(file => tracked(file)) };
  if (local) {
    for (const file of local) {
      if (!incoming.some(item => item.path === file.path)) await copyVerified(root, stage, file, file.path, checkpoint);
    }
    record.skillUpdate.local = local.map(file => tracked(file));
  }
  await save(root, record, progress);
  await finishSkillUpdate(root, record, checkpoint, progress);
}

async function copyMemory(old, root, file, local, previous, checkpoint, deleting = false) {
  async function track(target) {
    const result = tracked(file, target);
    if (isMemory(target)) {
      const entry = await readEntry(root, target);
      if (entry.status === 'present' && !entry.isPrivate) result.contentHash = memoryContentHash(entry);
    }
    return result;
  }
  let target = previous?.path ?? file.path;
  const here = local.get(target);
  if (!deleting && here?.sha256 === file.sha256) return track(target);
  // A published private name can be public again, then made private without a rename.
  if (!deleting && here && previous?.contentHash && isPrivateFilename(path.basename(file.path))) {
    const entry = await readEntry(root, target);
    const replacement = await readEntry(old, file.path);
    if (entry.status === 'present' && replacement.isPrivate && memoryContentHash(entry) === previous.contentHash) {
      if (memoryHash(replacement.raw) !== file.sha256) throw new Error('Private source changed');
      const data = withAccessHistory(replacement, entry);
      await writeAtomic(checked(root, target), data);
      local.set(target, { path: target, sha256: memoryHash(data) });
      return tracked(file, target);
    }
  }
  if (deleting || (previous ? here?.sha256 !== previous.sha256 : here)) {
    const suffix = path.extname(file.path);
    const filename = path.basename(file.path);
    const base = 'memory/import_' + createHash('sha256').update(file.path).update(file.sha256).digest('hex');
    const privateCopy = isPrivateFilename(filename);
    target = privateCopy ? 'memory/' + privateFilename(filename, undefined, file.sha256) : base + suffix;
    let counter = 0;
    while (local.has(target)) {
      if (local.get(target).sha256 === file.sha256 && target !== previous?.path) return track(target);
      if (privateCopy) throw new Error('Private memory conflict');
      target = base + '_' + ++counter + suffix;
    }
  }
  await copyVerified(old, root, file, target, checkpoint);
  local.set(target, tracked(file, target));
  return track(target);
}

async function mergeLegacy(old, root, record, checkpoint, initial, progress) {
  const legacy = await inventory(old, true);
  const local = await inventory(root);
  const previous = new Map(record.files.map(file => [original(file), file]));
  const units = new Set();
  for (const file of legacy.files.values()) {
    if (file.path.startsWith('skills/')) {
      units.add(skillRoot(file.path));
      continue;
    }
    const prior = previous.get(file.path);
    if (prior?.sha256 === file.sha256) continue;
    if (!isMemory(file.path) && local.files.has(file.path) && local.files.get(file.path).sha256 !== prior?.sha256) continue;
    previous.set(file.path, await copyMemory(old, root, file, local.files, prior, checkpoint));
  }
  for (const unit of units) {
    const before = record.files.filter(file => under(file.path, unit));
    const incoming = [...legacy.files.values()].filter(file => under(file.path, unit));
    if (incoming.length === before.length && before.every(file =>
      legacy.files.get(file.path)?.sha256 === file.sha256)) continue;
    const identical = matches(local.files, incoming, unit);
    const firstCopy = initial && !before.length;
    const conflict = firstCopy
      ? incoming.some(file => local.files.has(file.path) && local.files.get(file.path).sha256 !== file.sha256)
      : !identical && !matches(local.files, before, unit);
    if (conflict) console.warn('[projects] Keeping local skill', unit);
    if (!conflict && !identical) {
      if (progress) {
        const existing = firstCopy ? [...local.files.values()].filter(file => under(file.path, unit)) : undefined;
        await updateSkill(old, root, record, unit, incoming, checkpoint, progress, existing);
      } else {
        // A fresh project is already staged and published as one directory.
        for (const file of incoming) await copyVerified(old, root, file, file.path, checkpoint);
      }
    }
    for (const file of before) previous.delete(file.path);
    const unitFiles = progress && !conflict && !identical
      ? record.files.filter(file => under(file.path, unit))
      : incoming.map(file => conflict ? { ...tracked(file), skipped: true } : tracked(file));
    for (const file of unitFiles) previous.set(file.path, file);
  }
  if (initial) {
    for (const dir of legacy.directories.reverse()) {
      if (local.directories.some(item => item.path === dir.path)) continue;
      const dest = checked(root, dir.path);
      await fs.promises.mkdir(dest, { recursive: true });
      await fs.promises.chmod(dest, dir.info.mode & 0o777);
      await fs.promises.utimes(dest, dir.info.atimeMs / 1000, dir.info.mtimeMs / 1000);
    }
  }
  record.files = [...previous.values()];
}

async function migrate(projects, key, record, initial, checkpoint) {
  const final = checked(projects, key);
  const stage = checked(projects, '.migrating-' + key);
  if (stat(stage)) await fs.promises.rm(stage, { recursive: true });
  const root = stat(final) ? final : stage;
  if (root === stage) await fs.promises.mkdir(stage);
  // Existing folders need durable per-skill progress before the first project record.
  const progress = root === stage ? null : initial ? SKILL_IMPORT : RECORD;
  if (progress) await finishSkillUpdate(root, record, checkpoint, progress);
  const old = legacyRoot(projects, record.source);
  if (old) await mergeLegacy(old, root, record, checkpoint, initial, progress);
  await rebuildIndex(root);
  await save(root, record);
  if (progress === SKILL_IMPORT) await fs.promises.rm(checked(root, SKILL_IMPORT), { force: true });
  checkpoint('recorded', root);
  if (root === stage) await fs.promises.rename(stage, final);
}

function validateDeletion(target, trash) {
  if (target === 'memory' || isMemory(target)) {
    if (trash !== undefined) throw new Error('Unexpected trash request');
    return 'file';
  }
  const match = /^skills\/(drafts\/)?([^/]+)(?:\/(?:scripts|assets|references|templates)\/(.+))?$/.exec(target);
  if (!match || match[2].startsWith('.') || match[2].toLowerCase() === 'drafts') throw new Error('Invalid skill target');
  if (match[1] && !match[3]) {
    if (typeof trash !== 'string' || !trash.startsWith(match[2] + '-') || !/^\d+$/.test(trash.slice(match[2].length + 1))) {
      throw new Error('Invalid draft trash entry');
    }
  } else if (trash !== undefined) throw new Error('Unexpected trash request');
  return match[3] ? 'file' : 'skill';
}

function targetDigest(local, target) {
  const contents = [...local.files.values()].filter(file => under(file.path, target))
    .map(file => [file.path.slice(target.length), file.sha256]);
  const folders = local.directories.filter(dir => under(dir.path, target)).map(dir => dir.path.slice(target.length));
  return createHash('sha256').update(JSON.stringify([contents, folders])).digest('hex');
}

async function deleteProjectFiles(projects, root, record, request, checkpoint) {
  const local = await inventory(root);
  if (!record.deleting) {
    const { target, trash } = request;
    checked(root, target);
    const kind = validateDeletion(target, trash);
    const confirmed = target === 'memory' || isMemory(target) ? request.confirmed : undefined;
    if (target === 'memory' || confirmed) await verifyConfirmation(root, confirmed);
    const targets = target === 'memory'
      ? confirmed.map(item => 'memory/' + item.filename)
      : [target];
    for (const relative of targets) {
      if (isMemory(relative)) {
        const entry = await readEntry(root, relative);
        if (entry.status === 'missing') return 0;
        if (entry.status === 'invalid') throw new Error('Invalid memory');
      }
      const present = kind === 'file' ? local.files.has(relative) : local.directories.some(dir => dir.path === relative);
      if (!present) throw new Error('Missing or invalid project entry');
    }
    if (trash && stat(checked(root, 'skills/drafts/.trash/' + trash))) throw new Error('Trash entry exists');
    if (target === 'memory') await markImported(root);
    record.deleting = { targets, trash, digests: targets.map(target => targetDigest(local, target)),
      identities: confirmed?.map(item => item.identity) };
    await save(root, record);
    checkpoint('deleting', root);
  }

  const { targets, trash, digests, identities } = record.deleting;
  const hasOriginal = record.files.some(file => targets.some(target => under(file.path, target)));
  const old = hasOriginal && legacyRoot(projects, record.source);
  const legacy = old ? await inventory(old, true) : null;
  let updateLegacyIndex = false;
  for (const [i, target] of targets.entries()) {
    const dest = checked(root, target);
    const kind = validateDeletion(target, trash);
    if (target === 'memory') throw new Error('Invalid deletion record');
    const current = stat(dest);
    if (current && (kind === 'file' ? !current.isFile() : !current.isDirectory())) {
      throw new Error('Project entry type changed');
    }
    const prior = record.files.filter(file => under(file.path, target));
    if (isMemory(target)) checkpoint('memoryDelete', dest);
    if (identities && current && identity(dest) !== identities[i]) {
      if (request) throw new Error('Memory changed during clear');
      continue;
    }
    if (legacy && prior.length) {
      if (isMemory(target)) {
        const file = legacy.files.get(original(prior[0]));
        if (!file || file.sha256 === prior[0].sha256) updateLegacyIndex = true;
        if (file && file.sha256 === prior[0].sha256) {
          await fs.promises.unlink(checked(old, file.path));
        } else if (file) {
          record.files.push(await copyMemory(old, root, file, local.files, prior[0], checkpoint, true));
        }
      } else if (matches(legacy.files, prior, target) && !legacy.links.some(link => under(link, target))) {
        await fs.promises.rm(checked(old, target), { recursive: kind === 'skill' });
      } else {
        console.warn('[projects] Keeping changed legacy skill', target);
        for (const file of prior) file.skipped = true;
      }
    }
    checkpoint('legacyDeleted', root);
    if (stat(dest) && digests[i] === targetDigest(await inventory(root, false, target), target)
      && (!identities || identity(dest) === identities[i])) {
      if (trash) {
        const moved = checked(root, 'skills/drafts/.trash/' + trash);
        await fs.promises.mkdir(path.dirname(moved), { recursive: true });
        await fs.promises.rename(dest, moved);
      } else if (kind === 'file') {
        await fs.promises.unlink(dest);
      } else {
        await fs.promises.rm(dest, { recursive: true });
      }
    } else if (identities && request) throw new Error('Memory changed during clear');
    record.files = record.files.filter(file => !prior.includes(file) || file.skipped);
  }
  if (targets.some(isMemory)) {
    checkpoint('memoryIndex', root);
    await rebuildIndex(root);
    if (updateLegacyIndex && !legacy.links.includes('memory')) await rebuildIndex(old, true);
  }
  delete record.deleting;
  await save(root, record);
  return targets.length;
}

module.exports = { migrate, deleteProjectFiles, legacyRoot, save };

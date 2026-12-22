const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { verifyConfirmation, identity, markImported } = require('./memoryFiles.cjs');
const { privateFilename, isPrivateFilename, memoryHash, memorySyncHash, parseMemoryEntry } = require('./generated/projectRuntime.cjs');
const { RECORD, SKILL_IMPORT, checked, stat, writeAtomic, inventory, digest, copyVerified, isMemory, readEntry, readRegular,
  memoryContentHash, withAccessHistory, rebuildIndex } = require('./projectFiles.cjs');

const under = (file, dir) => file === dir || file.startsWith(dir + '/');
const original = file => file.sourcePath ?? file.path;
const tracked = (entry, target = entry.path) => ({
  path: target, sha256: entry.sha256, ...(target === original(entry) ? {} : { sourcePath: original(entry) }),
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

function importedSkill(unit, counter) {
  const base = unit.slice(0, unit.lastIndexOf('/') + 1);
  return base + 'import_' + memoryHash(unit).slice(0, 32) + (counter ? '_' + counter : '');
}

function isSkillImport(file) {
  if (!file.sourcePath.startsWith('skills/') || !file.path.startsWith('skills/')) return false;
  const source = skillRoot(file.sourcePath);
  const target = skillRoot(file.path);
  const counter = Number(/_(\d+)$/.exec(target)?.[1] ?? 0);
  return source !== target && target === importedSkill(source, counter)
    && file.path === target + file.sourcePath.slice(source.length);
}

function matches(files, previous, unit) {
  const current = [...files.values()].filter(file => under(file.path, unit));
  return current.length === previous.length && previous.every(file =>
    !file.skipped && files.get(file.path)?.sha256 === file.sha256);
}

function sameTree(root, tree) {
  return [...tree.directories, ...tree.files.values()].every(({ path: relative, info }) => {
    const latest = stat(checked(root, relative));
    return latest && latest.dev === info.dev && latest.ino === info.ino && latest.ctimeMs === info.ctimeMs;
  });
}

// An unavailable original cannot justify removing a copy.
async function readOriginal(projects, source, relative) {
  try {
    const root = checked(projects, source);
    if (!stat(root)?.isDirectory()) return null;
    const target = checked(root, relative);
    if (isMemory(relative)) return stat(target)?.isFile() ? await readRegular(target) : null;
    return stat(target)?.isDirectory() ? await inventory(root, true, relative) : null;
  } catch (error) {
    console.warn('[projects] Keeping a project copy: its legacy original cannot be read', error?.name, error?.code);
    return null;
  }
}

function originalUnchanged(projects, source, relative, before) {
  try {
    const root = checked(projects, source);
    return isMemory(relative) ? identity(checked(root, relative)) === before.identity : sameTree(root, before);
  } catch (error) {
    console.warn('[projects] Keeping a project copy: its legacy original cannot be checked again', error?.name, error?.code);
    return false;
  }
}

// Keep literal continuation lines in legacy descriptions when comparing access-only changes.
function withoutAccess(entry) {
  const { accessCount, updated } = entry.positions;
  return entry.raw.split('\n').filter((_, line) => line !== accessCount && line !== updated).join('\n');
}

async function sameMemory(root, file, source) {
  const localHash = await digest(checked(root, file.path));
  const sourceHash = memoryHash(source.raw);
  if (localHash === file.sha256 && sourceHash === file.sha256) return true;
  const local = await readEntry(root, file.path);
  const legacy = parseMemoryEntry(source.raw);
  if (local.status !== 'present' || legacy.status !== 'present') return false;
  const hash = memorySyncHash(local);
  // For older manifests one exact match must still establish the copied version.
  return hash === memorySyncHash(legacy) && withoutAccess(local) === withoutAccess(legacy) &&
    (localHash === file.sha256 || sourceHash === file.sha256 || hash === file.syncHash);
}

async function releaseCopies(projects, key, record, checkpoint) {
  const root = checked(projects, key);
  if (record.skillUpdate) await finishSkillUpdate(root, record, checkpoint, RECORD);
  const skills = new Map();
  for (const file of record.files) {
    if (file.path.startsWith('skills/')) {
      const unit = skillRoot(file.path);
      if (!skills.has(unit)) skills.set(unit, []);
      skills.get(unit).push(file);
      continue;
    }
    if (!isMemory(file.path) || file.skipped) continue;
    const target = checked(root, file.path);
    if (!stat(target)?.isFile()) continue;
    const relative = original(file);
    const source = await readOriginal(projects, record.source, relative);
    if (!source) continue;
    const id = identity(target);
    if (!await sameMemory(root, file, source)) continue;
    checkpoint('assignmentChecked', target);
    if (!originalUnchanged(projects, record.source, relative, source)
      || !stat(checked(root, file.path))?.isFile() || id !== identity(target)) continue;
    console.warn('[projects] Removing an unchanged memory copy after project assignment');
    fs.unlinkSync(target);
    checkpoint('assignmentRemoved', target);
  }
  // Publish a whole skill removal atomically. Migration discards the staging area on restart.
  const stage = checked(projects, '.migrating-' + key);
  if (stat(stage)) await fs.promises.rm(stage, { recursive: true });
  for (const [unit, files] of skills) {
    const target = checked(root, unit);
    if (!stat(target)?.isDirectory() || files.some(file => file.path === unit || file.skipped)) continue;
    const dest = checked(stage, unit);
    await fs.promises.mkdir(path.dirname(dest), { recursive: true });
    const current = await inventory(root, true, unit);
    if (current.links.length || !matches(current.files, files, unit)) continue;
    const hash = targetDigest(current, unit);
    const tree = files.find(file => file.skillHash)?.skillHash;
    if (tree ? hash !== tree
      : current.directories.some(dir => !files.some(file => under(file.path, dir.path)))) continue;
    const relative = skillRoot(original(files[0]));
    if (files.some(file => skillRoot(original(file)) !== relative)) continue;
    const source = await readOriginal(projects, record.source, relative);
    if (!source || source.links.length || targetDigest(source, relative) !== hash) continue;
    checkpoint('assignmentChecked', target);
    if (!originalUnchanged(projects, record.source, relative, source) || !sameTree(root, current)) continue;
    console.warn('[projects] Removing an unchanged skill copy after project assignment');
    fs.renameSync(target, dest);
    checkpoint('assignmentRemoved', target);
  }
  record.source = null;
  record.files = [];
  delete record.syncedOnly;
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
  for (const file of incoming) await copyVerified(old, stage, { ...file, path: original(file) }, file.path, checkpoint, true);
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
      if (entry.status === 'present' && memoryHash(entry.raw) === file.sha256) {
        result.syncHash = memorySyncHash(entry);
        if (!entry.isPrivate) result.contentHash = memoryContentHash(entry);
      }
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
      return { ...tracked(file, target), syncHash: memorySyncHash(replacement) };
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
      counter++;
      target = privateCopy ? 'memory/' + privateFilename(filename, undefined, file.sha256 + ':' + counter)
        : base + '_' + counter + suffix;
    }
  }
  await copyVerified(old, root, file, target, checkpoint, !local.has(target));
  local.set(target, tracked(file, target));
  return track(target);
}

async function mergeLegacy(old, root, record, checkpoint, initial, progress, decision, adopting) {
  const legacy = await inventory(old, true);
  const local = await inventory(root);
  const previous = new Map(record.files.map(file => [original(file), file]));
  const units = new Set();
  const destinations = new Map();
  const keep = new Set();
  for (const file of legacy.files.values()) {
    const prior = previous.get(file.path);
    const choice = decision?.(file.path, prior?.path ?? file.path);
    if (choice === false) {
      keep.add(file.path);
      continue;
    }
    if (file.path.startsWith('skills/')) {
      units.add(skillRoot(file.path));
      continue;
    }
    if (prior?.sha256 === file.sha256) continue;
    if (choice === 'replace') {
      const target = prior?.path ?? file.path;
      if (local.files.get(target)?.sha256 !== file.sha256) await copyVerified(old, root, file, target, checkpoint);
      previous.set(file.path, tracked(file, target));
      continue;
    }
    if (!isMemory(file.path) && local.files.has(file.path) && local.files.get(file.path).sha256 !== prior?.sha256) continue;
    previous.set(file.path, await copyMemory(old, root, file, local.files, prior, checkpoint));
  }
  for (const source of units) {
    const before = record.files.filter(file => under(original(file), source));
    const originals = [...legacy.files.values()].filter(file => under(file.path, source) && !keep.has(file.path));
    let unit = before.length ? skillRoot(before[0].path) : source;
    if (adopting && !before.length && stat(checked(root, source)) && !matches(local.files, originals, source)) {
      let counter = 0;
      do { unit = importedSkill(source, counter++); } while (stat(checked(root, unit)) || stat(checked(old, unit)));
    }
    if (unit !== source) destinations.set(source, unit);
    const incoming = unit === source ? originals : originals.map(file => ({
      ...file, sourcePath: file.path, path: unit + file.path.slice(source.length),
    }));
    if (incoming.length === before.length && before.every(file =>
      legacy.files.get(original(file))?.sha256 === file.sha256)) continue;
    const identical = matches(local.files, incoming, unit);
    const firstCopy = initial && !before.length;
    const remote = decision && incoming.every(file => !local.files.has(file.path)
      || file.sha256 === local.files.get(file.path).sha256 || decision(file.path, file.path) === 'replace');
    const conflict = firstCopy
      ? incoming.some(file => local.files.has(file.path) && local.files.get(file.path).sha256 !== file.sha256)
      : !identical && !matches(local.files, before, unit);
    const retain = conflict && !remote;
    if (retain) console.warn('[projects] Keeping local skill', unit);
    if (!retain && !identical) {
      if (progress) {
        const existing = firstCopy || remote ? [...local.files.values()].filter(file => under(file.path, unit)) : undefined;
        await updateSkill(old, root, record, unit, incoming, checkpoint, progress, existing);
      } else {
        // A fresh project is already staged and published as one directory.
        for (const file of incoming) await copyVerified(old, root, file, file.path, checkpoint);
      }
    }
    for (const file of before) previous.delete(original(file));
    const unitFiles = progress && !retain && !identical
      ? record.files.filter(file => under(file.path, unit))
      : incoming.map(file => retain ? { ...tracked(file), skipped: true } : tracked(file));
    if (initial && !retain && unitFiles.length) unitFiles[0].skillHash = targetDigest(legacy, source);
    for (const file of unitFiles) previous.set(original(file), file);
  }
  if (initial) {
    for (const dir of legacy.directories.reverse()) {
      const source = skillRoot(dir.path);
      const target = destinations.has(source) ? destinations.get(source) + dir.path.slice(source.length) : dir.path;
      if (local.directories.some(item => item.path === target)) continue;
      const dest = checked(root, target);
      await fs.promises.mkdir(dest, { recursive: true });
      await fs.promises.chmod(dest, dir.info.mode & 0o777);
      await fs.promises.utimes(dest, dir.info.atimeMs / 1000, dir.info.mtimeMs / 1000);
    }
  }
  record.files = [...previous.values()];
}

async function migrate(projects, key, record, initial, checkpoint, decision, adopting = false) {
  const final = checked(projects, key);
  const stage = checked(projects, '.migrating-' + key);
  if (stat(stage)) await fs.promises.rm(stage, { recursive: true });
  const root = stat(final) ? final : stage;
  if (root === stage) await fs.promises.mkdir(stage);
  // Existing folders need durable per-skill progress before the first project record.
  const progress = root === stage ? null : initial ? SKILL_IMPORT : RECORD;
  if (progress) await finishSkillUpdate(root, record, checkpoint, progress);
  const old = legacyRoot(projects, record.source);
  if (old && !record.syncedOnly) await mergeLegacy(old, root, record, checkpoint, initial, progress, decision, adopting);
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

async function confirmSkillTree(root, target, expected) {
  const current = await inventory(root, false, target);
  if (targetDigest(current, target) !== expected) throw new Error('Skill changed during deletion');
}

async function deleteProjectFiles(projects, root, record, request, checkpoint, registerDeletion) {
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
          if (registerDeletion) await registerDeletion([checked(old, file.path)]);
          await fs.promises.unlink(checked(old, file.path));
        } else if (file) {
          record.files.push(await copyMemory(old, root, file, local.files, prior[0], checkpoint, true));
        }
      } else {
        const source = kind === 'skill' ? skillRoot(original(prior[0])) : original(prior[0]);
        const originals = prior.map(file => ({ ...file, path: original(file) }));
        if (originals.every(file => under(file.path, source)) && matches(legacy.files, originals, source)
          && !legacy.links.some(link => under(link, source))) {
          if (registerDeletion) await registerDeletion(originals.map(file => checked(old, file.path)));
          if (kind === 'skill') await confirmSkillTree(old, source, targetDigest(legacy, source));
          await fs.promises.rm(checked(old, source), { recursive: kind === 'skill' });
        } else {
          console.warn('[projects] Keeping changed legacy skill', target);
          for (const file of prior) file.skipped = true;
        }
      }
    }
    checkpoint('legacyDeleted', root);
    if (stat(dest) && digests[i] === targetDigest(await inventory(root, false, target), target)
      && (!identities || identity(dest) === identities[i])) {
      if (registerDeletion) await registerDeletion([...local.files.keys()].filter(file => under(file, target))
        .map(file => checked(root, file)));
      if (kind === 'skill') await confirmSkillTree(root, target, digests[i]);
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

module.exports = { migrate, deleteProjectFiles, legacyRoot, save, releaseCopies, isSkillImport };

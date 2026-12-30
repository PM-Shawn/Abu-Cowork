const fs = require('node:fs');
const path = require('node:path');
const { projectKey, sanitizePath, createConversationPaths, memoryHash, memorySyncHash, readMemoryEntry, isPrivateFilename, privateFilename,
  isMemoryFilename, isMemoryType, MEMORY_INDEX_FILENAME } = require('./generated/projectRuntime.cjs');
const { RECORD, SKILL_IMPORT, checked, stat, validateRelative, writeAtomic, isMemory, readEntry,
  memoryContentHash, withAccessHistory, rebuildIndex, readRegular, digest, identity } = require('./projectFiles.cjs');
const { migrate, deleteProjectFiles, legacyRoot, save, releaseCopies, isSkillImport } = require('./projectMigration.cjs');
const { makePrivate, preparePrivateNames } = require('./privateMemory.cjs');
const { beginImport, checkMemory, snapshot, confirmOne, markImported, removeLocal, clearLocal, saveMemory, withIndexRepair } = require('./memoryFiles.cjs');

const KEY = /^p2_[a-zA-Z0-9-]{0,32}_[a-f0-9]{64}$/;

function validateWorkspace(workspacePath) {
  if (typeof workspacePath !== 'string' || !workspacePath || workspacePath.includes('\0')) {
    throw new Error('Invalid project workspace');
  }
  return workspacePath;
}

async function readRecord(projects, key, name = RECORD) {
  const file = checked(projects, key + '/' + name);
  if (!stat(file)) return null;
  const record = JSON.parse(await fs.promises.readFile(file, 'utf8'));
  const ws = validateWorkspace(record.workspacePath);
  if (projectKey(ws) !== key || (record.source !== null && record.source !== sanitizePath(ws))) {
    throw new Error('Project record does not match its folder');
  }
  if (record.deleting !== undefined) {
    const { targets, digests, identities } = record.deleting;
    if (identities !== undefined && (!Array.isArray(identities) || identities.length !== targets.length
      || identities.some(id => typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)))) {
      throw new Error('Invalid memory identities');
    }
    if (!Array.isArray(targets) || !Array.isArray(digests) || digests.length !== targets.length
      || digests.some(hash => typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash))) {
      throw new Error('Incomplete deletion record');
    }
    targets.forEach(validateRelative);
  }
  for (const entry of [...record.files, ...(record.skillUpdate?.files ?? []), ...(record.skillUpdate?.local ?? [])]) {
    validateRelative(entry.path);
    if (!/^(memory|skills)\//.test(entry.path) || !/^[0-9a-f]{64}$/.test(entry.sha256)) {
      throw new Error('Invalid project entry');
    }
    if (name === SKILL_IMPORT && !entry.path.startsWith('skills/')) throw new Error('Invalid skill import');
    if (entry.sourcePath !== undefined) {
      validateRelative(entry.sourcePath);
      if (!(isMemory(entry.sourcePath) && isMemory(entry.path)) && !isSkillImport(entry)) {
        throw new Error('Invalid original project path');
      }
    }
  }
  return record;
}

async function diskWorkspaces(appDataDir) {
  const file = createConversationPaths(appDataDir).indexFilePath();
  if (!stat(file)) return [];
  const { entries } = JSON.parse(await fs.promises.readFile(file, 'utf8'));
  if (!entries || typeof entries !== 'object' || Array.isArray(entries)) throw new Error('Invalid conversation index');
  return Object.values(entries).map(entry => entry.workspacePath).filter(value => value != null && value !== '');
}

function createProjectHost({ home, appDataDir, preparePrivateNames: renamePrivate = preparePrivateNames,
  checkpoint = () => {}, onTransfer, onCopies, shouldCopy, verifyCopy, now = Date.now }) {
  const globalRoot = path.join(home, '.abu');
  const projects = path.join(globalRoot, 'projects');
  const epochs = new Map();
  const epoch = root => (epochs.get(globalRoot) ?? 0) + ':' + (epochs.get(root) ?? 0);
  let modelEpoch = 0;
  function invalidate(root) {
    epochs.set(root, (epochs.get(root) ?? 0) + 1);
    modelEpoch++;
  }
  const known = new Map();
  const pending = new Map();
  const ready = new Set();
  const failed = new Set();
  const damaged = new Set();
  const sources = new Map();
  let shared = new Map();
  let assignmentServer;
  let downloaded = new Set();
  const waiting = new Set();
  // A project key can have several legacy spellings. Only open a locally verified folder.
  function assignedSource(assigned, ws) {
    return assigned.owns && assigned.folder === sanitizePath(ws) ? assigned.folder : null;
  }
  function conflicting(key, record) {
    const assigned = shared.get(key);
    if (!assigned || !record) return false;
    return record.source !== assignedSource(assigned, record.workspacePath);
  }
  const assignmentFile = () => checked(projects, '.abu-shared-projects.json');
  function mergeAssignments(decisions, folders, serverId) {
    if (!Array.isArray(decisions) || !Array.isArray(folders)) throw new Error('Invalid project assignments');
    if (serverId !== undefined && (typeof serverId !== 'string' || !serverId)) throw new Error('Invalid assignment server');
    const grants = new Map(serverId === assignmentServer ? shared : []);
    const received = new Set(downloaded);
    for (const item of decisions) {
      if (!item || typeof item.key !== 'string' || !KEY.test(item.key) || typeof item.owns !== 'boolean' ||
        typeof item.folder !== 'string' || !/^[a-zA-Z0-9-]{1,220}$/.test(item.folder)) throw new Error('Invalid project decision');
      if (!grants.has(item.key)) grants.set(item.key, { key: item.key, folder: item.folder, owns: item.owns });
    }
    for (const folder of folders) {
      if (typeof folder !== 'string' || !/^[a-zA-Z0-9-]{1,220}$/.test(folder)) throw new Error('Invalid downloaded project');
      received.add(folder);
    }
    return { grants, received };
  }
  async function projectAssignments() {
    const decisions = [];
    for (const [key, ws] of known) {
      if (!ready.has(key)) continue;
      const record = await loadRecord(key);
      if (record) decisions.push(shared.get(key) ?? { key, folder: sanitizePath(ws), owns: !!record.source });
    }
    const claimed = new Set([...shared.values(), ...decisions].filter(item => item.owns).map(item => item.folder));
    for (const [key, ws] of pending) {
      if (!waiting.has(key)) continue;
      const folder = sanitizePath(ws);
      decisions.push({ key, folder, owns: !claimed.has(folder) });
      claimed.add(folder);
    }
    return decisions;
  }
  async function acceptAssignments(decisions, folders, serverId = assignmentServer) {
    const { grants, received } = mergeAssignments(decisions, folders, serverId);
    if (serverId !== assignmentServer || grants.size !== shared.size || received.size !== downloaded.size) {
      await writeAtomic(assignmentFile(), JSON.stringify({ serverId, decisions: [...grants.values()], folders: [...received] }));
      assignmentServer = serverId;
      shared = grants;
      downloaded = received;
    } else if (!waiting.size && !failed.size) return;
    const changes = [];
    for (const [key, ws] of known) {
      if (!shared.has(key) || damaged.has(key)) continue;
      const record = await loadRecord(key);
      if (!conflicting(key, record)) continue;
      ready.delete(key);
      failed.add(key);
      changes.push([ws, record]);
    }
    for (const [ws, record] of changes) await prepareOne(ws, record);
    for (const [key, ws] of pending) {
      if (!waiting.has(key)) continue;
      const folder = sanitizePath(ws);
      if (!shared.has(key) && ![...shared.values()].some(item => item.owns && item.folder === folder)) continue;
      await prepareOne(ws);
      waiting.delete(key);
      pending.delete(key);
      await savePending();
    }
  }
  const legacyRenames = [];
  const renamed = new Set();
  const blocked = new Set();
  let startup = 'pending';
  let started = false;
  let queue = Promise.resolve();

  function enqueue(operation) {
    const result = queue.then(operation);
    queue = Promise.allSettled([result]);
    return result;
  }

  function legacySource(ws) {
    const name = sanitizePath(ws);
    return legacyRoot(projects, name) ? name : null;
  }

  async function savePending() {
    const file = checked(projects, '.abu-unassigned.json');
    if (pending.size) await writeAtomic(file, JSON.stringify([...pending.values()]));
    else await fs.promises.rm(file, { force: true });
  }

  async function deferAssignment(key, ws) {
    if (pending.has(key)) return;
    await fs.promises.mkdir(projects, { recursive: true });
    pending.set(key, ws);
    await savePending();
  }

  async function attempt(key, operation) {
    const [result] = await Promise.allSettled([operation()]);
    if (result.status === 'fulfilled') return result.value;
    failed.add(key);
    console.error('[projects] Project migration failed', key, result.reason.code ?? result.reason.name);
  }

  function sameSource(left, right) {
    if (left === right) return true;
    if (!left || !right || left.toLowerCase() !== right.toLowerCase()) return false;
    const a = stat(path.join(projects, left));
    const b = stat(path.join(projects, right));
    return a && b && a.dev === b.dev && a.ino === b.ino;
  }

  function requireOwners() {
    if (startup === 'sourcesUnavailable' || damaged.size) throw new Error('Project sources unavailable');
  }

  function requireReady() {
    if (startup !== 'ready' || failed.size || blocked.size || [...pending.keys()].some(key => !waiting.has(key))) {
      throw new Error('Library migration incomplete');
    }
  }

  async function registerRename(root, from, to, edit = false) {
    if (!onTransfer) return;
    const prefix = root === globalRoot ? 'memory/' : 'projects/' + path.basename(root) + '/memory/';
    await onTransfer({ from: prefix + from, path: prefix + to, rename: true, edit,
      fromSha256: await digest(checked(root, 'memory/' + from)),
      ...(edit ? { editedAt: now() } : {}), sha256: await digest(checked(root, 'memory/' + to)) });
    checkpoint('privateRegistered', root);
  }

  // Record the verified user targets before unlinking, including interrupted clears.
  const registerDeletion = onCopies && (async paths => {
    const at = now();
    const before = paths.map(identity);
    const deletions = [];
    for (const file of paths) {
      deletions.push({ path: path.relative(globalRoot, file).split(path.sep).join('/'), deleted: true, at,
        sha256: await digest(file) });
    }
    await onCopies(deletions);
    if (paths.some((file, index) => identity(file) !== before[index])) throw new Error('File changed during deletion');
  });

  async function registerCopies(key, record) {
    if ((!onTransfer && !onCopies) || !record.source) return;
    const root = checked(projects, key);
    let changed = false;
    const copies = [];
    for (const file of record.files) {
      if (file.registered || file.skipped) continue;
      const target = checked(root, file.path);
      if (stat(target)?.isFile() && await digest(target) === file.sha256) {
        copies.push({ from: 'projects/' + record.source + '/' + (file.sourcePath ?? file.path),
          path: 'projects/' + key + '/' + file.path, sha256: file.sha256, rename: false });
      }
      file.registered = true;
      changed = true;
    }
    if (onCopies) await onCopies(copies);
    else for (const transfer of copies) await onTransfer(transfer);
    if (changed) await save(root, record);
  }

  // A failed read leaves ownership unknown until the next full startup scan.
  async function loadRecord(key) {
    const [result] = await Promise.allSettled([readRecord(projects, key)]);
    if (result.status === 'fulfilled') return result.value;
    damaged.add(key);
    failed.add(key);
    ready.delete(key);
    throw result.reason;
  }

  async function prepareOne(ws, existing) {
    const key = projectKey(ws);
    if (blocked.has(path.join(projects, key))) throw new Error('Private memory preparation failed');
    const saved = existing ?? await loadRecord(key);
    let record = saved;
    const reconcile = conflicting(key, saved);
    const adopting = reconcile && !saved.source;
    if (reconcile) {
      requireOwners();
      const root = checked(projects, key);
      invalidate(root);
      if (!adopting) {
        await releaseCopies(projects, key, saved, checkpoint);
        if (onCopies) await onCopies([{ detached: true, key }]);
      }
      if (saved.deleting) await deleteProjectFiles(projects, root, saved, null, checkpoint, registerDeletion);
      if (adopting) record = null;
    }
    if (saved?.deleting) throw new Error('Pending project deletion');
    if (startup === 'sourcesUnavailable' && saved) {
      if (saved.skillUpdate || blocked.has(path.join(projects, saved.source ?? key))) throw new Error('Project migration incomplete');
      // The stored copy is usable without comparing or assigning any legacy source.
      ready.add(key);
      return;
    }
    if (!record) {
      let source = legacySource(ws);
      const folder = sanitizePath(ws);
      const assigned = shared.get(key);
      const ownedElsewhere = [...shared.values()].some(item => item.owns && item.folder === folder);
      if (assigned) source = assignedSource(assigned, ws);
      else if (ownedElsewhere) source = null;
      else if (downloaded.has(folder)) {
        await deferAssignment(key, ws);
        waiting.add(key);
        return;
      }
      if (source && damaged.size) await deferAssignment(key, ws);
      if (source) requireOwners();
      if (source && !assigned && pending.has(key)) {
        for (const [id, earlier] of pending) {
          if (id === key) break;
          if (!ready.has(id) && sameSource(sanitizePath(earlier), source)) throw new Error('Earlier registration incomplete');
        }
        await finishSiblings(source);
        if ([...sources.values()].some(name => sameSource(name, source))) {
          console.warn('[projects] Legacy project already assigned', source);
          source = null;
        }
      }
      const progress = await readRecord(projects, key, SKILL_IMPORT);
      if (progress && (progress.source !== source || progress.deleting)) throw new Error('Invalid skill import source');
      record = progress ?? { workspacePath: ws, source, files: [] };
    }
    if (record.source) {
      failed.add(key);
      if (blocked.has(path.join(projects, record.source))) throw new Error('Private memory preparation failed');
    }
    const decision = shouldCopy && ((from, target) => shouldCopy({
      from: 'projects/' + record.source + '/' + from, path: 'projects/' + key + '/' + target,
    }));
    await migrate(projects, key, record, !saved || adopting, checkpoint, decision, adopting);
    await registerCopies(key, record);
    if (record.source) sources.set(key, record.source);
    else sources.delete(key);
    known.set(key, ws);
    failed.delete(key);
    ready.add(key);
  }

  async function finishSiblings(source) {
    if (!source) return;
    requireOwners();
    for (const [key, ws] of known) {
      if (ready.has(key)) continue;
      const record = await loadRecord(key);
      if (sameSource(record ? record.source : sanitizePath(ws), source)) await prepareOne(ws, record);
    }
  }

  // The old name can contain private text. Only its digest survives the rename.
  async function rememberRename(records, source, from, to, contentHash) {
    const fromHash = memoryHash(from);
    const waiting = [...damaged];
    for (const [key, record] of records) {
      if (sameSource(record.source, source)) waiting.push(key);
    }
    if (!waiting.length) return;
    const change = { source, fromHash, to, contentHash, waiting };
    await writeAtomic(checked(projects, '.abu-private-renames.json'), JSON.stringify([...legacyRenames, change]));
    legacyRenames.push(change);
  }

  async function applyRename(key, record, { source, fromHash, to, contentHash }) {
    const file = record.files.find(item => isMemory(item.path)
      && memoryHash(path.basename(item.sourcePath ?? item.path)) === fromHash);
    if (!file) return;
    const dest = checked(projects, key);
    const target = 'memory/' + to;
    const entry = await readEntry(dest, file.path);
    const replacement = await readEntry(checked(projects, source), target);
    if (replacement.status !== 'missing' && !replacement.isPrivate) throw new Error('Invalid private source');
    file.sourcePath = target;
    if (entry.status === 'present' && !record.deleting?.targets.includes(file.path)) {
      const localHash = memoryContentHash(entry);
      const unchanged = memoryHash(entry.raw) === file.sha256 || localHash === (file.contentHash ?? contentHash);
      const alreadyPrivate = entry.isPrivate && replacement.isPrivate && localHash === memoryContentHash(replacement);
      if (unchanged || alreadyPrivate) {
        const updated = replacement.isPrivate
          ? await readMemoryEntry(async () => withAccessHistory(replacement, entry)) : entry;
        if (updated.status !== 'present') throw new Error('Invalid private copy');
        if (replacement.isPrivate) {
          file.sha256 = memoryHash(replacement.raw);
          file.syncHash = memorySyncHash(replacement);
        }
        delete file.contentHash;
        await makePrivate(dest, path.basename(file.path), entry, checkpoint, async (before, after) => {
          await registerRename(dest, before, after);
          file.path = 'memory/' + after;
          if (file.path === target) delete file.sourcePath;
          await save(dest, record);
          renamed.add(path.join(dest, memoryHash(before)));
        }, updated);
        await rebuildIndex(dest);
      }
    }
    if (file.path === target) delete file.sourcePath;
    await save(dest, record);
  }

  async function replayRenames(records, journal) {
    if (!legacyRenames.length) return;
    for (const change of legacyRenames) {
      const root = checked(projects, change.source);
      const remaining = [];
      for (const key of change.waiting) {
        const record = records.get(key);
        const dest = path.join(projects, key);
        if (damaged.has(key) || blocked.has(root) || blocked.has(dest)) {
          remaining.push(key);
        } else if (record && !conflicting(key, record) && sameSource(record.source, change.source)) {
          await attempt(key, () => applyRename(key, record, change));
          if (failed.has(key)) {
            blocked.add(dest);
            remaining.push(key);
          }
        }
      }
      change.waiting = remaining;
    }
    const outstanding = legacyRenames.filter(change => change.waiting.length);
    if (outstanding.length) await writeAtomic(journal, JSON.stringify(outstanding));
    else await fs.promises.unlink(journal);
  }

  async function trackRename(root, from, to, records) {
    const key = path.basename(root);
    if (!KEY.test(key)) return;
    const record = records ? records.get(key) : await loadRecord(key);
    if (!record) return;
    const original = 'memory/' + from;
    const target = 'memory/' + to;
    const file = record.files.find(item => item.path === original);
    if (file) {
      file.sourcePath ??= original;
      file.path = target;
    }
    if (record.deleting) {
      record.deleting.targets = record.deleting.targets.map(item => item === original ? target : item);
    }
    if (file || record.deleting) await save(root, record);
  }

  async function updateAudit({ entries, expand }) {
    if (!Array.isArray(entries)) throw new Error('Invalid memory audit');
    const result = new Map();
    const records = new Map();
    async function lookup(key) {
      if (!records.has(key)) records.set(key, await loadRecord(key));
      return records.get(key);
    }
    for (const { workspacePath, filenameHash, beforeMigration } of entries) {
      if (typeof filenameHash !== 'string' || !/^[a-f0-9]{64}$/.test(filenameHash)
        || typeof beforeMigration !== 'boolean') throw new Error('Invalid memory audit item');
      const paths = new Set([workspacePath]);
      if (workspacePath !== null) validateWorkspace(workspacePath);
      const owner = beforeMigration && workspacePath ? await lookup(projectKey(workspacePath)) : null;
      if (owner && !owner.source) continue;
      const source = owner?.source;
      if (source && expand === true) {
        for (const [key, ws] of known) {
          if (!damaged.has(key) && sameSource(source, (await lookup(key))?.source)) paths.add(ws);
        }
      }
      for (const ws of paths) {
        const key = ws && projectKey(ws);
        const root = key ? path.join(projects, source || key) : path.join(home, '.abu');
        if (renamed.has(path.join(root, filenameHash))) continue;
        let hash = filenameHash;
        let before = beforeMigration;
        if (source && ready.has(key)) {
          const record = records.get(key);
          const copy = record.files.find(file => isMemory(file.path)
            && memoryHash(path.basename(file.sourcePath ?? file.path)) === hash);
          if (!copy || renamed.has(path.join(projects, key, memoryHash(path.basename(copy.path))))) continue;
          hash = memoryHash(path.basename(copy.path));
          before = false;
        }
        result.set(key + ':' + hash, { workspacePath: ws, filenameHash: hash, beforeMigration: before });
      }
    }
    return [...result.values()];
  }

  async function initialize(paths) {
    startup = 'sourcesUnavailable';
    checked(home, '.abu/projects');
    const pendingFile = checked(projects, '.abu-unassigned.json');
    if (stat(assignmentFile())) {
      const saved = JSON.parse(await fs.promises.readFile(assignmentFile(), 'utf8'));
      const { grants, received } = mergeAssignments(saved.decisions, saved.folders, saved.serverId);
      assignmentServer = saved.serverId;
      shared = grants;
      downloaded = received;
    }
    if (stat(pendingFile)) {
      for (const ws of JSON.parse(await fs.promises.readFile(pendingFile, 'utf8'))) {
        pending.set(projectKey(validateWorkspace(ws)), ws);
      }
    }
    const records = new Map();
    for (const key of stat(projects) ? await fs.promises.readdir(projects) : []) {
      if (!KEY.test(key)) continue;
      const record = await attempt(key, () => loadRecord(key));
      if (!record) continue;
      records.set(key, record);
      known.set(key, record.workspacePath);
      if (record.source) sources.set(key, record.source);
    }
    const journal = checked(projects, '.abu-private-renames.json');
    if (stat(journal)) {
      for (const item of JSON.parse(await fs.promises.readFile(journal, 'utf8'))) {
        if (typeof item.source !== 'string' || !/^[a-zA-Z0-9-]+$/.test(item.source) || !isPrivateFilename(item.to)
          || !Array.isArray(item.waiting) || item.waiting.some(key => typeof key !== 'string' || !KEY.test(key))
          || !/^[a-f0-9]{64}$/.test(item.fromHash) || !/^[a-f0-9]{64}$/.test(item.contentHash)) {
          throw new Error('Invalid legacy rename');
        }
        legacyRenames.push(item);
      }
    }
    await renamePrivate(home, checkpoint, async (root, from, to, contentHash, edit) => {
      await registerRename(root, from, to, edit);
      if (path.dirname(root) === projects && /^[a-zA-Z0-9-]+$/.test(path.basename(root))) {
        return rememberRename(records, path.basename(root), from, to, contentHash);
      }
      return trackRename(root, from, to, records);
    },
      renamed, blocked, async root => {
        const key = path.basename(root);
        return failed.has(key) || (!Array.isArray(paths) && records.get(key)?.deleting);
      });
    await replayRenames(records, journal);
    if (!Array.isArray(paths)) throw new Error('Project sources unavailable');
    const remember = ws => {
      const key = projectKey(validateWorkspace(ws));
      if (pending.has(key)) return;
      const alias = known.get(key);
      if (!alias || (alias !== ws && !legacySource(alias) && legacySource(ws))) known.set(key, ws);
    };
    const disk = appDataDir === undefined ? [] : await diskWorkspaces(appDataDir);
    paths.forEach(remember);
    disk.forEach(remember);
    startup = 'migrating';
    await fs.promises.mkdir(projects, { recursive: true });
    for (const [key, ws] of known) {
      const record = records.get(key);
      if (failed.has(key) || (record?.deleting && !conflicting(key, record))) continue;
      await attempt(key, () => prepareOne(ws, record));
    }
    // Resume only after every sibling owns a complete copy.
    for (const [key, record] of records) {
      if (!record.deleting || failed.has(key)) continue;
      await attempt(key, async () => {
        const root = checked(projects, key);
        if (record.source) requireOwners();
        if ([...failed].some(id => known.has(id) && sameSource(sanitizePath(known.get(id)), record.source))) {
          throw new Error('Incomplete sibling');
        }
        await deleteProjectFiles(projects, root, record, null, checkpoint, registerDeletion);
        await prepareOne(record.workspacePath, record);
      });
    }
    // Process late registrations in arrival order only after the original owners.
    for (const [key, ws] of pending) {
      if (!failed.has(key) && !ready.has(key)) await attempt(key, () => prepareOne(ws));
      if (ready.has(key)) pending.delete(key);
    }
    startup = 'ready';
    if (stat(pendingFile)) await savePending();
  }

  async function ensure(ws, inspect = false) {
    const key = projectKey(validateWorkspace(ws));
    if (startup !== 'ready' && startup !== 'sourcesUnavailable') throw new Error('Project migration incomplete');
    checked(home, '.abu/projects');
    // Persist first use before checking ownership or attempting any copy.
    if (!known.has(key) && !damaged.has(key)) await deferAssignment(key, ws);
    checked(projects, key);
    if (ready.has(key)) return;
    if (failed.has(key)) {
      if (inspect && !damaged.has(key)) {
        const record = await loadRecord(key);
        const source = !conflicting(key, record) && record?.source;
        if (legacyRoot(projects, source)) {
          checked(projects, source + '/memory');
          return source;
        }
      }
      throw new Error('Project migration incomplete');
    }
    await prepareOne(pending.get(key) ?? ws);
    if (waiting.has(key)) {
      if (inspect && legacySource(ws)) return sanitizePath(ws);
      throw new Error('Project migration incomplete');
    }
    if (pending.delete(key)) await savePending();
  }

  async function prepareDeletion(ws) {
    await ensure(ws);
    const key = projectKey(ws);
    const record = await loadRecord(key);
    if (!record) throw new Error('Project deletion unavailable');
    await finishSiblings(record.source);
    const root = checked(projects, key);
    const resumed = record.deleting?.targets;
    if (resumed) {
      await withIndexRepair(root, () => deleteProjectFiles(projects, root, record, null, checkpoint, registerDeletion),
        legacyRoot(projects, record.source));
    }
    return { root, record, resumed };
  }

  // A rename on another device arrives as a new file and a tombstone.
  async function matchPrivateCopies(root, record, targets) {
    if (!record.source) return;
    for (const target of targets) {
      const name = path.basename(target);
      if (!isMemory(target) || !isPrivateFilename(name) || record.files.some(file => file.path === target)) continue;
      const current = await readEntry(root, target);
      if (current.status !== 'present') continue;
      const previous = record.files.find(file => {
        if (!isMemory(file.path)) return false;
        const original = path.basename(file.path);
        const alternative = privateFilename(original, current.fields.created, file.sha256);
        if (alternative === name) return true;
        return privateFilename(original, current.fields.created) === name && !stat(checked(root, 'memory/' + alternative));
      });
      if (previous && !stat(checked(root, previous.path))) {
        previous.sourcePath ??= previous.path;
        previous.path = target;
      }
    }
  }

  async function memoryRoot(ws) {
    if (ws === null) return checked(home, '.abu');
    await ensure(ws);
    return checked(projects, projectKey(ws));
  }

  // A post-upgrade upload owns only the copies confirmed by the desktop.
  async function bindCopies(workspacePath, copies) {
    requireReady();
    const key = projectKey(validateWorkspace(workspacePath));
    const existing = await loadRecord(key);
    if (existing && !existing.source) return;
    const record = existing ?? { workspacePath, source: null, files: [] };
    const source = sanitizePath(record.workspacePath);
    const old = legacyRoot(projects, source);
    const names = new Map();
    if (old && stat(checked(old, 'memory'))?.isDirectory()) {
      for (const name of await fs.promises.readdir(checked(old, 'memory'))) {
        if (isMemoryFilename(name)) names.set(memoryHash(name), 'memory/' + name);
      }
    }
    for (const { folder, filename, filenameHash, sha256 } of copies) {
      if (folder !== source || !isMemoryFilename(filename) || !/^[a-f0-9]{64}$/.test(sha256)) {
        throw new Error('Invalid uploaded project source');
      }
      const sourcePath = names.get(filenameHash);
      const target = 'memory/' + filename;
      if (!sourcePath) continue;
      const previous = record.files.find(file => file.path === target);
      if (previous) {
        if ((previous.sourcePath ?? previous.path) === sourcePath && previous.sha256 !== sha256) {
          previous.sha256 = sha256;
          delete previous.syncHash;
        }
        continue;
      }
      if (!record.source) {
        record.source = source;
        record.syncedOnly = true;
      }
      record.files.push({ path: target, sourcePath, sha256, registered: true });
    }
    await save(checked(projects, key), record);
    known.set(key, record.workspacePath);
    ready.add(key);
  }

  return {
    projectAssignments: () => enqueue(projectAssignments),
    acceptAssignments: (decisions, folders, serverId) => enqueue(() => acceptAssignments(decisions, folders, serverId)),
    bindCopies: (workspacePath, copies) => enqueue(() => bindCopies(workspacePath, copies)),
    requireReady: () => enqueue(requireReady),
    withLibrary: (operation, relative) => enqueue(async () => {
      requireReady();
      const legacy = relative && /^projects\/([A-Za-z0-9-]+)\//.exec(relative);
      if (legacy && !downloaded.has(legacy[1])) await acceptAssignments([], [legacy[1]]);
      const result = await operation(projectAssignments);
      if (result && relative && /^(?:projects\/[^/]+\/)?memory\//.test(relative)) invalidate(globalRoot);
      return result;
    }),
    trackRename: (ws, from, to) => enqueue(async () => {
      if (!isMemory('memory/' + from) || !isPrivateFilename(to)) throw new Error('Invalid private rename');
      await trackRename(await memoryRoot(ws), from, to);
    }),
    start: paths => enqueue(async () => {
      if (started) return;
      started = true;
      const [result] = await Promise.allSettled([initialize(paths)]);
      if (result.status === 'rejected') {
        console.error('[projects] Startup migration stopped', result.reason.code ?? result.reason.name);
      }
    }),
    prepare: (ws, options = {}) => enqueue(async () => {
      if (options.register === true) {
        validateWorkspace(ws);
        const [result] = await Promise.allSettled([ensure(ws)]);
        if (result.status === 'rejected') {
          console.warn('[projects] Task continuing without project data', projectKey(ws), result.reason.code ?? result.reason.name);
        }
        return;
      }
      if (options.forDeletion === true) {
        await prepareDeletion(ws);
        return;
      }
      const source = await ensure(ws, options.inspect === true);
      await checkMemory(checked(projects, source ?? projectKey(ws)));
      return source;
    }),
    memory: (command, request) => enqueue(async () => {
      if (command === 'memory_reindex') {
        requireReady();
        const { relative } = request;
        if (typeof relative !== 'string' || !/^(?:projects\/[^/]+\/)?memory$/.test(relative)) throw new Error('Invalid memory directory');
        return rebuildIndex(path.dirname(checked(globalRoot, relative)));
      }
      if (command === 'memory_read' || (command === 'memory_check' && request.filePath !== undefined)) {
        const relative = path.relative(home, request.filePath).split(path.sep).join('/');
        const filename = /^\.abu\/(?:projects\/[^/]+\/)?memory\/([^/]+)$/.exec(relative)?.[1];
        if (!filename || (filename !== MEMORY_INDEX_FILENAME && !isMemoryFilename(filename))) throw new Error('Invalid memory path');
        if (command === 'memory_read' && request.restrictTo !== undefined && relative.startsWith('.abu/projects/')) {
          if (!request.restrictTo || !relative.startsWith('.abu/projects/' + projectKey(request.restrictTo) + '/')) {
            throw new Error('Invalid project memory scope');
          }
        }
        const file = checked(home, relative);
        const info = stat(file);
        if (info && !info.isFile()) throw new Error('Invalid memory file');
        if (command === 'memory_read') return readRegular(file);
        return;
      }
      const ws = request.workspacePath === undefined && command === 'memory_check' ? null : request.workspacePath;
      // A read_memory result can come from an explicitly named workspace.
      if (command === 'memory_epoch' && request.forModel === true) return String(modelEpoch);
      const root = await memoryRoot(ws);
      if (command === 'memory_epoch') return epoch(root);
      await checkMemory(root, command === 'memory_check' ? request.filename : undefined, request.requireMissing);
      if (command === 'memory_check') {
        if (request.sweep) {
          checked(root, 'memory/MEMORY.md');
          checked(root, 'memory/.secret-sweep-v1');
        }
        return;
      }
      if (command === 'memory_snapshot') return request.filename === undefined ? snapshot(root) : confirmOne(root, request.filename);
      if (command === 'memory_save') {
        if (request.extractionEpoch !== undefined && request.extractionEpoch !== epoch(root)) return;
        return saveMemory(root, request, { checkpoint, globalRoot: checked(home, '.abu'), invalidate });
      }
      if (command === 'memory_import') {
        if (request.complete === true) return markImported(root);
        if (request.source === undefined) return beginImport(root);
        if (!['entries', 'markdown'].includes(request.source) || !path.isAbsolute(ws ?? home)) {
          throw new Error('Invalid import source');
        }
        const relative = request.source === 'entries' ? '.abu/memory/entries.json'
          : ws === null ? '.abu/agents/abu/memory.md' : '.abu/MEMORY.md';
        const file = checked(ws ?? home, relative);
        if (stat(file)) return (await readRegular(file)).raw;
        return;
      }
      throw new Error('Invalid memory command');
    }),
    audit: request => enqueue(() => updateAudit(request)),
    makePrivate: request => enqueue(async () => {
      const { workspacePath, filename, replacement, originalHash } = request;
      if (typeof filename !== 'string' || !isMemory('memory/' + filename)) throw new Error('Invalid memory filename');
      const root = await memoryRoot(workspacePath);
      await checkMemory(root, filename);
      const entry = await readEntry(root, 'memory/' + filename);
      if (entry.status === 'missing') return;
      if (entry.status !== 'present' || memoryHash(entry.raw) !== originalHash) throw new Error('Invalid or changed memory');
      let updated;
      if (replacement !== undefined) {
        if (typeof replacement !== 'string') throw new Error('Invalid memory content');
        updated = await readMemoryEntry(async () => replacement);
        if (!updated.isPrivate || (updated.fields.type !== undefined && !isMemoryType(updated.fields.type))) {
          throw new Error('Invalid private memory');
        }
      }
      invalidate(root);
      return withIndexRepair(root, () => makePrivate(root, filename, entry, checkpoint, async (from, to) => {
        await registerRename(root, from, to, true);
        await trackRename(root, from, to);
      }, updated, true));
    }),
    delete: request => enqueue(async () => {
      const { target, workspacePath, confirmed } = request;
      if (isMemory(target) && confirmed !== undefined &&
        (!Array.isArray(confirmed) || confirmed.length !== 1 || 'memory/' + confirmed[0].filename !== target)) {
        throw new Error('Invalid memory confirmation');
      }
      if (workspacePath === null || request.automatic === true) {
        const root = await memoryRoot(workspacePath);
        if (target === 'memory' || isMemory(target)) invalidate(root);
        if (target === 'memory' && workspacePath === null && !request.automatic) {
          return clearLocal(root, confirmed, checkpoint, registerDeletion);
        }
        if (!isMemory(target)) throw new Error('Invalid memory target');
        const count = await removeLocal(root, target.slice('memory/'.length), checkpoint, request.automatic === true,
          confirmed?.[0], undefined, registerDeletion);
        if (count) await rebuildIndex(root);
        return count;
      }
      const { root, record, resumed } = await prepareDeletion(request.workspacePath);
      if (target === 'memory' || isMemory(target)) invalidate(root);
      if (resumed && confirmed) {
        const remaining = confirmed.filter(item => !resumed.includes('memory/' + item.filename)
          || stat(checked(root, 'memory/' + item.filename)));
        if (!remaining.length && isMemory(target)) return 1;
        request = { ...request, confirmed: remaining };
      }
      const targets = target === 'memory' ? request.confirmed.map(item => 'memory/' + item.filename) : [target];
      await matchPrivateCopies(root, record, targets);
      if (verifyCopy && record.source) {
        record.files = record.files.filter(file => !isMemory(file.path) || !targets.includes(file.path) ||
          verifyCopy('projects/' + path.basename(root) + '/' + file.path, 'projects/' + record.source + '/' + (file.sourcePath ?? file.path)));
      }
      const remove = () => deleteProjectFiles(projects, root, record, request, checkpoint, registerDeletion);
      const result = target === 'memory' ? await withIndexRepair(root, remove, legacyRoot(projects, record.source)) : await remove();
      await registerCopies(projectKey(request.workspacePath), record);
      return result;
    }),
  };
}

module.exports = { createProjectHost };

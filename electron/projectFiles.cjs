const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { readMemoryEntry, memoryIndex, isPrivateFilename, memoryHash, updateFields } = require('./generated/projectRuntime.cjs');

const RECORD = '.abu-project.json';
const SKILL_IMPORT = '.abu-skill-import.json';
const INDEX = 'memory/MEMORY.md';

function validateRelative(relative) {
  if (typeof relative !== 'string' || relative.split('/').some(part =>
    !part || part === '.' || part === '..' || /[\\:\0]/.test(part)
    || (process.platform === 'win32' && /[. ]$/.test(part)))) {
    throw new Error('Invalid project path');
  }
}

function stat(file) {
  return fs.lstatSync(file, { throwIfNoEntry: false });
}

// Check every existing component before opening or replacing a project file.
function checked(root, relative) {
  validateRelative(relative);
  let file = root;
  for (const part of relative.split('/')) {
    file = path.join(file, part);
    if (stat(file)?.isSymbolicLink()) throw new Error('Project link refused');
  }
  return file;
}

async function writeAtomic(file, text) {
  const temp = path.join(path.dirname(file), '.abu-write-' + randomUUID());
  try {
    await fs.promises.writeFile(temp, text, { flag: 'wx', mode: 0o600, flush: true });
    await fs.promises.rename(temp, file);
  } finally {
    await fs.promises.rm(temp, { force: true });
  }
}

async function digest(file) {
  const hash = createHash('sha256');
  const stream = fs.createReadStream(file, { flags: fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW });
  for await (const chunk of stream) hash.update(chunk);
  return hash.digest('hex');
}

async function inventory(root, legacy = false, target) {
  const files = new Map();
  const directories = [];
  const links = [];
  async function visit(relative) {
    validateRelative(relative);
    const file = path.join(root, relative);
    const info = stat(file);
    if (!info) return;
    if (info.isSymbolicLink() && legacy) {
      console.warn('[projects] Skipping link', relative);
      links.push(relative);
      return;
    }
    if (info.isDirectory()) {
      directories.push({ path: relative, info });
      for (const child of (await fs.promises.readdir(file)).sort()) await visit(relative + '/' + child);
    } else if (!info.isFile()) {
      throw new Error('Unsupported project entry');
    } else if (relative !== INDEX) {
      files.set(relative, { path: relative, sha256: await digest(file), info });
    }
  }
  if (target !== undefined) {
    checked(root, target);
    await visit(target);
  } else {
    await visit('memory');
    await visit('skills');
  }
  return { files, directories, links };
}

async function copyVerified(source, target, entry, relative, checkpoint) {
  const from = checked(source, entry.path);
  const to = checked(target, relative);
  const parent = path.dirname(to);
  await fs.promises.mkdir(parent, { recursive: true });
  const temp = path.join(parent, '.abu-copy-' + randomUUID());
  try {
    await fs.promises.copyFile(from, temp, fs.constants.COPYFILE_EXCL);
    checkpoint('copied', temp);
    if (await digest(temp) !== entry.sha256) throw new Error('Project copy verification failed');
    await fs.promises.chmod(temp, entry.info.mode & 0o777);
    await fs.promises.utimes(temp, entry.info.atimeMs / 1000, entry.info.mtimeMs / 1000);
    await fs.promises.rename(temp, to);
  } finally {
    await fs.promises.rm(temp, { force: true });
  }
  checkpoint('verified', to);
}

function isMemory(relative) {
  return /^memory\/[^/]+\.md$/.test(relative) && relative.toLowerCase() !== INDEX.toLowerCase();
}

async function readEntry(root, relative) {
  const file = checked(root, relative);
  const entry = await readMemoryEntry(() => fs.promises.readFile(file, 'utf8'));
  if (entry.status === 'unreadable') throw entry.error;
  return entry;
}

function memoryContentHash(entry) {
  return memoryHash(JSON.stringify([entry.fields.name, entry.fields.description, entry.content]));
}

function withAccessHistory(replacement, local) {
  const history = {};
  for (const field of ['accessCount', 'updated']) {
    if (local.fields[field] !== undefined) history[field] = local.fields[field];
  }
  return updateFields(replacement, history);
}

async function rebuildIndex(root, legacy = false, skipped = new Set()) {
  const dir = checked(root, 'memory');
  if (!stat(dir)) return;
  const headers = [];
  for (const filename of (await fs.promises.readdir(dir)).sort()) {
    const relative = 'memory/' + filename;
    if (skipped.has(filename) || !isMemory(relative) || !stat(path.join(dir, filename))?.isFile()) continue;
    const entry = await readEntry(root, relative);
    if (entry.status !== 'present' || (entry.isPrivate && !isPrivateFilename(filename))) continue;
    const { fields } = entry;
    headers.push({ filename, description: fields.description || fields.name,
      private: entry.isPrivate, updated: Number(fields.updated) || 0 });
  }
  const file = path.join(root, INDEX);
  const info = stat(file);
  if (legacy && info?.isSymbolicLink()) return;
  checked(root, INDEX);
  const text = memoryIndex(headers.sort((a, b) => b.updated - a.updated));
  if (!info || await fs.promises.readFile(file, 'utf8') !== text) await writeAtomic(file, text);
}

module.exports = { RECORD, SKILL_IMPORT, validateRelative, checked, stat, writeAtomic, inventory,
  copyVerified, isMemory, readEntry, memoryContentHash, withAccessHistory, rebuildIndex };

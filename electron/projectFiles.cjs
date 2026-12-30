const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { readMemoryEntry, memoryIndex, isPrivateFilename, isMemoryFilename, memoryHash, memoryContentHash,
  updateFields, memoryIdentity, MEMORY_INDEX_FILENAME } = require('./generated/projectRuntime.cjs');

const RECORD = '.abu-project.json';
const SKILL_IMPORT = '.abu-skill-import.json';
const INDEX = 'memory/' + MEMORY_INDEX_FILENAME;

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

async function writeAtomic(file, text, exclusive = false, verify) {
  const temp = path.join(path.dirname(file), '.abu-write-' + randomUUID());
  let retained = false;
  try {
    await fs.promises.writeFile(temp, text, { flag: 'wx', mode: 0o600, flush: true });
    const action = await verify?.(temp);
    if (action === 'cancel') return false;
    retained = action === 'retain';
    if (exclusive) await fs.promises.link(temp, file);
    else await fs.promises.rename(temp, file);
    retained = false;
    return true;
  } finally {
    if (!retained) await fs.promises.rm(temp, { force: true });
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
      console.warn('[projects] Skipping link');
      links.push(relative);
      return;
    }
    if (info.isDirectory()) {
      directories.push({ path: relative, info });
      for (const child of (await fs.promises.readdir(file)).sort()) await visit(relative + '/' + child);
    } else if (!info.isFile()) {
      throw new Error('Unsupported project entry');
    } else if (relative.toLowerCase() !== INDEX.toLowerCase()) {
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

async function copyVerified(source, target, entry, relative, checkpoint, exclusive = false) {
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
    if (exclusive) {
      if (await digest(checked(source, entry.path)) !== entry.sha256) throw new Error('Project source changed');
      await fs.promises.link(temp, checked(target, relative));
    } else await fs.promises.rename(temp, to);
  } finally {
    await fs.promises.rm(temp, { force: true });
  }
  checkpoint('verified', to);
}

function isMemory(relative) {
  return relative.startsWith('memory/') && isMemoryFilename(relative.slice('memory/'.length));
}

function fileIdentity(info) {
  if (!info.isFile()) throw new Error('Invalid memory file');
  return memoryIdentity(info);
}

function identity(file) {
  return fileIdentity(fs.lstatSync(file, { bigint: true }));
}

async function readRegular(file) {
  const parent = path.dirname(file);
  const directory = identityOfDirectory(parent);
  const id = identity(file);
  const handle = await fs.promises.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const info = await handle.stat({ bigint: true });
    if (fileIdentity(info) !== id) throw new Error('Memory file replaced');
    const raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await handle.readFile());
    if (directory !== identityOfDirectory(parent) || identity(file) !== id) throw new Error('Memory changed during read');
    return { raw, identity: id, mtime: Number(info.mtimeMs) };
  } finally {
    await handle.close();
  }
}

function identityOfDirectory(dir) {
  const info = fs.lstatSync(dir, { bigint: true });
  if (!info.isDirectory()) throw new Error('Invalid memory directory');
  return info.dev + ':' + info.ino;
}

async function readEntry(root, relative) {
  const entry = await readMemoryEntry(async () => (await readRegular(checked(root, relative))).raw);
  if (entry.status === 'unreadable' && entry.error?.code === 'ERR_ENCODING_INVALID_ENCODED_DATA') {
    return { status: 'invalid' };
  }
  if (entry.status === 'unreadable') throw entry.error;
  return entry;
}

async function verifyStagedMemory(temp, content) {
  const staged = await readRegular(temp);
  const parsed = await readMemoryEntry(async () => staged.raw);
  if (staged.raw !== content || parsed.status !== 'present') throw new Error('Memory verification failed');
  return { entry: parsed, identity: staged.identity };
}

function withAccessHistory(replacement, local) {
  const history = {};
  for (const field of ['accessCount', 'updated']) {
    if (local.fields[field] !== undefined) history[field] = local.fields[field];
  }
  return updateFields(replacement, history);
}

async function rebuildIndex(root, legacy = false, skipped = new Set(), edit) {
  const dir = checked(root, 'memory');
  if (!stat(dir)) return;
  const headers = [];
  const names = new Set(await fs.promises.readdir(dir));
  if (edit) names.add(edit.filename);
  for (const filename of [...names].sort()) {
    const relative = 'memory/' + filename;
    if (skipped.has(filename) || !isMemory(relative) ||
      (edit?.filename !== filename && !stat(path.join(dir, filename))?.isFile())) continue;
    const entry = edit?.filename === filename ? edit.entry : await readEntry(root, relative);
    if (entry.status !== 'present' || (entry.isPrivate && !isPrivateFilename(filename))) continue;
    const { fields } = entry;
    headers.push({ filename, description: fields.description || fields.name,
      private: entry.isPrivate, updated: Number(fields.updated) || 0 });
  }
  const file = path.join(root, INDEX);
  const info = stat(file);
  if (legacy && (info?.isSymbolicLink() || (!info && !headers.length))) return;
  checked(root, INDEX);
  const text = memoryIndex(headers.sort((a, b) => b.updated - a.updated));
  if (!info || (await readRegular(file)).raw !== text) await writeAtomic(file, text);
}

module.exports = { RECORD, SKILL_IMPORT, validateRelative, checked, stat, writeAtomic, inventory, digest,
  copyVerified, isMemory, readEntry, readRegular, identity, verifyStagedMemory, memoryContentHash, withAccessHistory, rebuildIndex };

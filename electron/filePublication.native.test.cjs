'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const helper = require('./nativeHelperManager.cjs');

test.after(() => helper.killNativeHelper('file-publication-tests-finished'));

async function fixture(t, content, prepare) {
  const base = path.resolve(__dirname, '../.agent');
  await fs.mkdir(base, { recursive: true });
  const root = await fs.mkdtemp(path.join(base, 'file-publication-native-'));
  const target = path.join(root, 'result.txt');
  if (content !== undefined) await fs.writeFile(target, content);
  if (prepare) await prepare(root, target);
  const directory = { path: root, purpose: 'traverse', followFinalSymlink: false };
  const session = helper.createNativeFileSession([directory]);
  let moved;
  t.after(async () => {
    try { await session.release(); }
    finally {
      await fs.chmod(moved ?? root, 0o700);
      await fs.rm(moved ?? root, { recursive: true });
    }
  });
  const parent = await session.request('observe', directory);
  const selection = await session.request('publication-target', { reference: parent.reference, name: 'result.txt' });
  const stagingName = `.abu-cloud-save.${randomBytes(32).toString('hex')}`;
  const write = (bytes, overrides = {}) => session.request('publication-write', {
    reference: parent.reference, bytes: [...bytes], replace: selection.exists, stagingName, ...overrides,
  });
  return { root, target, session, selection, write, stagingName,
    async moveParent() { moved = `${root}-moved`; await fs.rename(root, moved); return moved; } };
}

for (const length of [0, 1024 * 1024]) {
  test(`publishes ${length} bytes through the real helper and consumes the selection`, async t => {
    const { root, target, write } = await fixture(t);
    const bytes = Buffer.alloc(length, 97);
    assert.deepEqual(await write(bytes), { published: true });
    assert.deepEqual(await fs.readFile(target), bytes);
    assert.deepEqual(await fs.readdir(root), ['result.txt']);
    await assert.rejects(write(Buffer.from('second')));
    assert.deepEqual(await fs.readFile(target), bytes);
  });
}

test('copies a file the session opened for reading, larger than one request, with the given permissions', async t => {
  const base = path.resolve(__dirname, '../.agent');
  const root = await fs.mkdtemp(path.join(base, 'file-publication-source-'));
  t.after(() => fs.rm(root, { recursive: true }));
  const source = path.join(root, 'downloaded.bin');
  const bytes = Buffer.alloc(3 * 1024 * 1024 + 7);
  for (let index = 0; index < bytes.length; index += 1) bytes[index] = index % 251;
  await fs.writeFile(source, bytes);
  const directory = { path: root, purpose: 'traverse', followFinalSymlink: false };
  const read = { path: source, purpose: 'read', followFinalSymlink: false };
  const session = helper.createNativeFileSession([directory, read]);
  t.after(() => session.release());
  const parent = await session.request('observe', directory);
  const input = await session.request('observe', read);
  const selection = await session.request('publication-target', { reference: parent.reference, name: 'report（云端）.bin' });
  assert.deepEqual(selection, { exists: false });
  const request = { reference: parent.reference, sourceReference: input.reference, replace: false,
    stagingName: `.abu-cloud-save.${randomBytes(32).toString('hex')}` };
  if (process.platform !== 'win32') request.mode = 0o755;
  assert.deepEqual(await session.request('publication-write', { ...request, size: bytes.length }), { published: true });
  const published = path.join(root, 'report（云端）.bin');
  assert.deepEqual(await fs.readFile(published), bytes);
  if (process.platform !== 'win32') assert.equal((await fs.stat(published)).mode & 0o777, 0o755);
  assert.deepEqual((await fs.readdir(root)).sort(), ['downloaded.bin', 'report（云端）.bin']);
});

test('refuses a source whose size differs from the request and leaves no staging file', async t => {
  const base = path.resolve(__dirname, '../.agent');
  const root = await fs.mkdtemp(path.join(base, 'file-publication-size-'));
  t.after(() => fs.rm(root, { recursive: true }));
  const source = path.join(root, 'downloaded.bin');
  await fs.writeFile(source, 'twelve bytes');
  const directory = { path: root, purpose: 'traverse', followFinalSymlink: false };
  const read = { path: source, purpose: 'read', followFinalSymlink: false };
  const session = helper.createNativeFileSession([directory, read]);
  t.after(() => session.release());
  const parent = await session.request('observe', directory);
  const input = await session.request('observe', read);
  await session.request('publication-target', { reference: parent.reference, name: 'result.txt' });
  await assert.rejects(session.request('publication-write', { reference: parent.reference, sourceReference: input.reference,
    size: 11, replace: false, stagingName: `.abu-cloud-save.${randomBytes(32).toString('hex')}` }));
  assert.deepEqual(await fs.readdir(root), ['downloaded.bin']);
});

test('replaces the selected name while keeping an existing hard link unchanged', async t => {
  const { root, target, selection, write } = await fixture(t, 'original', async (root, target) => {
    await fs.link(target, path.join(root, 'retained.txt'));
  });
  const retained = path.join(root, 'retained.txt');
  assert.equal(selection.exists, true);
  assert.deepEqual(await write(Buffer.from('replacement')), { published: true });
  assert.equal(await fs.readFile(target, 'utf8'), 'replacement');
  assert.equal(await fs.readFile(retained, 'utf8'), 'original');
  assert.notEqual((await fs.stat(target)).ino, (await fs.stat(retained)).ino);
});

test('detects an APFS entry identity change when its first hard link is added after selection',
  { skip: process.platform !== 'darwin' }, async t => {
    const { root, target, write } = await fixture(t, 'original');
    const source = { path: target, purpose: 'read', followFinalSymlink: false };
    const reader = helper.createNativeFileSession([source]);
    t.after(() => reader.release());
    const before = await reader.request('observe', source);
    await fs.link(target, path.join(root, 'retained.txt'));
    const after = await reader.request('observe', source);
    assert.notEqual(before.identity, after.identity);
    await assert.rejects(write(Buffer.from('download')));
    assert.equal(await fs.readFile(target, 'utf8'), 'original');
    assert.equal(await fs.readFile(path.join(root, 'retained.txt'), 'utf8'), 'original');
  });

for (const change of ['appeared', 'replaced', 'modified', 'deleted', 'directory', 'symlink']) {
  test(`rejects a target that ${change} after selection`, async t => {
    const { root, target, write } = await fixture(t, change === 'appeared' ? undefined : 'original');
    if (change === 'appeared' || change === 'modified') await fs.writeFile(target, 'other contents');
    if (['replaced', 'deleted', 'directory', 'symlink'].includes(change)) await fs.unlink(target);
    if (change === 'replaced') await fs.writeFile(target, 'replacement contents');
    if (change === 'directory') await fs.mkdir(target);
    if (change === 'symlink') {
      await fs.writeFile(path.join(root, 'other.txt'), 'other contents');
      await fs.symlink('other.txt', target);
    }
    const before = await fs.readdir(root);
    await assert.rejects(write(Buffer.from('download')));
    assert.deepEqual(await fs.readdir(root), before);
    if (change === 'symlink') assert.equal(await fs.readFile(path.join(root, 'other.txt'), 'utf8'), 'other contents');
    if (['appeared', 'modified'].includes(change)) assert.equal(await fs.readFile(target, 'utf8'), 'other contents');
    if (change === 'replaced') assert.equal(await fs.readFile(target, 'utf8'), 'replacement contents');
    if (change === 'directory') assert.equal((await fs.lstat(target)).isDirectory(), true);
  });
}

test('rejects a moved directory using its original retained identity', async t => {
  const { root, target, write, moveParent } = await fixture(t, 'original');
  const moved = await moveParent();
  await fs.mkdir(root);
  t.after(() => fs.rm(root, { recursive: true }));
  await fs.writeFile(target, 'new directory');
  await assert.rejects(write(Buffer.from('download')));
  assert.equal(await fs.readFile(target, 'utf8'), 'new directory');
  assert.equal(await fs.readFile(path.join(moved, 'result.txt'), 'utf8'), 'original');
});

test('refuses an existing staging name without deleting that file', async t => {
  const { root, target, write, stagingName } = await fixture(t, 'original');
  await fs.writeFile(path.join(root, stagingName), 'existing staging name');
  await assert.rejects(write(Buffer.from('download')));
  assert.equal(await fs.readFile(target, 'utf8'), 'original');
  assert.equal(await fs.readFile(path.join(root, stagingName), 'utf8'), 'existing staging name');
});

test('rejects a mismatched overwrite decision and oversized input', async t => {
  const first = await fixture(t, 'original');
  await assert.rejects(first.write(Buffer.from('download'), { replace: false }));
  assert.equal(await fs.readFile(first.target, 'utf8'), 'original');
  const second = await fixture(t);
  await assert.rejects(second.write(Buffer.alloc(1024 * 1024 + 1)));
  assert.deepEqual(await fs.readdir(second.root), []);
});

test('release cancels an uncommitted selection without changing the file', async t => {
  const { target, session, write } = await fixture(t, 'original');
  await session.release();
  await assert.rejects(write(Buffer.from('download')));
  assert.equal(await fs.readFile(target, 'utf8'), 'original');
});

/** The cloud write-back's publisher on the real helper, with its staging names recorded as the app records them. */
async function cloudPublisher(t) {
  const { createNativePublisher } = require('./cloud/transfer.cjs');
  const { createTemporaryNames, recordStaging } = require('./cloud/temporaryNames.cjs');
  const { createUploadRecords } = require('./cloud/uploadRecords.cjs');
  const base = path.resolve(__dirname, '../.agent');
  await fs.mkdir(base, { recursive: true });
  const root = await fs.mkdtemp(path.join(base, 'cloud-publisher-native-'));
  const records = createUploadRecords(path.join(root, 'records'));
  t.after(async () => {
    records.close();
    await fs.rm(root, { recursive: true });
  });
  const folder = path.join(root, 'folder');
  await fs.mkdir(folder);
  return { root: folder, records, publisher: recordStaging(createNativePublisher(helper.createNativeFileSession), createTemporaryNames(records)) };
}

test('the cloud write-back publisher creates, replaces with the kept permissions, and never replaces a name it found free', async t => {
  const { root, records, publisher } = await cloudPublisher(t);
  const staged = path.join(root, 'staged');
  await fs.writeFile(staged, 'cloud version');

  const created = await publisher.select(root, 'new.txt', staged);
  assert.equal(created.exists, false);
  await created.write({ size: 13, replace: false, mode: 0o644 });
  await created.release();
  assert.equal(await fs.readFile(path.join(root, 'new.txt'), 'utf8'), 'cloud version');

  await fs.writeFile(path.join(root, 'notes.txt'), 'local');
  await fs.chmod(path.join(root, 'notes.txt'), 0o640);
  const replaced = await publisher.select(root, 'notes.txt', staged);
  assert.equal(replaced.exists, true);
  await replaced.write({ size: 13, replace: true, mode: 0o640 });
  await replaced.release();
  assert.equal(await fs.readFile(path.join(root, 'notes.txt'), 'utf8'), 'cloud version');
  assert.equal((await fs.stat(path.join(root, 'notes.txt'))).mode & 0o777, 0o640);

  const raced = await publisher.select(root, 'raced.txt', staged);
  await fs.writeFile(path.join(root, 'raced.txt'), 'written meanwhile');
  await assert.rejects(raced.write({ size: 13, replace: false, mode: 0o644 }));
  await raced.release();
  assert.equal(await fs.readFile(path.join(root, 'raced.txt'), 'utf8'), 'written meanwhile');
  // The helper deleted the staging file it could not publish: no staging name is left or recorded.
  assert.deepEqual((await fs.readdir(root)).sort(), ['new.txt', 'notes.txt', 'raced.txt', 'staged']);
  assert.deepEqual(records.temporaryNames(), []);
});

test('putting a kept file back keeps a file the person saved under the name just before it is published', async t => {
  const { createHash } = require('node:crypto');
  const { placeCopy } = require('./cloud/writeBackCopies.cjs');
  const { root, records, publisher } = await cloudPublisher(t);
  const source = path.join(root, '.abu-cloud-remove.kept');
  const target = path.join(root, 'notes.txt');
  await fs.writeFile(source, 'restored');
  // The person saves a file under the free name after the selection, the last check before publishing.
  const saving = {
    async select(directory, name, sourcePath) {
      const selection = await publisher.select(directory, name, sourcePath);
      return { ...selection, async write(request) {
        await fs.writeFile(target, 'user saved this', { flag: 'wx' });
        return selection.write(request);
      } };
    },
  };
  const content = { kind: 'file', source, sha256: createHash('sha256').update('restored').digest('hex'), mode: 0o644 };
  assert.equal(await placeCopy(target, content, { publisher: saving }), 'taken');
  assert.equal(await fs.readFile(target, 'utf8'), 'user saved this');
  assert.deepEqual((await fs.readdir(root)).sort(), ['.abu-cloud-remove.kept', 'notes.txt']);

  await fs.rm(target);
  assert.equal(await placeCopy(target, content, { publisher }), 'placed');
  assert.equal(await fs.readFile(target, 'utf8'), 'restored');
  assert.equal((await fs.stat(target)).nlink, 1);
  assert.deepEqual(records.temporaryNames(), []);
});

test('a real directory permission failure preserves the destination', { skip: process.platform !== 'darwin' }, async t => {
  const { root, target, write } = await fixture(t, 'original');
  await fs.chmod(root, 0o500);
  await assert.rejects(write(Buffer.from('download')));
  assert.equal(await fs.readFile(target, 'utf8'), 'original');
  assert.deepEqual(await fs.readdir(root), ['result.txt']);
});

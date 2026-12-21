const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { createProjectHost } = require('./projectHost.cjs');
const { projectKey, sanitizePath } = require('./generated/projectRuntime.cjs');

const a = '/work/合同';
const b = '/work/工资';
const note = 'memory/note.md';
const index = 'memory/MEMORY.md';
const manifest = '.abu-project.json';
const skill = 'skills/test';
const script = skill + '/scripts/run';
const draft = 'skills/drafts/proposal';
const memory = name => `---\nname: ${name}\nprivate: false\n---\n${name}`;
const read = (root, file) => fs.readFileSync(path.join(root, file), 'utf8');
const has = (root, file) => fs.existsSync(path.join(root, file));
const put = (root, file, data) => {
  const target = path.join(root, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, data, { mode: 0o755 });
  fs.utimesSync(target, 1234567890, 1234567890);
};
function hashes(root) {
  return Object.fromEntries(fs.readdirSync(root, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile()).map(entry => {
      const file = path.join(entry.parentPath, entry.name);
      return [path.relative(root, file), createHash('sha256').update(fs.readFileSync(file)).digest('hex')];
    }));
}
function fixture(t) {
  const parent = path.resolve('.agent');
  fs.mkdirSync(parent, { recursive: true });
  const home = fs.mkdtempSync(path.join(parent, 'project-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const projects = path.join(home, '.abu/projects');
  const old = path.join(projects, sanitizePath(a));
  const dir = ws => path.join(projects, projectKey(ws));
  const host = options => createProjectHost({ home, appDataDir: home, ...options });
  put(old, note, memory('saved'));
  put(old, index, '# Memory Index\n\n- [note.md](note.md) — saved\n');
  put(old, skill + '/SKILL.md', 'skill');
  put(old, script, 'run');
  put(old, draft + '/SKILL.md', 'draft');
  put(old, draft + '/.draft.json', '{}');
  return { home, projects, old, dir, host };
}

const digest = text => createHash('sha256').update(text).digest('hex');

test('retries a staged import after publication fails without overwriting an existing filename', async t => {
  const { host, home } = fixture(t);
  const root = path.join(home, '.abu');
  const h = host();
  await h.start([]);
  const workspacePath = null;
  const importHash = digest('legacy');
  assert.deepEqual(await h.memory('memory_import', { workspacePath }), []);
  put(root, note, memory('keep'));
  const link = t.mock.method(fs.promises, 'link', async () => { throw new Error('ENOSPC'); });
  const content = memory('import').replace('private:', 'type: user\nprivate:');
  await assert.rejects(h.memory('memory_save', { workspacePath, filename: 'note.md', content, importHash }), /ENOSPC/);
  link.mock.restore();
  assert.equal(has(root, 'memory/note_2.md'), false);
  const next = host();
  await next.start([]);
  assert.deepEqual(await next.memory('memory_import', { workspacePath }), [importHash]);
  assert.equal(read(root, note), memory('keep'));
  assert.equal(read(root, 'memory/note_2.md'), content);
  assert.equal(fs.readdirSync(path.join(root, 'memory')).some(name => name.startsWith('.abu-write-')), false);
});

test('refuses a symlink substituted between the path check and the open call', async t => {
  const { host, home, dir } = fixture(t);
  const h = host();
  await h.start([a]);
  const filePath = path.join(dir(a), note);
  put(home, 'outside.md', memory('outside'));
  const open = fs.promises.open;
  const operation = t.mock.method(fs.promises, 'open', async (file, flags) => {
    if (file === filePath) {
      fs.unlinkSync(file);
      fs.symlinkSync(path.join(home, 'outside.md'), file);
    }
    return open(file, flags);
  });
  await assert.rejects(h.memory('memory_read', { filePath, restrictTo: b }), /scope/);
  assert.equal(operation.mock.callCount(), 0);
  await assert.rejects(h.memory('memory_read', { filePath, restrictTo: a }));
  assert.equal(operation.mock.callCount(), 1);
});

for (const failure of ['encoding', 'index']) {
  test('preserves the original on private edit failure: ' + failure, async t => {
    const { host, dir } = fixture(t);
    const h = host();
    await h.start([a]);
    if (failure === 'index') {
      fs.unlinkSync(path.join(dir(a), index));
      fs.mkdirSync(path.join(dir(a), index));
    }
    const replacement = memory(failure === 'encoding' ? 'invalid\ud83d' : 'changed').replace('false', 'true');
    await assert.rejects(h.makePrivate({ workspacePath: a, filename: 'note.md', replacement, originalHash: digest(memory('saved')) }));
    assert.equal(read(dir(a), note), memory('saved'));
    assert.deepEqual(fs.readdirSync(path.join(dir(a), 'memory')).sort(), ['MEMORY.md', 'note.md']);
  });

  test('preserves the original on edit failure: ' + failure, async t => {
    const { host, dir } = fixture(t);
    const h = host();
    await h.start([a]);
    if (failure === 'index') {
      fs.unlinkSync(path.join(dir(a), index));
      fs.mkdirSync(path.join(dir(a), index));
    }
    await assert.rejects(h.memory('memory_save', { workspacePath: a, filename: 'note.md',
      content: memory(failure === 'encoding' ? 'invalid\ud83d' : 'changed'), originalHash: digest(memory('saved')) }));
    assert.equal(read(dir(a), note), memory('saved'));
  });
}

test('continues an interrupted clear on a new delete in the same session', async t => {
  const { host, dir, old } = fixture(t);
  put(old, 'memory/second.md', memory('second'));
  let interrupt = true;
  const h = host({ checkpoint(stage, file) {
    if (interrupt && stage === 'memoryDelete' && file.endsWith('second.md')) throw new Error('EACCES');
  } });
  await h.start([a]);
  const confirmed = await h.memory('memory_snapshot', { workspacePath: a });
  await assert.rejects(h.delete({ workspacePath: a, target: 'memory', confirmed }), /EACCES/);
  interrupt = false;
  const remaining = await h.memory('memory_snapshot', { workspacePath: a });
  await h.delete({ workspacePath: a, target: 'memory/second.md', confirmed: remaining });
  for (const root of [dir(a), old]) assert.equal(has(root, 'memory/second.md'), false);
  assert.equal(JSON.parse(read(dir(a), manifest)).deleting, undefined);
});

for (const workspacePath of [null, a]) {
  test('enforces the original confirmation on a single delete in ' + workspacePath, async t => {
    const { host, dir, home, old } = fixture(t);
    const root = workspacePath ? dir(a) : path.join(home, '.abu');
    const h = host();
    await h.start([a]);
    put(root, note, memory('saved'));
    const confirmed = await h.memory('memory_snapshot', { workspacePath });
    put(root, note, memory('different'));
    await assert.rejects(h.delete({ workspacePath, target: note, confirmed }));
    assert.equal(read(root, note), memory('different'));
    assert.equal(read(old, note), memory('saved'));
  });
}

test('renames a mixed-case private source before copying it and indexes other mixed-case memories', async t => {
  const { host, dir, old } = fixture(t);
  put(old, 'memory/private_pay.MD', memory('pay').replace('false', 'true'));
  put(old, 'memory/example.mD', memory('example'));
  const h = host();
  await h.start([a]);
  for (const root of [old, dir(a)]) {
    assert.equal(has(root, 'memory/private_pay.MD'), false);
    assert.match(read(root, index), /private_[a-f0-9]{32}\.md/);
    assert.match(read(root, index), /example\.mD/);
  }
  const filename = 'example.mD';
  const filePath = path.join(dir(a), 'memory', filename);
  assert.equal((await h.memory('memory_read', { filePath, restrictTo: a })).raw, memory('example'));
  const confirmed = [await h.memory('memory_snapshot', { workspacePath: a, filename })];
  await h.delete({ workspacePath: a, target: 'memory/' + filename, confirmed });
  for (const root of [old, dir(a)]) assert.equal(has(root, 'memory/' + filename), false);
});

test('accepts mixed-case Markdown extensions only under the original memory path', async t => {
  const { host, dir } = fixture(t);
  const h = host();
  await h.start([a]);
  put(dir(a), 'memory/example.Md', memory('example'));
  const filePath = path.join(dir(a), 'memory/example.Md');
  await assert.rejects(h.memory('memory_read', { filePath: filePath.replace('.abu', '.ABU'), restrictTo: b }));
  await assert.rejects(h.memory('memory_read', { filePath, restrictTo: b }));
  assert.equal((await h.memory('memory_read', { filePath, restrictTo: a })).raw, memory('example'));
});

test('refuses an ambiguous extension when checking a project file', async t => {
  const { host, dir } = fixture(t);
  const h = host();
  await h.start([a]);
  fs.renameSync(path.join(dir(a), note), path.join(dir(a), 'memory/note.MD'));
  await assert.rejects(h.memory('memory_check', { workspacePath: a, filename: 'note.md' }));
});

test('rejects a private replacement with an invalid type at the privileged boundary', async t => {
  const { host, dir } = fixture(t);
  const h = host();
  await h.start([a]);
  const replacement = memory('changed').replace('private: false', 'type: ../user\nprivate: true');
  await assert.rejects(h.makePrivate({ workspacePath: a, filename: 'note.md', originalHash: digest(memory('saved')), replacement }));
  assert.equal(read(dir(a), note), memory('saved'));
});

test('keeps the public replacement source if the new index cannot be written', async t => {
  const { host, dir } = fixture(t);
  const h = host();
  await h.start([a]);
  fs.unlinkSync(path.join(dir(a), index));
  fs.mkdirSync(path.join(dir(a), index));
  await assert.rejects(h.memory('memory_save', { workspacePath: a, filename: 'new.md', replaces: 'note.md',
    replacesHash: digest(JSON.stringify(['saved', null, 'saved'])), content: memory('new').replace('private:', 'type: user\nprivate:') }));
  assert.equal(read(dir(a), note), memory('saved'));
});

test('requires a selection for project clear', async t => {
  const { host, dir, old } = fixture(t);
  const h = host();
  await h.start([a]);
  await assert.rejects(h.delete({ workspacePath: a, target: 'memory' }));
  for (const root of [old, dir(a)]) assert.equal(read(root, note), memory('saved'));
});

test('rejects a non-directory project memory path after preparation', async t => {
  const { host, dir } = fixture(t);
  const h = host();
  await h.start([a]);
  fs.rmSync(path.join(dir(a), 'memory'), { recursive: true });
  put(dir(a), 'memory', 'blocked');
  await assert.rejects(h.prepare(a));
});

for (const change of ['verification', 'edited', 'private', 'before write', 'before delete', 'unchanged']) {
  test('rechecks an automatic replacement after saving: ' + change, async t => {
    const { host, dir, old } = fixture(t);
    const h = host({ checkpoint(stage, file) {
      if ((change === 'before write' && stage === 'memoryWrite') || (change === 'before delete' && stage === 'memoryDelete')) {
        put(dir(a), note, memory('saved').replace('false', 'yes'));
      }
      if (stage !== 'memorySaved') return;
      if (change === 'verification') fs.writeFileSync(file, 'corrupt');
      if (change === 'private') put(dir(a), note, memory('saved').replace('false', 'yes'));
    } });
    await h.start([a]);
    if (change === 'edited') put(dir(a), note, memory('edited'));
    const save = h.memory('memory_save', { workspacePath: a, filename: 'new.md', replaces: 'note.md',
      replacesHash: digest(JSON.stringify(['saved', null, 'saved'])), content: memory('new').replace('private:', 'type: user\nprivate:') });
    if (change === 'verification') await assert.rejects(save, /verification/);
    else await save;
    assert.equal(has(dir(a), note), change !== 'unchanged');
    if (change !== 'verification') {
      assert.equal(has(dir(a), 'memory/new.md'), change === 'unchanged');
      assert.equal(read(dir(a), index).includes('new.md'), change === 'unchanged');
    }
    assert.equal(read(old, note), memory('saved'));
    if (change === 'edited') assert.equal(read(dir(a), note), memory('edited'));
  });
}

test('repairs both indexes after project clear stops partway', async t => {
  const { host, dir, old } = fixture(t);
  put(old, 'memory/second.md', memory('second'));
  const h = host({ checkpoint(stage, file) {
    if (stage === 'memoryDelete' && file.endsWith('second.md')) throw new Error('EACCES');
  } });
  await h.start([a]);
  const confirmed = await h.memory('memory_snapshot', { workspacePath: a });
  await assert.rejects(h.delete({ workspacePath: a, target: 'memory', confirmed }), /EACCES/);
  for (const root of [dir(a), old]) {
    assert.equal(read(root, index).includes('note.md'), false);
    assert.equal(read(root, index).includes('second.md'), has(root, 'memory/second.md'));
  }
});
const secret = 'memory/user_salary_73000.md';
const safe = 'memory/private_' + digest('user_salary_73000.md\0' + '123').slice(0, 32) + '.md';
const body = '\r\n\r\nsalary 73000\r\n\r\n---\r\nprivate: false\r\n';
const raw = '---\r\nname: salary 73000\r\ndescription: salary 73000\r\ncreated: 123\r\nupdated: 456\r\naccessCount: 7\r\nprivate: YES\r\n---' + body;
const cleaned = raw.replace('name: salary 73000', 'name: Private memory')
  .replace('description: salary 73000', 'description: Private details available on explicit request.');

test('late registration during a damaged disk index stays late after recovery', async t => {
  const { home, host, dir } = fixture(t);
  await host().start([a]);
  put(home, 'conversations/index.json', '{');
  const offline = host();
  await offline.start([a]);
  await offline.prepare(b, { register: true });
  put(home, 'conversations/index.json', JSON.stringify({ entries: { new: { workspacePath: b } } }));
  await host().start([]);
  assert.equal(JSON.parse(read(dir(b), manifest)).source, null);
  assert.equal(has(dir(b), note), false);
  assert.equal(has(dir(b), script), false);
});

test('deferred first uses claim an unused source in registration order', async t => {
  const { host, dir } = fixture(t);
  const offline = host();
  await offline.start(null);
  for (const ws of [a, b]) await offline.prepare(ws, { register: true });
  await host().start([b, a]);
  assert.equal(read(dir(a), note), memory('saved'));
  assert.equal(has(dir(b), note), false);
});

for (const failure of ['manifest', 'resume']) {
  test('isolates project failure during ' + failure, async t => {
    const { host, dir, old } = fixture(t);
    const stop = stage => { if (stage === 'deleting') throw new Error('interrupt'); };
    const h = host({ checkpoint: stop });
    await h.start([a]);
    if (failure === 'manifest') put(dir(a), manifest, '{');
    else {
      await assert.rejects(h.delete({ workspacePath: a, target: note }));
      fs.symlinkSync(old, path.join(dir(a), skill, 'link'), 'junction');
    }
    const next = host();
    await next.start([a, '/other']);
    await next.prepare('/other');
    await next.prepare('/later');
    await assert.rejects(next.prepare(a));
    if (failure === 'manifest') await assert.rejects(next.prepare(a, { inspect: true }));
    else assert.equal(await next.prepare(a, { inspect: true }), sanitizePath(a));
    await assert.rejects(next.delete({ workspacePath: a, target: note }));
    assert.equal(read(old, note), memory('saved'));
  });
}

test('a damaged empty project cannot inspect or expand the owner’s legacy memories', async t => {
  const { host, dir } = fixture(t);
  const h = host();
  await h.start([a]);
  await h.prepare(b);
  assert.equal(JSON.parse(read(dir(b), manifest)).source, null);
  put(dir(b), manifest, '{');
  const next = host();
  await next.start([a, b]);
  await assert.rejects(next.prepare(b, { inspect: true }));
  await next.prepare(a);
  await assert.rejects(next.delete({ workspacePath: a, target: note }));
});

for (const register of [false, true]) {
  test('an unreadable owner absent from stores blocks direct first use, register=' + register, async t => {
    const { host, dir, projects } = fixture(t);
    await host().start([a]);
    const record = read(dir(a), manifest);
    put(dir(a), manifest, '{');
    const next = host();
    await next.start([]);
    if (register) await next.prepare(b, { register });
    await assert.rejects(next.prepare(b));
    await assert.rejects(next.prepare(b, { inspect: true }));
    assert.equal(has(dir(b), manifest), false);
    assert.deepEqual(JSON.parse(read(projects, '.abu-unassigned.json')), [b]);
    put(dir(a), manifest, record);
    await host().start([b]);
    assert.equal(JSON.parse(read(dir(b), manifest)).source, null);
    assert.equal(has(dir(b), note), false);
    assert.equal(has(dir(b), script), false);
    assert.equal(has(projects, '.abu-unassigned.json'), false);
  });
}

test('any unreadable owner defers even unrelated legacy assignments in first-use order', async t => {
  const { host, dir, projects } = fixture(t);
  const other = '/other';
  await host().start([other]);
  const record = read(dir(other), manifest);
  put(dir(other), manifest, '{');
  const next = host();
  await next.start([]);
  await next.prepare('/empty');
  for (const ws of [b, a, b]) await next.prepare(ws, { register: true });
  assert.equal(has(dir(b), note), false);
  assert.deepEqual(JSON.parse(read(projects, '.abu-unassigned.json')), [b, a]);
  put(dir(other), manifest, record);
  await host().start([a, b]);
  assert.equal(has(dir(b), note), true);
  assert.equal(has(dir(a), note), false);
});

test('a project first seen in the stores during ownership failure stays unassigned until recovery', async t => {
  const { host, dir, projects } = fixture(t);
  await host().start([a]);
  const record = read(dir(a), manifest);
  put(dir(a), manifest, '{');
  const next = host();
  await next.start([b]);
  await assert.rejects(next.prepare(b, { inspect: true }));
  assert.equal(has(dir(b), note), false);
  assert.deepEqual(JSON.parse(read(projects, '.abu-unassigned.json')), [b]);
  put(dir(a), manifest, record);
  await host().start([b]);
  assert.equal(JSON.parse(read(dir(b), manifest)).source, null);
});

test('a record that becomes unreadable during inspection blocks new assignments for the session', async t => {
  const { host, dir, old, projects } = fixture(t);
  const other = '/other';
  put(path.join(projects, sanitizePath(other)), note, memory('other'));
  await host().start([a]);
  put(old, 'memory/additional.md', memory('additional'));
  const next = host({ checkpoint(stage, file) {
    if (stage === 'copied' && file.includes(projectKey(a))) throw new Error('ENOSPC');
  } });
  await next.start([a]);
  assert.equal(await next.prepare(a, { inspect: true }), sanitizePath(a));
  const record = read(dir(a), manifest);
  put(dir(a), manifest, '{');
  await assert.rejects(next.prepare(a, { inspect: true }));
  put(dir(a), manifest, record);
  await next.prepare(other, { register: true });
  await assert.rejects(next.prepare(other));
  assert.equal(has(dir(other), note), false);
  await host().start([]);
  assert.equal(read(dir(other), note), memory('other'));
});

test('an unreadable record blocks resuming deletion of legacy content', async t => {
  const { host, dir, old } = fixture(t);
  const interrupted = host({ checkpoint(stage) { if (stage === 'deleting') throw new Error('interrupt'); } });
  await interrupted.start([a, b]);
  await assert.rejects(interrupted.delete({ workspacePath: a, target: note }));
  const record = read(dir(b), manifest);
  put(dir(b), manifest, '{');
  await host().start([]);
  assert.equal(has(old, note), true);
  put(dir(b), manifest, record);
  await host().start([]);
  assert.equal(has(old, note), false);
  assert.equal(has(dir(b), note), true);
});

test('a registration is durable before the first copy and a failed first use keeps priority', async t => {
  const { host, dir, projects } = fixture(t);
  let beforeCopy;
  const next = host({ checkpoint(stage) {
    if (stage !== 'copied') return;
    if (has(projects, '.abu-unassigned.json')) beforeCopy ??= JSON.parse(read(projects, '.abu-unassigned.json'));
    throw new Error('ENOSPC');
  } });
  await next.start([]);
  for (const ws of [a, b]) await next.prepare(ws, { register: true });
  await host().start([b, a]);
  assert.equal(has(dir(a), note), true);
  assert.equal(has(dir(b), note), false);
  assert.deepEqual(beforeCopy, [a]);
});

test('a damaged record outside the stores cannot authorize inspection', async t => {
  const { host, dir } = fixture(t);
  await host().start([a]);
  put(dir(a), manifest, '{');
  const next = host();
  await next.start([]);
  await assert.rejects(next.prepare(a));
  await assert.rejects(next.prepare(a, { inspect: true }));
  await assert.rejects(next.prepare(b));
});

test('an incomplete deletion record cannot delete the original or its copy', async t => {
  const { host, dir, old } = fixture(t);
  await host().start([a]);
  const saved = JSON.parse(read(dir(a), manifest));
  saved.deleting = { targets: [note], digests: [] };
  put(dir(a), manifest, JSON.stringify(saved));
  const next = host();
  await next.start([a]);
  await next.prepare('/other');
  assert.equal(read(old, note), memory('saved'));
  assert.equal(read(dir(a), note), memory('saved'));
  await assert.rejects(next.prepare(a));
});

for (const target of [note, skill]) {
  test('keeps a replacement after interruption saving a completed deletion of ' + target, async t => {
    const { host, dir } = fixture(t);
    const h = host();
    await h.start([a]);
    const rename = fs.promises.rename;
    const io = t.mock.method(fs.promises, 'rename', async (from, to) => {
      if (to === path.join(dir(a), manifest) && !has(dir(a), target)) throw new Error('ENOSPC');
      return rename(from, to);
    });
    await assert.rejects(h.delete({ workspacePath: a, target }), /ENOSPC/);
    io.mock.restore();
    assert.equal(has(dir(a), target), false);
    const file = target === note ? note : skill + '/SKILL.md';
    put(dir(a), file, memory('replacement'));
    const next = host();
    await next.start([a]);
    await next.prepare(a);
    assert.equal(read(dir(a), file), memory('replacement'));
    assert.equal(JSON.parse(read(dir(a), manifest)).deleting, undefined);
  });
}

test('propagates a legacy privacy change to all unedited copies and their records', async t => {
  const { host, dir, old } = fixture(t);
  put(old, secret, raw.replace('private: YES', 'private: false'));
  await host().start([a, b]);
  put(old, secret, raw);
  await host().start([]);
  await host().start([a, b]);
  for (const ws of [a, b]) {
    assert.equal(has(dir(ws), secret), false);
    assert.equal(read(dir(ws), safe), cleaned);
    assert.doesNotMatch(read(dir(ws), index), /73000/);
    const files = JSON.parse(read(dir(ws), manifest)).files;
    assert.deepEqual(files.filter(f => f.path === safe || f.path === secret), [{ path: safe, sha256: digest(cleaned) }]);
  }
});

test('replays a private rename for each recovered owner without exposing the old name', async t => {
  const { host, dir, old, projects } = fixture(t);
  put(old, secret, raw.replace('private: YES', 'private: false'));
  await host().start([a, b]);
  const record = read(dir(a), manifest);
  put(dir(a), manifest, '{');
  put(old, secret, raw);
  await host().start([]);
  assert.equal(has(old, secret), false);
  assert.equal(read(old, safe), cleaned);
  assert.equal(has(dir(b), secret), false);
  await host().start([]);
  for (const name of fs.readdirSync(projects, { withFileTypes: true })) {
    if (name.isFile()) assert.doesNotMatch(read(projects, name.name), /73000/);
  }
  put(dir(a), manifest, record);
  await host().start([]);
  assert.equal(has(projects, '.abu-private-renames.json'), false);
  const snapshot = hashes(projects);
  await host().start([a, b]);
  assert.deepEqual(hashes(projects), snapshot);
  for (const ws of [a, b]) {
    assert.equal(has(dir(ws), secret), false);
    assert.equal(read(dir(ws), safe), cleaned);
    assert.doesNotMatch(read(dir(ws), index), /73000/);
    assert.doesNotMatch(read(dir(ws), manifest), /73000/);
  }
});

test('a pending rename never reprocesses a new public file under a completed owner’s original name', async t => {
  const { host, dir, old } = fixture(t);
  put(old, secret, raw.replace('private: YES', 'private: false'));
  await host().start([a, b]);
  const record = read(dir(a), manifest);
  put(dir(a), manifest, '{');
  put(old, secret, raw);
  await host().start([]);
  assert.equal(has(dir(b), secret), false);
  put(old, secret, memory('new public file'));
  await host().start([]);
  await host().start([]);
  assert.equal(read(dir(b), secret), memory('new public file'));
  put(dir(a), manifest, record);
  await host().start([]);
  for (const ws of [a, b]) {
    assert.equal(read(dir(ws), safe), cleaned);
    assert.equal(read(dir(ws), secret), memory('new public file'));
    const files = fs.readdirSync(path.join(dir(ws), 'memory'));
    assert.deepEqual(files.filter(name => name.startsWith('private_')), [path.basename(safe)]);
  }
});

test('a failed private conversion resumes without copying a second private memory', async t => {
  const { host, dir, old } = fixture(t);
  put(old, secret, raw.replace('private: YES', 'private: false'));
  await host().start([a, b]);
  put(old, secret, raw);
  const interrupted = host({ checkpoint(stage, file) {
    if (stage === 'privateWritten' && file.includes(projectKey(a))) throw new Error('interrupt');
  } });
  await interrupted.start([]);
  await assert.rejects(interrupted.prepare(a));
  await interrupted.prepare(b);
  assert.equal(has(old, secret), false);
  await host().start([]);
  for (const ws of [a, b]) {
    assert.equal(has(dir(ws), secret), false);
    assert.equal(read(dir(ws), safe), cleaned);
    assert.deepEqual(fs.readdirSync(path.join(dir(ws), 'memory')).sort(), ['MEMORY.md', 'note.md', path.basename(safe)]);
  }
});

test('a touched copy follows a legacy edit and privacy change while retaining its read history', async t => {
  const { host, dir, old } = fixture(t);
  const original = raw.replace('private: YES', 'private: false');
  put(old, secret, original);
  await host().start([a]);
  put(dir(a), secret, original.replace('updated: 456', 'updated: 900').replace('accessCount: 7', 'accessCount: 9'));
  put(old, secret, raw.replace('name: salary 73000', 'name: Expenses'));
  await host().start([a]);
  await host().start([a]);
  assert.equal(has(dir(a), secret), false);
  assert.match(read(dir(a), safe), /name: Expenses/);
  assert.match(read(dir(a), safe), /accessCount: 9/);
  assert.match(read(dir(a), safe), /updated: 900/);
  assert.doesNotMatch(read(dir(a), index), /73000/);
});

test('a touched public copy also follows privacy changes under an already safe filename', async t => {
  const { host, dir, old } = fixture(t);
  const original = raw.replace('private: YES', 'private: false');
  put(old, safe, original);
  await host().start([a]);
  put(dir(a), safe, original.replace('updated: 456', 'updated: 999').replace('accessCount: 7', 'accessCount: 8'));
  put(old, safe, raw);
  await host().start([a]);
  await host().start([a]);
  assert.equal(read(dir(a), safe), cleaned.replace('updated: 456', 'updated: 999').replace('accessCount: 7', 'accessCount: 8'));
  assert.doesNotMatch(read(dir(a), index), /73000/);
  assert.equal(fs.readdirSync(path.join(dir(a), 'memory')).length, 3);
});

for (const field of ['name', 'description', 'body']) {
  test('preserves an independent edit to the ' + field + ' when importing a privacy change', async t => {
    const { host, dir, old } = fixture(t);
    const original = raw.replace('private: YES', 'private: false');
    put(old, secret, original);
    await host().start([a]);
    const edited = field === 'body' ? original + 'edit' : original.replace(field + ': salary 73000', field + ': edit');
    put(dir(a), secret, edited);
    put(old, secret, raw);
    await host().start([a]);
    await host().start([a]);
    assert.equal(read(dir(a), secret), edited);
    const files = JSON.parse(read(dir(a), manifest)).files;
    const copy = files.find(item => (item.sourcePath ?? item.path) === safe);
    assert.equal(read(dir(a), copy.path), cleaned);
  });
}

for (const field of ['', 'type: project\n', 'private: no\n']) {
  test('a legacy multiline description cannot hide the private flag from startup ' + field.trim(), async t => {
    const { host, dir, old } = fixture(t);
    put(old, secret, '---\nname: topic\ndescription: topic\n' + field + '---\nmore\ntype: user\nsource: user_manual\ncreated: 123\nupdated: 123\naccessCount: 0\nprivate: yes\n---\n\n73000');
    await host().start([a]);
    for (const root of [old, dir(a)]) {
      assert.equal(has(root, secret), false);
      assert.match(read(root, safe), /private: yes/);
      assert.doesNotMatch(read(root, index), /73000/);
    }
  });
}

test('interrupted skill updates never publish a mix of versions', async t => {
  const { host, dir, old } = fixture(t);
  await host().start([a]);
  const main = skill + '/SKILL.md';
  put(old, main, 'new skill');
  put(old, script, 'new script');
  const broken = host({ checkpoint(stage) { if (stage === 'verified') throw new Error('interrupt'); } });
  await broken.start([a]);
  await assert.rejects(broken.prepare(a));
  const interrupted = [read(dir(a), main), read(dir(a), script)];
  await host().start([a]);
  assert.deepEqual([read(dir(a), main), read(dir(a), script)], ['new skill', 'new script']);
  assert.deepEqual(interrupted, ['skill', 'run']);
});

for (const point of ['skillMoved', 'skillPublished']) {
  test('resumes a complete skill after ' + point, async t => {
    const { host, dir, old } = fixture(t);
    const main = skill + '/SKILL.md';
    await host().start([a]);
    put(old, main, 'new skill');
    put(old, script, 'new script');
    const broken = host({ checkpoint(stage) { if (stage === point) throw new Error('interrupt'); } });
    await broken.start([a]);
    await assert.rejects(broken.prepare(a));
    const next = host();
    await next.start([a]);
    await next.prepare(a);
    assert.deepEqual([read(dir(a), main), read(dir(a), script)], ['new skill', 'new script']);
    assert.equal(JSON.parse(read(dir(a), manifest)).skillUpdate, undefined);
    assert.equal(has(dir(a), '.abu-skill-update'), false);
  });
}

for (const unit of [skill, draft]) {
  test('completes recovery after a local edit following publication of ' + unit, async t => {
    const { host, dir, old } = fixture(t);
    const main = unit + '/SKILL.md';
    await host().start([a]);
    put(old, main, 'published');
    const broken = host({ checkpoint(stage) { if (stage === 'skillPublished') throw new Error('interrupt'); } });
    await broken.start([a]);
    await assert.rejects(broken.prepare(a));
    assert.equal(read(dir(a), main), 'published');
    put(dir(a), main, 'local');
    if (unit === draft) put(old, main, 'legacy again');
    const next = host();
    await next.start([a]);
    await next.prepare(a);
    await host().start([]);
    assert.equal(read(dir(a), main), 'local');
    assert.equal(read(old, main), unit === draft ? 'legacy again' : 'published');
    assert.equal(read(dir(a), note), memory('saved'));
    assert.equal(JSON.parse(read(dir(a), manifest)).skillUpdate, undefined);
    assert.equal(has(dir(a), '.abu-skill-update'), false);
  });
}

test('a newly imported skill does not remove unrelated local skill files', async t => {
  const { host, dir, old } = fixture(t);
  await host().start([a]);
  put(dir(a), 'skills/extra/SKILL.md', 'local');
  put(old, 'skills/extra/scripts/run', 'legacy');
  await host().start([a]);
  assert.equal(read(dir(a), 'skills/extra/SKILL.md'), 'local');
});

test('finishes an interrupted first skill copy into an existing unassigned directory', async t => {
  const { host, dir } = fixture(t);
  put(dir(a), note, memory('local'));
  await host({ checkpoint(stage, file) {
    if (stage === 'verified' && file.endsWith(path.join(skill, 'SKILL.md'))) throw new Error('interrupt');
  } }).start([a]);
  assert.equal(has(dir(a), manifest), false);
  await host().start([a]);
  assert.equal(read(dir(a), script), 'run');
});

test('a changed legacy skill is imported as a unit after an interrupted initial merge', async t => {
  const { host, dir, old } = fixture(t);
  const main = skill + '/SKILL.md';
  put(dir(a), note, memory('local'));
  put(dir(a), skill + '/local.txt', 'keep');
  const broken = host({ checkpoint(stage, file) {
    if (stage === 'verified' && file.endsWith(path.normalize(main))) throw new Error('interrupt');
  } });
  await broken.start([a]);
  await assert.rejects(broken.prepare(a));
  assert.equal(has(dir(a), manifest), false);
  put(old, main, 'new skill');
  put(old, script, 'new script');
  await host().start([a]);
  await host().start([a]);
  assert.equal(read(dir(a), main), 'new skill');
  assert.equal(read(dir(a), script), 'new script');
  assert.equal(read(dir(a), skill + '/local.txt'), 'keep');
});

test('an initial skill published before interruption can still follow a newer source', async t => {
  const { host, dir, old } = fixture(t);
  const main = skill + '/SKILL.md';
  put(dir(a), note, memory('local'));
  const broken = host({ checkpoint(stage, file) {
    if (stage === 'skillPublished' && file === path.join(dir(a), skill)) throw new Error('interrupt');
  } });
  await broken.start([a]);
  await assert.rejects(broken.prepare(a));
  assert.equal(has(dir(a), manifest), false);
  assert.equal(read(dir(a), main), 'skill');
  put(old, main, 'new skill');
  put(old, script, 'new script');
  await host().start([a]);
  assert.equal(read(dir(a), main), 'new skill');
  assert.equal(read(dir(a), script), 'new script');
  assert.equal(read(dir(a), note), memory('local'));
  assert.equal(has(dir(a), '.abu-skill-import.json'), false);
  assert.equal(has(dir(a), '.abu-skill-update'), false);
});

test('an edited local memory survives a privacy change in its source', async t => {
  const { host, dir, old } = fixture(t);
  put(old, secret, raw.replace('private: YES', 'private: false'));
  await host().start([a]);
  put(dir(a), secret, memory('local edit'));
  put(old, secret, raw);
  await host().start([a]);
  const after = hashes(dir(a));
  await host().start([a]);
  assert.deepEqual(hashes(dir(a)), after);
  assert.equal(read(dir(a), secret), memory('local edit'));
  const files = JSON.parse(read(dir(a), manifest)).files;
  const copies = files.filter(f => (f.sourcePath ?? f.path) === safe);
  assert.equal(copies.length, 1);
  assert.equal(read(dir(a), copies[0].path), cleaned);
});

test('a damaged owner cannot expose its source to a deferred first registration', async t => {
  const { host, dir } = fixture(t);
  await host().start([a]);
  const offline = host();
  await offline.start(null);
  await offline.prepare(b, { register: true });
  put(dir(a), manifest, '{');
  const next = host();
  await next.start([a, b]);
  await assert.rejects(next.prepare(b));
  await assert.rejects(next.prepare(b, { inspect: true }));
});

for (const scope of ['global', 'legacy', 'new']) {
  test('renames private files before copying and preserves metadata in ' + scope, async t => {
    const { host, home, old, dir } = fixture(t);
    const root = scope === 'global' ? path.join(home, '.abu') : scope === 'legacy' ? old : dir(a);
    put(root, secret, raw);
    put(root, index, secret);
    put(root, 'memory/public.md', memory('public'));
    await host().start([a]);
    assert.equal(has(root, secret), false);
    assert.equal(read(root, safe), cleaned);
    assert.equal(read(root, 'memory/public.md'), memory('public'));
    assert.doesNotMatch(read(root, index), /73000/);
    assert.ok(read(root, index).includes(path.basename(safe)));
    if (scope === 'legacy') {
      assert.equal(read(dir(a), safe), cleaned);
      assert.ok(JSON.parse(read(dir(a), manifest)).files.some(f => f.path === safe && f.sha256 === digest(cleaned)));
    }
    const before = hashes(home);
    await host().start([a]);
    assert.deepEqual(hashes(home), before);
  });
}

for (const stop of ['privateWritten', 'privateDeleted', 'privateIndex']) {
  test('recovers a private rename interrupted at ' + stop, async t => {
    const { home, host } = fixture(t);
    const root = path.join(home, '.abu');
    put(root, secret, raw);
    put(root, index, secret);
    let interrupted = false;
    await host({ checkpoint(stage) {
      if (stage === stop) {
        interrupted = true;
        throw new Error('interrupted');
      }
    } }).start([]);
    assert.ok(interrupted);
    await host().start([]);
    assert.deepEqual(fs.readdirSync(path.join(root, 'memory')).sort(), ['MEMORY.md', path.basename(safe)]);
    assert.equal(read(root, safe), cleaned);
    assert.doesNotMatch(read(root, index), /73000/);
  });
}

test('keeps both files on collision and imports private edits by an older app', async t => {
  const { host, dir, old } = fixture(t);
  await host().start([a]);
  const custom = raw.replaceAll('salary 73000', 'Personal finances').replace(body.replace('salary 73000', 'Personal finances'), '\r\n\r\nnew body');
  put(old, secret, custom);
  put(old, safe, memory('other'));
  const alternate = 'memory/private_' + digest('user_salary_73000.md\0' + '123\0' + digest(custom)).slice(0, 32) + '.md';
  await host().start([a]);
  for (const root of [old, dir(a)]) {
    assert.equal(read(root, alternate), custom);
    assert.equal(read(root, safe), memory('other'));
    assert.equal(has(root, secret), false);
    assert.doesNotMatch(read(root, index), /73000/);
  }
});

test('skips unreadable and invalid memories without exposing their names and retries at startup', async t => {
  const { home, host } = fixture(t);
  const root = path.join(home, '.abu');
  put(root, secret, raw);
  put(root, note, raw);
  put(root, 'memory/bad.md', '---\nname: bad');
  put(root, index, secret + ' bad.md');
  const log = t.mock.method(console, 'warn', () => {});
  const open = fs.promises.open;
  const io = t.mock.method(fs.promises, 'open', async (file, ...args) => {
    if (file === path.join(root, secret)) throw new Error('EACCES 73000');
    return open(file, ...args);
  });
  await host().start([]);
  io.mock.restore();
  assert.equal(read(root, secret), raw);
  assert.equal(read(root, 'memory/bad.md'), '---\nname: bad');
  assert.equal(has(root, note), false);
  assert.doesNotMatch(read(root, index), /73000|bad.md/);
  assert.ok(log.mock.callCount() >= 2);
  assert.doesNotMatch(JSON.stringify(log.mock.calls.map(c => c.arguments)), /73000|bad.md/);
  await host().start([]);
  assert.equal(read(root, safe), cleaned);
});

test('renames private files independently of missing workspace sources without copying', async t => {
  const { home, host, old, dir } = fixture(t);
  const global = path.join(home, '.abu');
  put(old, secret, raw);
  put(global, secret, raw);
  await host().start(null);
  assert.equal(read(global, safe), cleaned);
  assert.equal(read(old, safe), cleaned);
  assert.equal(has(dir(a), manifest), false);
});

test('one inaccessible memory folder does not block a different project', async t => {
  const { host, old, dir, projects } = fixture(t);
  const other = '/elsewhere';
  put(path.join(projects, sanitizePath(other)), note, memory('available'));
  const readdir = fs.promises.readdir;
  t.mock.method(fs.promises, 'readdir', async (file, ...args) => {
    if (file === path.join(old, 'memory')) throw new Error('EACCES');
    return readdir(file, ...args);
  });
  const h = host();
  await h.start([a, other]);
  await assert.rejects(h.prepare(a));
  await h.prepare(other);
  assert.equal(read(dir(other), note), memory('available'));
});

test('checks new contents before unlinking the original and refuses a second collision', async t => {
  const { host, old } = fixture(t);
  put(old, secret, raw);
  const h = host({ checkpoint(stage) {
    if (stage === 'privateWritten') put(old, safe, 'corrupted');
  } });
  await h.start([a]);
  assert.equal(read(old, secret), raw);
  const alternate = 'memory/private_' + digest('user_salary_73000.md\0' + '123\0' + digest(raw)).slice(0, 32) + '.md';
  put(old, alternate, 'another file');
  await host().start([a]);
  assert.equal(read(old, secret), raw);
  assert.equal(read(old, alternate), 'another file');
});

for (const edit of [false, true]) {
  test('finishes a public-to-private change after interruption, edit=' + edit, async t => {
    const { host, old, dir } = fixture(t);
    const h = host({ checkpoint(stage) { if (stage === 'privateWritten') throw new Error('interrupted'); } });
    await h.start([a]);
    const original = read(dir(a), note);
    const data = (edit ? memory('updated') : original).replace('private: false', 'private: true');
    await assert.rejects(h.makePrivate({
      workspacePath: a, filename: 'note.md', originalHash: digest(original), replacement: data,
    }), /interrupted/);
    const intents = () => fs.readdirSync(dir(a)).filter(file => file.startsWith('.abu-privatizing-'));
    assert.equal(intents().length, 1);
    assert.doesNotMatch(read(dir(a), intents()[0]), /note\.md|saved|updated/);
    const next = host();
    await next.start([a]);
    assert.deepEqual(intents(), []);
    const name = 'private_' + digest('note.md').slice(0, 32) + '.md';
    assert.deepEqual(fs.readdirSync(path.join(dir(a), 'memory')).sort(), ['MEMORY.md', name]);
    assert.equal(read(dir(a), 'memory/' + name), data.replace(/name: (saved|updated)/, 'name: Private memory')
      .replace('private: true', 'private: true\ndescription: Private details available on explicit request.'));
    assert.doesNotMatch(read(dir(a), index), /note.md/);
    await next.delete({ workspacePath: a, target: 'memory/' + name });
    assert.equal(has(old, note), false);
  });
}

test('startup awaits private filenames and copies each known folder once with timestamps and modes', async t => {
  const { host, old, dir } = fixture(t);
  const before = hashes(old);
  let calls = 0;
  let renamed = false;
  const copies = [];
  const h = host({
    preparePrivateNames: async () => {
      calls++;
      await Promise.resolve();
      renamed = true;
    },
    checkpoint(stage, file) {
      if (stage === 'copied') assert.equal(renamed, true);
      if (stage === 'recorded') copies.push(path.basename(file));
    },
  });
  await Promise.all([h.start([a, b]), h.prepare(a), h.prepare(a)]);
  assert.equal(calls, 1);
  assert.deepEqual(copies, [a, b].map(ws => '.migrating-' + projectKey(ws)));
  for (const ws of [a, b]) {
    for (const [file, digest] of Object.entries(before)) {
      if (file !== path.normalize(index)) assert.equal(hashes(dir(ws))[file], digest);
    }
    assert.match(read(dir(ws), index), /note.md/);
    const stat = fs.statSync(path.join(dir(ws), script));
    assert.equal(stat.mtimeMs, 1234567890000);
    assert.equal(stat.mode & 0o777, fs.statSync(path.join(old, script)).mode & 0o777);
  }
  const snapshot = hashes(dir(a));
  await host().start([a, b]);
  assert.deepEqual(hashes(dir(a)), snapshot);
  assert.deepEqual(hashes(old), before);
});

test('missing or invalid sources stop startup, including a damaged disk index', async t => {
  const { host, home, dir } = fixture(t);
  const h = host();
  await h.start(null);
  await assert.rejects(h.prepare(a));
  put(home, 'conversations/index.json', '{');
  await host().start([a]);
  assert.equal(has(dir(a), manifest), false);
  put(home, 'conversations/index.json', JSON.stringify({ entries: { archived: { workspacePath: a } } }));
  await host().start([]);
  assert.equal(has(dir(a), note), true);
});

test('registration waits for migration, tolerates copy failure and rejects invalid input', async t => {
  const { host, dir } = fixture(t);
  let attempts = 0;
  const h = host({ checkpoint(stage) {
    if (stage === 'copied') {
      attempts++;
      throw new Error('ENOSPC');
    }
  } });
  await h.start([]);
  await h.prepare(a, { register: true });
  assert.equal(attempts, 1);
  assert.equal(has(dir(a), manifest), false);
  await assert.rejects(h.prepare(a));
  await assert.rejects(h.prepare('', { register: true }));
  await assert.rejects(h.prepare(42, { register: true }));
});

test('a failed source only blocks a late folder sharing that source', async t => {
  const { host, dir, projects } = fixture(t);
  const other = '/other/report';
  put(path.join(projects, sanitizePath(other)), note, memory('different'));
  const h = host({ checkpoint(stage, file) {
    if (stage === 'copied' && file.includes(projectKey(a))) throw new Error('ENOSPC');
  } });
  await h.start([a]);
  await h.prepare('/empty');
  await h.prepare(other);
  assert.equal(read(dir(other), note), memory('different'));
  await h.prepare(b, { register: true });
  await assert.rejects(h.prepare(b));
  assert.equal(has(dir(b), manifest), false);
  await assert.rejects(h.delete({ workspacePath: a, target: note }));
  await host().start([b, a]);
  assert.equal(has(dir(a), note), true);
  assert.equal(JSON.parse(read(dir(b), manifest)).source, null);
  assert.equal(has(dir(b), note), false);
  assert.equal(has(dir(b), script), false);
});

for (const mode of ['stores', 'index']) {
  test(`unavailable ${mode} allow completed and empty projects without migrating legacy data`, async t => {
    const { host, home, old, dir } = fixture(t);
    await host().start([a]);
    put(old, note, memory('changed'));
    if (mode === 'index') put(home, 'conversations/index.json', '{');
    const h = host();
    await h.start(mode === 'stores' ? null : [b]);
    await h.prepare(a);
    await h.prepare('/empty');
    assert.equal(read(dir(a), note), memory('saved'));
    assert.equal(JSON.parse(read(dir('/empty'), manifest)).source, null);
    await h.prepare(b, { register: true });
    await assert.rejects(h.prepare(b));
    assert.equal(has(dir(b), manifest), false);
    assert.equal(read(old, note), memory('changed'));
    put(dir(a), 'memory/local.md', memory('new'));
    await assert.rejects(h.delete({ workspacePath: a, target: 'memory/local.md' }), /Project sources unavailable/);
    assert.equal(read(dir(a), 'memory/local.md'), memory('new'));
    assert.equal(read(old, note), memory('changed'));
  });
}

test('a failed source read preserves shared memory until the next startup copies the sibling', async t => {
  const { host, projects, old, dir } = fixture(t);
  await host().start([a]);
  const before = hashes(projects);
  const blocked = host();
  await blocked.start(null);
  await assert.rejects(blocked.delete({ workspacePath: a, target: note }), /Project sources unavailable/);
  assert.deepEqual(hashes(projects), before);

  const next = host();
  await next.start([a, b]);
  assert.equal(read(dir(b), note), memory('saved'));
  await next.delete({ workspacePath: a, target: note });
  assert.equal(has(old, note), false);
  assert.equal(has(dir(a), note), false);
  assert.equal(read(dir(b), note), memory('saved'));
});

test('unavailable sources block skill history writes, skill and draft removal, and memory clearing', async t => {
  const { host, projects } = fixture(t);
  await host().start([a]);
  const before = hashes(projects);
  const h = host();
  await h.start(null);
  await assert.rejects(h.prepare(a, { forDeletion: true }), /Project sources unavailable/);
  for (const target of [skill, script, draft, 'memory']) {
    const trash = target === draft ? 'proposal-123' : undefined;
    await assert.rejects(h.delete({ workspacePath: a, target, trash }), /Project sources unavailable/);
  }
  assert.deepEqual(hashes(projects), before);
});

test('a project with no source can still delete local memories and skills when sources are unavailable', async t => {
  const { host, old, dir } = fixture(t);
  const first = host();
  await first.start([a]);
  await first.prepare(b);
  assert.equal(JSON.parse(read(dir(b), manifest)).source, null);
  put(dir(b), note, memory('local'));
  put(dir(b), script, 'local');
  const before = hashes(old);
  const h = host();
  await h.start(null);
  await h.prepare(b, { forDeletion: true });
  await h.delete({ workspacePath: b, target: note });
  await h.delete({ workspacePath: b, target: skill });
  assert.equal(has(dir(b), note), false);
  assert.equal(has(dir(b), skill), false);
  assert.deepEqual(hashes(old), before);
});

for (const workspacePath of [a, '/empty']) {
  test(`pending deletion in ${workspacePath} resumes only after a successful source read`, async t => {
    const { host, old, projects, dir } = fixture(t);
    const interrupted = host({ checkpoint(stage) { if (stage === 'deleting') throw new Error('interrupt'); } });
    await interrupted.start([workspacePath]);
    if (workspacePath !== a) put(dir(workspacePath), note, memory('local'));
    await assert.rejects(interrupted.delete({ workspacePath, target: note }), /interrupt/);
    assert.deepEqual(JSON.parse(read(dir(workspacePath), manifest)).deleting.targets, [note]);
    const before = hashes(projects);
    const blocked = host();
    await blocked.start(null);
    await blocked.prepare(workspacePath, { register: true });
    assert.deepEqual(hashes(projects), before);

    await host().start([workspacePath, b]);
    assert.equal(read(dir(b), note), memory('saved'));
    assert.equal(has(dir(workspacePath), note), false);
    assert.equal(has(old, note), workspacePath !== a);
    assert.equal(JSON.parse(read(dir(workspacePath), manifest)).deleting, undefined);
  });
}

test('indexes and deletes private memories with a late or legacy flag', async t => {
  const { host, old, dir } = fixture(t);
  for (const flag of ['true', 'YES', '1']) {
    put(old, 'memory/' + flag + '.md', `---\nname: topic\n${'extra: value\n'.repeat(31)}private: ${flag}\n---\nbody`);
  }
  const h = host();
  await h.start([a]);
  for (const flag of ['true', 'YES', '1']) {
    const filename = 'private_' + digest(flag + '.md').slice(0, 32) + '.md';
    assert.ok(read(dir(a), index).includes(`[${filename}](${filename}) 🔒`));
    await h.delete({ workspacePath: a, target: 'memory/' + filename });
    assert.equal(has(old, 'memory/' + filename), false);
  }
});

for (const known of [[], [a]]) {
  test(`concurrent first use, initially known ${known.length}, grants only one legacy copy`, async t => {
    const { host, dir, old } = fixture(t);
    const h = host();
    await h.start(known);
    await Promise.all([h.prepare(a), h.prepare(b), h.prepare('/empty')]);
    assert.equal(has(dir(a), note), true);
    assert.equal(has(dir(b), note), false);
    assert.equal(has(dir(b), script), false);
    assert.equal(has(dir('/empty'), manifest), true);
    put(dir(b), note, memory('local'));
    await h.delete({ workspacePath: b, target: note });
    assert.equal(has(old, note), true);
    await host().start([a, b]);
    assert.equal(has(dir(b), note), false);
  });
}

test('preexisting files merge without overwriting conflicts, recording the old memory path', async t => {
  const { host, dir } = fixture(t);
  put(dir(a), note, memory('local'));
  put(dir(a), script, 'local');
  await host().start([a]);
  const files = JSON.parse(read(dir(a), manifest)).files;
  const renamed = files.find(file => file.sourcePath === note);
  assert.equal(read(dir(a), renamed.path), memory('saved'));
  assert.equal(read(dir(a), note), memory('local'));
  assert.equal(read(dir(a), script), 'local');
  assert.equal(has(dir(a), draft + '/SKILL.md'), true);
});

test('a previous assignment survives removal of the folder from all stores', async t => {
  const { host, dir } = fixture(t);
  await host().start([a]);
  const next = host();
  await next.start([]);
  await next.prepare(b);
  assert.equal(has(dir(b), note), false);
  assert.equal(has(dir(b), script), false);
  assert.equal(JSON.parse(read(dir(b), manifest)).source, null);
});

test('ignores links in the source and refuses to write through destination links', async t => {
  const { host, dir, home, old } = fixture(t);
  fs.symlinkSync(home, path.join(old, skill, 'link'), 'junction');
  fs.mkdirSync(dir(b));
  fs.symlinkSync(home, path.join(dir(b), 'memory'), 'junction');
  await host().start([a, b]);
  assert.equal(has(dir(a), skill + '/link'), false);
  assert.equal(has(dir(a), note), true);
  assert.equal(has(home, 'note.md'), false);
  assert.equal(has(dir(b), manifest), false);
});

for (const point of ['copied', 'verified', 'recorded']) {
  test(`interrupted at ${point} leaves no partial project and retries on startup`, async t => {
    const { host, dir, projects } = fixture(t);
    const h = host({ checkpoint(stage) { if (stage === point) throw new Error('ENOSPC'); } });
    await h.start([a]);
    await assert.rejects(h.prepare(a));
    assert.equal(fs.existsSync(dir(a)), false);
    await assert.rejects(h.prepare(a, { inspect: true }));
    await host().start([a]);
    assert.equal(has(dir(a), note), true);
    assert.equal(has(dir(a), script), true);
    assert.equal(has(projects, '.migrating-' + projectKey(a)), false);
  });
}

test('verification rejects damaged copies and deletion waits for all siblings', async t => {
  const { host, dir, projects, old } = fixture(t);
  let damage = true;
  const h = host({ checkpoint(stage, file) {
    if (damage && stage === 'copied' && file.includes(projectKey(b))) fs.writeFileSync(file, 'damaged');
  } });
  await h.start([a, b]);
  assert.equal(has(dir(b), manifest), false);
  await assert.rejects(h.prepare(a, { forDeletion: true }));
  await assert.rejects(h.delete({ workspacePath: a, target: note }));
  assert.equal(has(old, note), true);
  assert.equal(has(dir(a), note), true);
  damage = false;
  await h.delete({ workspacePath: a, target: note });
  assert.equal(has(projects, '.migrating-' + projectKey(b)), false);
  assert.equal(has(dir(b), note), true);
  assert.equal(has(old, note), false);
});

for (const point of ['deleting', 'legacyDeleted', 'done']) {
  test(`deletion at ${point} preserves siblings and updates both indexes`, async t => {
    const { host, dir, old } = fixture(t);
    const h = host({ checkpoint(stage) { if (stage === point) throw new Error('interrupt'); } });
    await h.start([a, b]);
    put(dir(a), note, memory('edited'));
    const deletion = h.delete({ workspacePath: a, target: note });
    if (point === 'done') await deletion;
    else await assert.rejects(deletion);
    await host().start([a, b]);
    for (const root of [dir(a), old]) {
      assert.equal(has(root, note), false);
      assert.doesNotMatch(read(root, index), /note.md/);
    }
    assert.equal(read(dir(b), note), memory('saved'));
    assert.equal(JSON.parse(read(dir(a), manifest)).deleting, undefined);
  });
}

test('project clear leaves later additions in both the project and legacy source', async t => {
  const { host, dir, old } = fixture(t);
  put(old, 'memory/later.md', memory('later'));
  const h = host();
  await h.start([a]);
  const confirmed = await h.memory('memory_snapshot', { workspacePath: a });
  const onlyNote = confirmed.filter(item => item.filename === 'note.md');
  assert.equal(await h.delete({ workspacePath: a, target: 'memory', confirmed: onlyNote }), 1);
  for (const root of [dir(a), old]) {
    assert.equal(has(root, note), false);
    assert.equal(read(root, 'memory/later.md'), memory('later'));
    assert.match(read(root, index), /later\.md/);
  }
});

test('project clear refuses a stale confirmation before changing the legacy directory', async t => {
  const { host, dir, old } = fixture(t);
  const h = host();
  await h.start([a]);
  await assert.rejects(h.delete({ workspacePath: a, target: 'memory',
    confirmed: [{ filename: 'note.md', identity: 'changed', digest: digest(memory('saved')) }] }));
  assert.equal(read(dir(a), note), memory('saved'));
  assert.equal(read(old, note), memory('saved'));
});

test('clear preserves a legacy edit as a new file and never removes another copy', async t => {
  const { host, dir, old } = fixture(t);
  put(old, 'memory/second.md', memory('second'));
  const h = host();
  await h.start([a, b]);
  put(old, note, memory('edited'));
  const confirmed = await h.memory('memory_snapshot', { workspacePath: a });
  assert.equal(await h.delete({ workspacePath: a, target: 'memory', confirmed }), 2);
  assert.equal(has(dir(a), note), false);
  assert.equal(has(old, 'memory/second.md'), false);
  assert.equal(read(old, note), memory('edited'));
  assert.match(read(dir(a), index), /edited/);
  assert.equal(has(dir(b), 'memory/second.md'), true);
  const snapshot = hashes(dir(a));
  await host().start([a]);
  assert.deepEqual(hashes(dir(a)), snapshot);
});

for (const target of [skill, script, draft]) {
  for (const changed of [true, false]) {
    test(`remove ${target} with legacy change=${changed}`, async t => {
      const { host, dir, old } = fixture(t);
      const h = host();
      await h.start([a]);
      if (changed) put(old, target === draft ? draft + '/SKILL.md' : script, 'edited');
      const trash = target === draft ? 'proposal-123' : undefined;
      await h.delete({ workspacePath: a, target, trash });
      assert.equal(has(old, target), changed);
      assert.equal(has(dir(a), target), false);
      if (trash) assert.equal(has(dir(a), 'skills/drafts/.trash/' + trash + '/SKILL.md'), true);
      await host().start([a]);
      assert.equal(has(dir(a), target), false);
    });
  }
}

test('compares changes across versions by file for memories and whole folder for skills', async t => {
  const { host, dir, old } = fixture(t);
  put(old, 'memory/gone.md', memory('gone'));
  put(old, 'memory/both.md', memory('before'));
  await host().start([a]);
  put(old, note, memory('changed'));
  put(old, 'memory/new.md', memory('new'));
  fs.unlinkSync(path.join(old, 'memory/gone.md'));
  put(old, 'memory/both.md', memory('legacy'));
  put(dir(a), 'memory/both.md', memory('local'));
  put(old, script, 'edited');
  put(old, draft + '/SKILL.md', 'conflict');
  put(dir(a), draft + '/.draft.json', 'local');
  await host().start([a]);
  assert.equal(read(dir(a), note), memory('changed'));
  assert.equal(has(dir(a), 'memory/gone.md'), true);
  assert.equal(has(dir(a), 'memory/new.md'), true);
  assert.equal(read(dir(a), 'memory/both.md'), memory('local'));
  assert.match(read(dir(a), index), /legacy/);
  assert.equal(read(dir(a), script), 'edited');
  assert.equal(read(dir(a), draft + '/SKILL.md'), 'draft');
  const snapshot = hashes(dir(a));
  await host().start([a]);
  assert.deepEqual(hashes(dir(a)), snapshot);
});

test('invalid memory and unsafe paths never enter a deletion record', async t => {
  const { host, dir, old } = fixture(t);
  const h = host();
  await h.start([a]);
  put(dir(a), note, '---\nprivate: yes\n---');
  for (const target of [note, 'memory/../.abu-project.json', 'skills/..', 'memory/MEMORY.md', 'skills/drafts']) {
    await assert.rejects(h.delete({ workspacePath: a, target }));
  }
  assert.equal(has(old, note), true);
  assert.equal(JSON.parse(read(dir(a), manifest)).deleting, undefined);
});

test('missing local memory cannot delete the original', async t => {
  const { host, dir, old } = fixture(t);
  const h = host();
  await h.start([a]);
  fs.unlinkSync(path.join(dir(a), note));
  assert.equal(await h.delete({ workspacePath: a, target: note }), 0);
  assert.equal(has(old, note), true);
  await host().start([a]);
  assert.equal(has(dir(a), note), false);
});

test('a local-only deletion leaves every legacy file intact, including the index', async t => {
  const { host, dir, old } = fixture(t);
  const h = host();
  await h.start([a]);
  const before = hashes(old);
  put(dir(a), 'memory/local.md', memory('local'));
  await h.delete({ workspacePath: a, target: 'memory/local.md' });
  assert.deepEqual(hashes(old), before);
});

test('a supporting-file request cannot remove a directory', async t => {
  const { host, dir, old } = fixture(t);
  const folder = skill + '/scripts/extra';
  put(old, folder + '/data', 'nested');
  const h = host();
  await h.start([a]);
  await assert.rejects(h.delete({ workspacePath: a, target: folder }));
  assert.equal(has(old, folder + '/data'), true);
  assert.equal(has(dir(a), folder + '/data'), true);
});

test('a changed legacy memory survives an interruption during deletion exactly once', async t => {
  const { host, dir, old } = fixture(t);
  const h = host({ checkpoint(stage) { if (stage === 'legacyDeleted') throw new Error('interrupt'); } });
  await h.start([a]);
  put(old, note, memory('legacy edit'));
  await assert.rejects(h.delete({ workspacePath: a, target: note }));
  await host().start([a]);
  await host().start([a]);
  const files = JSON.parse(read(dir(a), manifest)).files.filter(file => file.sourcePath === note);
  assert.equal(files.length, 1);
  assert.equal(read(dir(a), files[0].path), memory('legacy edit'));
  assert.equal(has(dir(a), note), false);
  assert.equal(read(old, note), memory('legacy edit'));
});

test('aliases of a known folder use the spelling with an existing source', async t => {
  const { host, dir } = fixture(t);
  await host().start([a, a + '/']);
  assert.equal(has(dir(a), note), true);
});

test('keeps two conflicting originals with equal contents independently deletable', async t => {
  const { host, dir, old } = fixture(t);
  const second = 'memory/second.md';
  put(old, second, memory('saved'));
  for (const file of [note, second]) put(dir(a), file, memory('local'));
  const h = host();
  await h.start([a]);
  const files = JSON.parse(read(dir(a), manifest)).files;
  const target = files.find(file => file.sourcePath === note).path;
  const other = files.find(file => file.sourcePath === second).path;
  assert.notEqual(target, other);
  await h.delete({ workspacePath: a, target });
  assert.equal(has(old, note), false);
  assert.equal(has(old, second), true);
  assert.equal(has(dir(a), other), true);
});

test('a linked legacy root is skipped on initial and subsequent launches', async t => {
  const { host, dir, old } = fixture(t);
  await host().start([a]);
  fs.renameSync(old, old + '-outside');
  fs.symlinkSync(old + '-outside', old, 'junction');
  const h = host();
  await h.start([a, b]);
  await h.prepare(a);
  assert.equal(has(dir(b), note), false);
  await h.delete({ workspacePath: a, target: note });
  assert.equal(has(old + '-outside', note), true);
});

test('a write failure during a merge leaves no temporary skill files on retry', async t => {
  const { host, dir } = fixture(t);
  put(dir(a), note, memory('local'));
  const h = host({ checkpoint(stage, file) {
    if (stage === 'copied' && file.includes('skills')) throw new Error('ENOSPC');
  } });
  await h.start([a]);
  assert.equal(has(dir(a), manifest), false);
  await host().start([a]);
  assert.equal(has(dir(a), script), true);
  assert.equal(Object.keys(hashes(dir(a))).some(file => file.includes('.abu-copy-')), false);
});

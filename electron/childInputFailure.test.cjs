'use strict';

// A child can close its input and keep running. A write to it then fails later,
// on the stream, where neither the `writable` check nor a try/catch around the
// write sees it. Without a listener that failure is an uncaught exception of the
// main process. The children here are real processes that close their input.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');

const SETTLE_MS = 10_000;

async function until(check, what) {
  const deadline = Date.now() + SETTLE_MS;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting until ${what}`);
    await delay(20);
  }
}

function scratch(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'abu-child-input-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

// Windows reports no failure for a write to a pipe whose reader closed it; the
// heartbeat ends such a sidecar, as the next test shows.
test('a sidecar that closed its input is replaced and its pending requests fail', { skip: process.platform === 'win32' }, async (t) => {
  const { SidecarSupervisor } = require('./sidecarSupervisor.cjs');
  const directory = scratch(t);
  const starts = path.join(directory, 'starts');
  const sidecarPath = path.join(directory, 'sidecar.cjs');
  // The first process closes its input; the ones after it answer every request.
  fs.writeFileSync(sidecarPath, `
    const fs = require('node:fs');
    const first = !fs.existsSync(${JSON.stringify(starts)});
    if (first) fs.closeSync(0);
    fs.appendFileSync(${JSON.stringify(starts)}, process.pid + '\\n');
    if (first) setInterval(() => {}, 1000);
    else require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: JSON.parse(line).id, result: 'answered' }) + '\\n');
    });
  `);
  const supervisor = new SidecarSupervisor({ sidecarPath, electronPath: process.execPath });
  t.after(() => supervisor.stop());
  supervisor.start();
  await until(() => fs.existsSync(starts), 'the sidecar has closed its input');
  const pid = supervisor.getSidecarPid();
  // No timeout of its own: only the end of the process can settle it.
  await assert.rejects(supervisor.request('ping', undefined, 0), /Sidecar process closed/);
  await until(() => {
    const current = supervisor.getSidecarPid();
    return current !== null && current !== pid;
  }, 'another sidecar runs');
  assert.equal(await supervisor.request('ping'), 'answered');
});

test('a sidecar that answers no heartbeat is replaced and its pending requests fail', { timeout: 30_000 }, async (t) => {
  const { SidecarSupervisor } = require('./sidecarSupervisor.cjs');
  const directory = scratch(t);
  const starts = path.join(directory, 'starts');
  const sidecarPath = path.join(directory, 'sidecar.cjs');
  // The first process reads nothing; the ones after it answer every request.
  fs.writeFileSync(sidecarPath, `
    const fs = require('node:fs');
    const first = !fs.existsSync(${JSON.stringify(starts)});
    fs.appendFileSync(${JSON.stringify(starts)}, process.pid + '\\n');
    if (first) setInterval(() => {}, 1000);
    else require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: JSON.parse(line).id, result: 'answered' }) + '\\n');
    });
  `);
  const supervisor = new SidecarSupervisor({ sidecarPath, electronPath: process.execPath });
  t.after(() => supervisor.stop());
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  supervisor.start();
  const turn = () => new Promise(setImmediate);
  while (!fs.existsSync(starts)) await turn();
  const pid = supervisor.getSidecarPid();
  // No timeout of its own: only the end of the process can settle it.
  const pending = assert.rejects(supervisor.request('ping', undefined, 0), /Sidecar process closed/);
  while (supervisor.getSidecarPid() === null || supervisor.getSidecarPid() === pid) {
    t.mock.timers.tick(500);
    await turn();
  }
  await pending;
  assert.equal(await supervisor.request('ping'), 'answered');
});

test('a native helper that closed its input is stopped and its pending calls fail', { skip: process.platform === 'win32' }, async (t) => {
  const directory = scratch(t);
  const started = path.join(directory, 'started');
  const helperDirectory = path.join(directory, 'native-helper');
  fs.mkdirSync(helperDirectory);
  fs.writeFileSync(
    path.join(helperDirectory, 'native-helper'),
    `#!/bin/sh\nexec 0<&-\necho $$ > '${started}.part'\nmv '${started}.part' '${started}'\nexec sleep 60\n`,
    { mode: 0o755 },
  );

  const electronId = require.resolve('electron');
  const managerId = require.resolve('./nativeHelperManager.cjs');
  const previousElectron = require.cache[electronId];
  const previousResources = Object.getOwnPropertyDescriptor(process, 'resourcesPath');
  delete require.cache[managerId];
  require.cache[electronId] = { id: electronId, filename: electronId, loaded: true, exports: { app: { isPackaged: true } } };
  Object.defineProperty(process, 'resourcesPath', { value: directory, configurable: true });
  t.after(() => {
    if (previousElectron) require.cache[electronId] = previousElectron;
    else delete require.cache[electronId];
    if (previousResources) Object.defineProperty(process, 'resourcesPath', previousResources);
    else delete process.resourcesPath;
    delete require.cache[managerId];
  });
  const { callHelper, killNativeHelper, getNativeHelperGeneration } = require('./nativeHelperManager.cjs');
  t.after(() => killNativeHelper());

  // The first call starts the helper; it may be written before the helper closes its input.
  const first = assert.rejects(callHelper('ping', {}), /native-helper exited \(stdin: /);
  await until(() => fs.existsSync(started), 'the helper has closed its input');
  const pid = Number(fs.readFileSync(started, 'utf8'));
  const generation = getNativeHelperGeneration();
  await assert.rejects(callHelper('ping', {}), /native-helper exited \(stdin: /);
  await first;
  assert.equal(getNativeHelperGeneration(), generation + 1);
  await until(() => {
    try {
      process.kill(pid, 0);
      return false;
    } catch (error) {
      assert.equal(error.code, 'ESRCH');
      return true;
    }
  }, 'the helper process is gone');
});

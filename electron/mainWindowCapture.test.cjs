'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createMainWindowCapture, CAPTURE_PROTECTION_SETTLE_MS } = require('./mainWindowCapture.cjs');

function fakeWindow(handle = 0x2an) {
  const buffer = Buffer.alloc(8);
  buffer.writeBigUInt64LE(handle);
  const win = {
    destroyed: false,
    protectedFromCapture: false,
    changes: [],
    isDestroyed: () => win.destroyed,
    getNativeWindowHandle: () => buffer,
    setContentProtection(enabled) {
      assert.equal(win.destroyed, false, 'a destroyed window must not be touched');
      win.protectedFromCapture = enabled;
      win.changes.push(enabled);
    },
  };
  return win;
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function harness({ platform = 'win32', capability = async () => false, settle = async () => {} } = {}) {
  const warnings = [];
  const capture = createMainWindowCapture({
    platform,
    readExclusionCapability: capability,
    settle,
    warn: (...args) => warnings.push(args),
  });
  return { capture, warnings };
}

test('checking the capability leaves the window visible to ordinary screenshots', async () => {
  for (const capability of [
    async () => true,
    async () => false,
    async () => { throw new Error('capture device failed'); },
  ]) {
    const { capture } = harness({ capability });
    const win = fakeWindow();
    await capture.prepare(win);
    assert.deepEqual(win.changes, []);
  }
});

test('a supported system excludes the window from the capture session and never protects it', async () => {
  const { capture } = harness({ capability: async () => true });
  const win = fakeWindow(0x1234n);
  await capture.prepare(win);
  const args = await capture.run(win, async (extra) => extra);
  assert.deepEqual(args, { excludedMainWindow: '0x1234' });
  assert.deepEqual(win.changes, []);
});

test('an unsupported system protects the window, waits, captures a fresh frame, then restores it', async () => {
  const steps = [];
  const win = fakeWindow();
  const { capture } = harness({
    settle: async (ms) => { steps.push(['settle', ms, win.protectedFromCapture]); },
  });
  await capture.prepare(win);
  const result = await capture.run(win, async (extra) => {
    steps.push(['capture', extra, win.protectedFromCapture]);
    return 'image';
  });
  assert.equal(result, 'image');
  assert.deepEqual(steps, [
    ['settle', CAPTURE_PROTECTION_SETTLE_MS, true],
    ['capture', { freshFrame: true }, true],
  ]);
  assert.deepEqual(win.changes, [true, false]);
});

test('a failed capability check is reported and uses per-capture protection', async () => {
  const failure = new Error('capture device failed');
  const { capture, warnings } = harness({ capability: async () => { throw failure; } });
  const win = fakeWindow();
  await capture.prepare(win);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].at(-1), failure);
  assert.deepEqual(await capture.run(win, async (extra) => extra), { freshFrame: true });
  assert.deepEqual(win.changes, [true, false]);
});

test('a failed capture restores the window and keeps its error', async () => {
  const { capture } = harness();
  const win = fakeWindow();
  const failure = new Error('capture frame wait timed out');
  await assert.rejects(capture.run(win, async () => { throw failure; }), (error) => error === failure);
  assert.deepEqual(win.changes, [true, false]);
});

test('overlapping captures keep the window protected until the last one finishes', async () => {
  const { capture } = harness();
  const win = fakeWindow();
  const first = deferred();
  const second = deferred();
  const firstRun = capture.run(win, () => first.promise);
  const secondRun = capture.run(win, () => second.promise);
  first.resolve('first');
  assert.equal(await firstRun, 'first');
  assert.equal(win.protectedFromCapture, true);
  second.reject(new Error('stopped'));
  await assert.rejects(secondRun, /stopped/);
  assert.deepEqual(win.changes, [true, false]);
});

test('a window closed during a capture is left alone and its replacement starts clean', async () => {
  const { capture } = harness();
  const closed = fakeWindow();
  const pending = deferred();
  const run = capture.run(closed, () => pending.promise);
  closed.destroyed = true;
  const replacement = fakeWindow();
  await capture.run(replacement, async () => 'image');
  pending.resolve('image');
  await run;
  assert.deepEqual(closed.changes, [true]);
  assert.deepEqual(replacement.changes, [true, false]);
});

test('a capability confirmed for one window does not carry over to its replacement', async () => {
  let supported = true;
  const { capture } = harness({ capability: async () => supported });
  await capture.prepare(fakeWindow());
  supported = false;
  const replacement = fakeWindow();
  await capture.prepare(replacement);
  assert.deepEqual(await capture.run(replacement, async (extra) => extra), { freshFrame: true });
});

test('other platforms and a missing window capture without any change', async () => {
  const mac = harness({ platform: 'darwin', capability: async () => assert.fail('must not be read') });
  const win = fakeWindow();
  await mac.capture.prepare(win);
  assert.deepEqual(await mac.capture.run(win, async (extra) => extra), {});
  assert.deepEqual(win.changes, []);
  assert.deepEqual(await harness().capture.run(null, async (extra) => extra), {});
});

'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { test } = require('node:test');
const { pathToFileURL } = require('node:url');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const vm = require('node:vm');

test('cloud identity survives generic secret operations and forgetting a server', async (t) => {
  fs.mkdirSync(path.join(process.cwd(), '.agent'), { recursive: true });
  const dir = fs.mkdtempSync(path.join(process.cwd(), '.agent/cloud-key-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let readable = true;
  const safeStorage = {
    isEncryptionAvailable: () => true,
    encryptString: (value) => Buffer.from(value),
    decryptString: (value) => {
      if (!readable) throw new Error('Keychain locked');
      return value.toString();
    },
  };
  const exports = {};
  const scopedRequire = (name) => {
    if (name === 'electron') return { safeStorage };
    if (name === './appEnv.cjs') return { abuAppDataDir: () => dir };
    return require(name);
  };
  const mod = { exports };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'secretStore.cjs'), 'utf8'), { module: mod, require: scopedRequire, Buffer, console });
  const { initSecretStore, secretDispatch, deviceSecrets } = mod.exports;
  initSecretStore({ isPackaged: true });
  const { createCloudHost } = require('./cloud/linkHost.cjs');
  const native = {
    generateSecretKey: () => Buffer.alloc(32, 1),
    LinkEndpoint: { bind: async () => ({ endpointId: 'public', close: async () => {} }) },
  };
  const host = createCloudHost({ native, secrets: deviceSecrets, dataDir: dir });
  fs.writeFileSync(path.join(dir, 'server.json'), JSON.stringify({
    deviceId: 'desktop', serverId: 'office', serverName: 'Office', serverEndpointId: 'registered',
  }));
  for (const action of ['link.open', 'bulk.download', 'bulk.upload', 'takeover.open', 'deviceSkills.list', 'deviceSkills.upload']) {
    await assert.rejects(host.dispatch(action, { serverId: 'office', serverEndpointId: 'other' }), /paired server/i);
    await assert.rejects(host.dispatch(action, { serverId: 'office', ownAddress: 'other' }), /paired server/i);
  }
  const upload = { kind: 'upload', transferId: 'skill-1', offset: 0 };
  for (const header of [{ ...upload, kind: 'download' }, { ...upload, transferId: 'x'.repeat(1025) }]) {
    await assert.rejects(host.dispatch('deviceSkills.upload', { serverId: 'office', sha256: 'a'.repeat(64), header }), /Invalid skill upload/);
  }
  await host.dispatch('device.describe');
  const { assertAllowed } = require('./fsHost.cjs');
  assert.throws(() => assertAllowed(path.join(dir, 'cloud', 'device.key')), /private/);
  assert.throws(() => assertAllowed(path.join(dir, 'cloud', 'server.json')), /private/);
  assert.throws(() => assertAllowed(dir, { remove: true }), /private/);
  const key = 'cloud:deviceKey';
  const original = deviceSecrets.get(key);
  for (const command of ['secret_get', 'secret_set', 'secret_delete']) {
    assert.throws(() => secretDispatch(command, { key, value: 'other' }), /private/);
  }
  secretDispatch('secret_clear_all');
  await host.dispatch('server.forget');
  assert.equal(deviceSecrets.get(key), original);
  readable = false;
  await assert.rejects(host.dispatch('device.describe'), /Keychain locked/);
  readable = true;
  assert.equal(deviceSecrets.get(key), original);
});

const {
  registerPrivilegedWebContents,
  assertTrustedIpcSender,
  assertTrustedMainIpcSender,
  isTrustedMainWindowPage,
  validateInvokePayload,
  assertResourceOwner,
  canonicalFilePage,
  isWindowsAbsolutePath,
} = require('./securityBoundary.cjs');

test('cloud startup and server lookup work without loading native networking', async () => {
  const { createCloudHost } = require('./cloud/linkHost.cjs');
  const host = createCloudHost({
    get native() { throw new Error('unexpected native load'); },
    dataDir: path.join(__dirname, 'unused-cloud-test-dir'),
  });
  assert.equal(await host.dispatch('server.get'), null);
  await assert.rejects(host.dispatch('link.open', { serverId: 'unknown' }), /paired server/i);
  await assert.rejects(host.dispatch('bulk.download', { serverId: 'unknown' }), /paired server/i);
  await assert.rejects(host.dispatch('bulk.upload', { serverId: 'unknown', path: 'memory/note.md' }), /paired server/i);
  await assert.rejects(host.dispatch('takeover.open', { serverId: 'unknown' }), /paired server/i);
  await assert.rejects(host.dispatch('deviceSkills.list', { serverId: 'unknown', skills: [] }), /paired server/i);
  await assert.rejects(host.dispatch('pair.register', { code: 'a'.repeat(256), ownAddress: null }), /pairing code/i);
  await assert.rejects(host.dispatch('link.send', { linkId: 1, line: 'not json\n' }), /Invalid JSON/);
  await assert.rejects(host.dispatch('link.send', { linkId: 1, line: '{"jsonrpc":"2.0","id":1,"result":"unexpected"}\n' }), /control request/i);
  for (const action of ['server.save', 'pair.write', 'pair.read', 'pair.unseal']) {
    await assert.rejects(host.dispatch(action), /unsupported action/);
  }
  await host.dispose();
});

test('preload sends success, refusal and approval replies through the cloud host', async t => {
  const { createCloudHost, cloudReply } = require('./cloud/linkHost.cjs');
  const { createInterruptions } = require('./cloud/interruptions.cjs');
  const dir = fs.mkdtempSync(path.join(process.cwd(), '.agent/cloud-control-'));
  const dataDir = path.join(dir, 'cloud');
  const interruptions = createInterruptions(dataDir);
  interruptions.mark([{ conversationId: 'notes', state: 'running' }]);
  fs.writeFileSync(path.join(dataDir, 'server.json'), JSON.stringify({
    deviceId: 'desktop', serverId: 'office', serverName: 'Office', serverEndpointId: 'registered',
  }));
  const sent = [];
  const stream = { write: async bytes => sent.push(bytes.toString()), finish: async () => {} };
  const connection = { openBi: async () => stream, close: () => {} };
  const native = { LinkEndpoint: { bind: async () => ({ connect: async () => connection, close: async () => {} }) } };
  const host = createCloudHost({ dataDir, interruptions, native, secrets: { get: () => Buffer.alloc(32).toString('base64') },
    onConversationChanged() {} });
  t.after(async () => { await host.dispose(); fs.rmSync(dir, { recursive: true, force: true }); });
  const bridge = loadShellBridgeWithArgv([], (channel, payload) => {
    assert.equal(channel, 'abu:cloud');
    return cloudReply(host, payload);
  });
  const { value: linkId } = await bridge.cloud('link.open', { serverId: 'office' });
  const replies = [
    { result: { ok: true } }, { error: { code: -32602, message: 'Denied' } },
    { result: { approvalRequired: { toolName: 'read_device_file', summary: 'Read?' } } },
  ].map((reply, i) => JSON.stringify({ jsonrpc: '2.0', id: 'device-' + (i + 1), ...reply }) + '\n');
  for (const line of replies) assert.equal((await bridge.cloud('link.send', { linkId, line })).ok, true);
  assert.deepEqual(sent, replies);
  assert.deepEqual(await bridge.cloud('mirror.watch', { serverId: 'office' }), { ok: true, value: null });
  assert.deepEqual((await bridge.cloud('interruptions.list')).value, ['notes']);
  assert.equal((await bridge.cloud('interruptions.dismiss', { conversationId: 'notes' })).ok, true);
  assert.deepEqual((await bridge.cloud('interruptions.list')).value, []);
  const step = { serverId: 'office', deviceId: 'desktop', conversationId: 'notes', toolUseId: 'step-1',
    argsSha256: '0'.repeat(64), tool: 'read_device_file' };
  assert.deepEqual(await bridge.cloud('localStep.lookup', step), { ok: true, value: null });
  assert.equal((await bridge.cloud('localStep.begin', step)).ok, true);
  assert.equal((await bridge.cloud('localStep.complete', { ...step, reply: { result: 'note' } })).ok, true);
  const reopened = createCloudHost({ dataDir });
  try {
    assert.deepEqual(await reopened.dispatch('localStep.lookup', step), { result: 'note' });
  } finally { await reopened.dispose(); }
});

test('a failed control stream propagates its own error without waiting for the connection', async () => {
  const { createLinkHost } = require('./cloud/linkHost.cjs');
  const failure = new Error('Stream reset');
  const connection = {
    openBi: async () => ({ read: async () => { throw failure; } }),
    closed: () => { throw new Error('unexpected connection wait'); },
    close: () => {},
  };
  const host = createLinkHost({ LinkEndpoint: { bind: async () => ({ connect: async () => connection, close: async () => {} }) } },
    { deviceSeed: () => Buffer.alloc(32) });
  const id = await host.open({ deviceId: 'test', serverId: 'test', serverName: 'test', serverEndpointId: 'test' });
  await assert.rejects(host.read(id), failure);
  await host.closeAll();
});

test('the desktop validates the screen header before reading or allocating its JPEG', async () => {
  const { createLinkHost } = require('./cloud/linkHost.cjs');
  const frame = { frameId: 1, size: 2, width: 10, height: 10, url: 'https://shop.example/', focusOrigin: null };
  const chunks = [];
  const stream = { write: async () => {}, read: async () => chunks.shift() ?? null };
  const connection = { openBi: async () => stream, close() {} };
  const host = createLinkHost({ LinkEndpoint: { bind: async () => ({ connect: async () => connection, close() {} }) } },
    { deviceSeed: () => Buffer.alloc(32) });
  const server = { deviceId: 'desktop', serverId: 'server', serverName: 'Office', serverEndpointId: 'paired' };
  const header = { transferId: 'screen', kind: 'screencast', offset: 0 };
  chunks.push(Buffer.from(JSON.stringify({ ...frame, size: 12 * 2 ** 20 + 1 }) + '\n'), Buffer.from([1]));
  await assert.rejects(host.screencast(server, header).next(), /size/);
  assert.equal(chunks.length, 1);
  chunks.length = 0;
  chunks.push(Buffer.from(JSON.stringify(frame)), Buffer.from([10, 1]), Buffer.from([2]));
  const cast = host.screencast(server, header);
  assert.deepEqual(await cast.next(), { done: false, value: { header: frame, jpeg: Buffer.from([1, 2]) } });
  assert.equal((await cast.next()).done, true);
});

test('a connection the server closes before the control stream opens reports its close code', async () => {
  const { createLinkHost } = require('./cloud/linkHost.cjs');
  let endpointClosed = false;
  const connection = {
    openBi: async () => { throw new Error('connection lost'); },
    closed: async () => ({ code: 4001, reason: 'not paired' }),
    close: () => {},
  };
  const host = createLinkHost({ LinkEndpoint: { bind: async () => ({ connect: async () => connection, close: async () => { endpointClosed = true; } }) } },
    { deviceSeed: () => Buffer.alloc(32) });
  const id = await host.open({ deviceId: 'test', serverId: 'test', serverName: 'test', serverEndpointId: 'test' });
  await assert.rejects(host.send(id, '{}\n'), { code: 'closed' });
  assert.deepEqual(await host.read(id), { closeCode: 4001 });
  assert.equal(endpointClosed, true);
});

class FakeWebContents extends EventEmitter {
  constructor(url) {
    super();
    this._url = url;
    this.mainFrame = { url };
    this.destroyed = false;
    this.windowOpenHandler = null;
  }

  getURL() {
    return this._url;
  }

  isDestroyed() {
    return this.destroyed;
  }

  setWindowOpenHandler(handler) {
    this.windowOpenHandler = handler;
  }
}

function preventableEvent() {
  return {
    defaultPrevented: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
  };
}

function fileUrl(name) {
  return pathToFileURL(path.join(os.tmpdir(), 'abu-security-boundary-tests', name)).href;
}

function trustedEvent(webContents, url = webContents.mainFrame.url) {
  webContents.mainFrame.url = url;
  return { sender: webContents, senderFrame: webContents.mainFrame };
}

function trustedRecord(label = 'main') {
  const page = fileUrl(`${label}.html`);
  const wc = new FakeWebContents(page);
  return registerPrivilegedWebContents(wc, page, { label });
}

test('unregistered privileged IPC sender is blocked', () => {
  const wc = new FakeWebContents(fileUrl('main.html'));
  assert.throws(
    () => assertTrustedIpcSender(trustedEvent(wc)),
    /unregistered IPC sender/
  );
});

test('registered main-frame sender on exact file page is accepted, ignoring query and hash', () => {
  const page = fileUrl('main.html');
  const wc = new FakeWebContents(`${page}?boot=1#top`);
  registerPrivilegedWebContents(wc, page);

  assert.doesNotThrow(() => assertTrustedIpcSender(trustedEvent(wc, `${page}?next=2#other`)));
});

test('main-only direct IPC accepts main and rejects other privileged windows', () => {
  const mainPage = fileUrl('main.html');
  const main = new FakeWebContents(mainPage);
  registerPrivilegedWebContents(main, mainPage, { label: 'main' });

  const petPage = fileUrl('pet.html');
  const pet = new FakeWebContents(petPage);
  registerPrivilegedWebContents(pet, petPage, { label: 'pet' });

  assert.doesNotThrow(() => assertTrustedMainIpcSender(trustedEvent(main)));
  assert.throws(
    () => assertTrustedMainIpcSender(trustedEvent(pet)),
    /main window/
  );
});

test('permission handlers trust only the main window on its registered page', () => {
  const mainPage = fileUrl('main.html');
  const main = new FakeWebContents(mainPage);
  registerPrivilegedWebContents(main, mainPage, { label: 'main' });

  const petPage = fileUrl('pet.html');
  const pet = new FakeWebContents(petPage);
  registerPrivilegedWebContents(pet, petPage, { label: 'pet' });

  assert.equal(isTrustedMainWindowPage(main, `${mainPage}?boot=1#top`), true);
  assert.equal(isTrustedMainWindowPage(main, petPage), false);
  assert.equal(isTrustedMainWindowPage(main, 'https://example.com/'), false);
  assert.equal(isTrustedMainWindowPage(pet, petPage), false);
  assert.equal(isTrustedMainWindowPage(new FakeWebContents(mainPage), mainPage), false);
  assert.equal(isTrustedMainWindowPage(null, mainPage), false);
  main.destroyed = true;
  assert.equal(isTrustedMainWindowPage(main, mainPage), false);
});

test('Windows drive and UNC paths are recognized as file pages before URL parsing', () => {
  for (const page of [
    String.raw`C:\Users\Abu App\resources\index.html`,
    'D:/Abu/resources/index.html',
    String.raw`\\server\share\Abu\index.html`,
  ]) {
    assert.equal(isWindowsAbsolutePath(page), true, page);
    assert.equal(new URL(canonicalFilePage(page)).protocol, 'file:', page);
  }
  assert.equal(isWindowsAbsolutePath('https://example.com/index.html'), false);
});

test('child frame sender is blocked even when URL matches', () => {
  const page = fileUrl('main.html');
  const wc = new FakeWebContents(page);
  registerPrivilegedWebContents(wc, page);
  const childFrame = { url: page, parent: wc.mainFrame, top: wc.mainFrame };

  assert.throws(
    () => assertTrustedIpcSender({ sender: wc, senderFrame: childFrame }),
    /not the main frame/
  );
});

test('missing senderFrame and destroyed senders are blocked', () => {
  const page = fileUrl('main.html');
  const wc = new FakeWebContents(page);
  registerPrivilegedWebContents(wc, page);

  assert.throws(
    () => assertTrustedIpcSender({ sender: wc, senderFrame: null }),
    /not the main frame/
  );
  wc.destroyed = true;
  assert.throws(
    () => assertTrustedIpcSender(trustedEvent(wc)),
    /destroyed IPC sender/
  );
});

test('sender is blocked after the main frame navigates away from the registered file page', () => {
  const page = fileUrl('main.html');
  const wc = new FakeWebContents(page);
  registerPrivilegedWebContents(wc, page);

  assert.throws(
    () => assertTrustedIpcSender(trustedEvent(wc, fileUrl('other.html'))),
    /not the registered privileged page/
  );
});

test('navigation guard remains fail-closed after the trust record is destroyed', () => {
  const page = fileUrl('main.html');
  const wc = new FakeWebContents(page);
  registerPrivilegedWebContents(wc, page);
  wc.emit('destroyed');

  const event = preventableEvent();
  wc.emit('will-navigate', event, 'https://example.com/after-destroy');

  assert.equal(event.defaultPrevented, true);
});

test('external navigation is prevented and handed to openExternal', () => {
  const page = fileUrl('main.html');
  const opened = [];
  const wc = new FakeWebContents(page);
  registerPrivilegedWebContents(wc, page, {
    label: 'main',
    shell: { openExternal: (url) => opened.push(url) },
  });

  const event = preventableEvent();
  wc.emit('will-navigate', event, 'https://example.com/path?q=1');

  assert.equal(event.defaultPrevented, true);
  assert.deepEqual(opened, ['https://example.com/path?q=1']);
});

test('registered exact file navigation is allowed while other file pages are denied', () => {
  const page = fileUrl('main.html');
  const opened = [];
  const wc = new FakeWebContents(page);
  registerPrivilegedWebContents(wc, page, {
    label: 'main',
    shell: { openExternal: (url) => opened.push(url) },
  });

  const same = preventableEvent();
  wc.emit('will-navigate', same, `${page}?x=1#hash`);
  assert.equal(same.defaultPrevented, false);

  const other = preventableEvent();
  wc.emit('will-redirect', other, fileUrl('other.html'));
  assert.equal(other.defaultPrevented, true);
  assert.deepEqual(opened, []);
});

test('malicious schemes are prevented without external handoff', () => {
  const page = fileUrl('main.html');
  const opened = [];
  const wc = new FakeWebContents(page);
  registerPrivilegedWebContents(wc, page, {
    label: 'main',
    shell: { openExternal: (url) => opened.push(url) },
  });

  for (const url of ['javascript:alert(1)', 'data:text/html,pwned', 'about:blank']) {
    const event = preventableEvent();
    wc.emit('will-navigate', event, url);
    assert.equal(event.defaultPrevented, true, url);
  }
  assert.deepEqual(opened, []);
});

test('popup is always denied and external popup URLs are opened externally', () => {
  const page = fileUrl('main.html');
  const opened = [];
  const wc = new FakeWebContents(page);
  registerPrivilegedWebContents(wc, page, {
    label: 'main',
    shell: { openExternal: (url) => opened.push(url) },
  });

  assert.deepEqual(wc.windowOpenHandler({ url: 'https://example.com/popup' }), { action: 'deny' });
  assert.deepEqual(wc.windowOpenHandler({ url: fileUrl('popup.html') }), { action: 'deny' });
  assert.deepEqual(opened, ['https://example.com/popup']);
});

test('non-main privileged windows deny external handoff', () => {
  const page = fileUrl('pet.html');
  const opened = [];
  const wc = new FakeWebContents(page);
  registerPrivilegedWebContents(wc, page, {
    label: 'pet',
    shell: { openExternal: (url) => opened.push(url) },
  });

  const event = preventableEvent();
  wc.emit('will-navigate', event, 'https://example.com/from-pet');

  assert.equal(event.defaultPrevented, true);
  assert.deepEqual(opened, []);
});

test('webview attach is denied inside privileged windows', () => {
  const page = fileUrl('main.html');
  const wc = new FakeWebContents(page);
  registerPrivilegedWebContents(wc, page);

  const event = preventableEvent();
  wc.emit('will-attach-webview', event, {}, {});

  assert.equal(event.defaultPrevented, true);
});

test('pet, overlay, and stop-button windows only receive their required commands', () => {
  assert.doesNotThrow(() =>
    validateInvokePayload(trustedRecord('pet'), {
      cmd: 'pet_set_frame',
      args: { width: 80, height: 80 },
    })
  );
  assert.throws(
    () => validateInvokePayload(trustedRecord('pet'), { cmd: 'mcp_spawn', args: {} }),
    /cannot invoke/
  );
  assert.throws(
    () =>
      validateInvokePayload(trustedRecord('pet'), {
        cmd: 'plugin:event|emit',
        args: { event: 'computer-use-abort' },
      }),
    /cannot emit event/
  );
  assert.doesNotThrow(() =>
    validateInvokePayload(trustedRecord('overlay'), {
      cmd: 'plugin:event|listen',
      args: { event: 'computer-use-status', handler: 1 },
    })
  );
  assert.throws(
    () =>
      validateInvokePayload(trustedRecord('overlay'), {
        cmd: 'plugin:event|emit',
        args: { event: 'computer-use-abort' },
      }),
    /cannot invoke/
  );
  assert.throws(
    () =>
      validateInvokePayload(trustedRecord('overlay'), {
        cmd: 'plugin:event|listen',
        args: { event: 'close-requested', handler: 1 },
      }),
    /cannot listen to event/
  );
  assert.doesNotThrow(() =>
    validateInvokePayload(trustedRecord('stop-button'), {
      cmd: 'plugin:event|emit',
      args: { event: 'computer-use-abort' },
    })
  );
});

test('background command controls are open to the main window only', () => {
  const commands = [
    ['background_command_list', { conversationId: 'c1' }],
    ['background_command_output', { conversationId: 'c1', id: 'bg-0123abcd', since: 0 }],
    ['background_command_stop', { conversationId: 'c1', id: 'bg-0123abcd' }],
    ['background_command_clear', { conversationId: 'c1' }],
    ['background_command_stop_conversation', { conversationId: 'c1' }],
    ['background_command_running_count', {}],
  ];
  for (const label of ['pet', 'overlay', 'overlay-strip', 'stop-button']) {
    for (const [cmd, args] of commands) {
      assert.throws(
        () => validateInvokePayload(trustedRecord(label), { cmd, args }),
        /cannot invoke/,
        `${label} ${cmd}`,
      );
    }
  }
  for (const [cmd, args] of commands) {
    assert.doesNotThrow(() => validateInvokePayload(trustedRecord('main'), { cmd, args }), cmd);
  }
});

test('the pet may move itself and report where, but not raise or focus windows', () => {
  const pet = trustedRecord('pet');
  const petPosition = { label: 'main', value: { position: { type: 'Physical', x: 480, y: 360 } } };
  assert.doesNotThrow(() =>
    validateInvokePayload(pet, { cmd: 'plugin:window|set_position', args: petPosition })
  );
  assert.doesNotThrow(() =>
    validateInvokePayload(pet, { cmd: 'plugin:event|listen', args: { event: 'tauri://move', handler: 1 } })
  );
  assert.doesNotThrow(() =>
    validateInvokePayload(pet, { cmd: 'plugin:event|emit', args: { event: 'pet-position-changed', payload: { x: 1, y: 2 } } })
  );
  for (const cmd of ['plugin:window|show', 'plugin:window|unminimize', 'plugin:window|set_focus']) {
    assert.throws(() => validateInvokePayload(pet, { cmd, args: { label: 'main' } }), /cannot invoke/);
  }
  // A non-finite coordinate never reaches the handler.
  assert.throws(
    () =>
      validateInvokePayload(pet, {
        cmd: 'plugin:window|set_position',
        args: { label: 'main', value: { Physical: { x: Number.NaN, y: 0 } } },
      }),
    /must be finite/
  );
  // The other restricted windows gain nothing.
  for (const label of ['overlay', 'stop-button']) {
    for (const cmd of ['plugin:window|set_position', 'plugin:window|show', 'plugin:window|set_focus']) {
      assert.throws(() => validateInvokePayload(trustedRecord(label), { cmd, args: { label: 'main' } }), /cannot invoke/);
    }
  }
  // The main window stays unrestricted for the notification-click commands.
  for (const cmd of ['plugin:window|show', 'plugin:window|unminimize', 'plugin:window|set_focus']) {
    assert.doesNotThrow(() => validateInvokePayload(trustedRecord('main'), { cmd, args: { label: 'main' } }));
  }
});

test('main renderer cannot invoke privileged Computer Use commands without a session token', () => {
  const record = trustedRecord('main');
  for (const cmd of ['mouse_click', 'ax_press', 'capture_screen']) {
    assert.throws(
      () => validateInvokePayload(record, { cmd, args: {} }),
      /requires an authorization token/,
      cmd
    );
  }
  assert.doesNotThrow(() =>
    validateInvokePayload(record, {
      cmd: 'mouse_click',
      args: {
        x: 1,
        y: 2,
        __abuComputerUseToken: '0123456789abcdef0123456789abcdef',
      },
    })
  );
});

test('invoke payload rejects malformed, oversized, and dangerous values', () => {
  const record = trustedRecord();
  assert.throws(() => validateInvokePayload(record, null), /plain object/);
  assert.throws(
    () => validateInvokePayload(record, { cmd: 'x'.repeat(257), args: {} }),
    /short non-empty string/
  );
  assert.throws(
    () => validateInvokePayload(record, { cmd: 'plugin:path|home_dir', args: [] }),
    /args must be a plain object/
  );
  assert.throws(
    () =>
      validateInvokePayload(record, {
        cmd: 'plugin:path|home_dir',
        args: { path: `bad\0path` },
      }),
    /must not contain NUL/
  );
  assert.throws(
    () =>
      validateInvokePayload(record, {
        cmd: 'plugin:path|resolve_directory',
        args: { directory: 999 },
      }),
    /unknown BaseDirectory/
  );
  assert.throws(
    () =>
      validateInvokePayload(record, {
        cmd: 'plugin:fs|exists',
        args: { path: 'a.txt', options: { baseDir: '12' } },
      }),
    /unknown BaseDirectory/
  );
  assert.throws(
    () =>
      validateInvokePayload(record, {
        cmd: 'cleanup_old_backups',
        args: { dir: os.tmpdir(), ttlHours: -1 },
      }),
    /must not be negative/
  );

  let nested = {};
  for (let i = 0; i < 34; i++) nested = { child: nested };
  assert.throws(
    () => validateInvokePayload(record, { cmd: 'plugin:path|home_dir', args: nested }),
    /too deeply nested/
  );
});

test('raw bodies and headers are limited to raw-body commands', () => {
  const record = trustedRecord();
  assert.throws(
    () =>
      validateInvokePayload(record, {
        cmd: 'run_shell_command',
        args: {},
        body: Buffer.from('x'),
      }),
    /raw body and headers are not allowed/
  );
  assert.throws(
    () =>
      validateInvokePayload(record, {
        cmd: 'plugin:fs|write_file',
        body: 'not-binary',
        headers: { path: encodeURIComponent('/tmp/a'), options: '{}' },
    }),
    /requires a binary body/
  );
  assert.throws(
    () =>
      validateInvokePayload(record, {
        cmd: 'plugin:fs|write_file',
        body: Buffer.from('x'),
        headers: {
          path: encodeURIComponent('/tmp/a'),
          options: '{}',
          unexpected: 'x',
        },
      }),
    /header unexpected is not allowed/
  );
  const normalized = validateInvokePayload(record, {
    cmd: 'plugin:fs|write_text_file',
    body: Buffer.from('ok'),
    headers: { path: encodeURIComponent('/tmp/no-options'), options: undefined },
  });
  assert.equal(normalized.headers.options, '{}');
  assert.doesNotThrow(() =>
    validateInvokePayload(record, {
      cmd: 'plugin:fs|write_file',
      body: Buffer.from('ok'),
      headers: { path: encodeURIComponent('/tmp/a'), options: '{"baseDir":12}' },
    })
  );
});

test('fs commands refuse relative paths at the boundary unless a baseDir names the anchor', () => {
  const record = trustedRecord();
  const refused = (payload, key) =>
    assert.throws(
      () => validateInvokePayload(record, payload),
      (err) => {
        assert.match(err.message, new RegExp(`\\b${key}\\b.*must be an absolute path`));
        assert.equal(err.message.includes('secret-name'), false, 'error must not echo the path');
        return true;
      }
    );
  const rel = 'nested/secret-name.txt';
  const abs = path.join(os.tmpdir(), 'abu-abs.txt');

  // Bare-name commands never take a baseDir.
  refused({ cmd: 'append_file_text', args: { path: rel, data: 'x' } }, 'path');
  refused({ cmd: 'atomic_write_text', args: { path: rel, content: 'x' } }, 'path');
  refused({ cmd: 'atomic_write_with_backup', args: { path: rel, content: 'x' } }, 'path');
  refused({ cmd: 'restore_from_backup', args: { target: rel, backup: abs } }, 'target');
  refused({ cmd: 'restore_from_backup', args: { target: abs, backup: rel } }, 'backup');
  refused({ cmd: 'cleanup_old_backups', args: { dir: 'secret-name', ttlHours: 1 } }, 'dir');
  // A baseDir-looking option does not re-anchor a bare-name command.
  refused({ cmd: 'atomic_write_text', args: { path: rel, content: 'x', options: { baseDir: 12 } } }, 'path');

  // plugin:fs plain-arg form.
  refused({ cmd: 'plugin:fs|read_text_file', args: { path: rel } }, 'path');
  refused({ cmd: 'plugin:fs|remove', args: { path: rel, options: { recursive: true } } }, 'path');
  refused({ cmd: 'plugin:fs|rename', args: { oldPath: abs, newPath: rel, options: { oldPathBaseDir: 12 } } }, 'newPath');
  refused({ cmd: 'plugin:fs|copy_file', args: { fromPath: rel, toPath: abs, options: { toPathBaseDir: 12 } } }, 'fromPath');
  refused({ cmd: 'plugin:fs|watch', args: { paths: [abs, rel], options: {}, onEvent: '__CHANNEL__:1' } }, 'paths');
  for (const paths of [[''], [['nested']], [abs, 7]]) {
    assert.throws(
      () => validateInvokePayload(record, { cmd: 'plugin:fs|watch', args: { paths, onEvent: '__CHANNEL__:1' } }),
      /IPC paths must be a non-empty string/
    );
  }

  // plugin:fs raw-body form.
  for (const cmd of ['plugin:fs|write_file', 'plugin:fs|write_text_file']) {
    refused(
      { cmd, body: Buffer.from('x'), headers: { path: encodeURIComponent(rel), options: '{}' } },
      'path header'
    );
    refused(
      { cmd, body: Buffer.from('x'), headers: { path: encodeURIComponent(rel), options: undefined } },
      'path header'
    );
  }

  // Accepted: absolute paths, and relative paths anchored by their own baseDir.
  for (const payload of [
    { cmd: 'append_file_text', args: { path: abs, data: 'x' } },
    { cmd: 'restore_from_backup', args: { target: abs, backup: abs } },
    { cmd: 'plugin:fs|read_text_file', args: { path: rel, options: { baseDir: 12 } } },
    { cmd: 'plugin:fs|exists', args: { path: abs } },
    {
      cmd: 'plugin:fs|rename',
      args: { oldPath: rel, newPath: rel, options: { oldPathBaseDir: 12, newPathBaseDir: 12 } },
    },
    { cmd: 'plugin:fs|watch', args: { paths: [rel], options: { baseDir: 12 }, onEvent: '__CHANNEL__:1' } },
    {
      cmd: 'plugin:fs|write_file',
      body: Buffer.from('x'),
      headers: { path: encodeURIComponent(rel), options: '{"baseDir":12}' },
    },
    // Non-fs commands keep their own semantics for path-like keys.
    { cmd: 'plugin:path|join', args: { paths: ['a', 'b'] } },
  ]) {
    assert.doesNotThrow(() => validateInvokePayload(record, payload), payload.cmd);
  }
});

test('raw-body text writes need an absolute path header, like their plain-args form', () => {
  const record = trustedRecord();
  const rel = 'nested/secret-name.txt';
  const abs = path.join(os.tmpdir(), 'abu-raw-text-abs.txt');

  // The raw form carries no options header, so there is no baseDir to anchor
  // a relative path against — it is refused for the same reason #556 refuses
  // the plain-args form.
  for (const cmd of ['append_file_text', 'atomic_write_text']) {
    assert.throws(
      () => validateInvokePayload(record, {
        cmd,
        body: Buffer.from('hello'),
        headers: { path: encodeURIComponent(rel) },
      }),
      (err) => {
        assert.match(err.message, new RegExp(`\\bpath header\\b.*must be an absolute path`));
        assert.equal(err.message.includes('secret-name'), false, 'error must not echo the path');
        return true;
      },
      cmd
    );
    const accepted = validateInvokePayload(record, {
      cmd,
      body: Buffer.from('hello'),
      headers: { path: encodeURIComponent(abs) },
    });
    assert.equal(accepted.args.path, abs, cmd);
  }
});

test('real plugin-fs writeTextFile without options produces an accepted raw request', async () => {
  const previousWindow = global.window;
  let captured;
  global.window = {
    __TAURI_INTERNALS__: {
      invoke: async (cmd, body, options) => {
        captured = { cmd, body, headers: options?.headers };
      },
    },
  };
  try {
    const { writeTextFile } = await import('@tauri-apps/plugin-fs');
    await writeTextFile('/tmp/abu-sdk-shape.txt', 'sdk-shape');
  } finally {
    global.window = previousWindow;
  }

  assert.equal(captured.cmd, 'plugin:fs|write_text_file');
  assert.equal(captured.headers.options, undefined);
  const normalized = validateInvokePayload(trustedRecord(), captured);
  assert.equal(normalized.headers.options, '{}');
});

test('plugin:http accepts a large byte-array body without counting every byte as a JSON node', () => {
  const data = Array.from({ length: 128 * 1024 }, (_value, index) => index % 256);
  assert.doesNotThrow(() =>
    validateInvokePayload(trustedRecord(), {
      cmd: 'plugin:http|fetch',
      args: {
        clientConfig: {
          method: 'POST',
          url: 'http://127.0.0.1:11434/api/chat',
          headers: [['content-type', 'application/json']],
          data,
        },
      },
    })
  );
  data[data.length - 1] = 256;
  assert.throws(
    () =>
      validateInvokePayload(trustedRecord(), {
        cmd: 'plugin:http|fetch',
        args: { clientConfig: { data } },
      }),
    /only bytes/
  );
});

test('resources cannot be released by another IPC sender', () => {
  const owner = {};
  const other = {};
  assert.doesNotThrow(() => assertResourceOwner({ sender: owner }, owner, 'test resource'));
  assert.throws(
    () => assertResourceOwner({ sender: owner }, other, 'test resource'),
    /different IPC sender/
  );
});

test('preload exposes only narrow file, media, diagnostics, and receive-only sidecar bridges', async () => {
  const exposed = new Map();
  const sent = [];
  const invoked = [];
  let holdImageSave = false;
  let resolveHeldImageSave;
  const ipcListeners = new Map();
  const nativeFile = { name: 'report.png' };
  const webUtils = {
    getPathForFile(file) {
      if (file !== nativeFile) return '';
      assert.equal(file, nativeFile);
      return '/native/report.png';
    },
  };
  const ipcRenderer = {
    invoke: async (channel, payload) => {
      invoked.push({ channel, payload });
      if (channel === 'abu:fs-canonicalize-for-policy') return `/canonical${payload.path}`;
      if (channel === 'abu:runtime-diagnostics') return { schemaVersion: 1 };
      if (channel === 'abu:sidecar-bridge-state') {
        return { version: 1, lastSequence: payload.afterSequence };
      }
      if (channel === 'abu:save-image-attachment') {
        if (holdImageSave) {
          return new Promise((resolve) => {
            resolveHeldImageSave = resolve;
          });
        }
        return { saved: true, fileName: 'image.png' };
      }
      if (channel === 'abu:authorize-user-attachment') return {
        token: 't'.repeat(32),
        name: payload.name,
        mediaType: payload.mediaType,
        expiresAt: 2_000,
      };
      if (channel === 'abu:select-user-attachments') return [{
        token: 's'.repeat(32),
        name: 'selected.png',
        mediaType: 'image/png',
        expiresAt: 2_000,
      }];
      if (channel === 'abu:read-user-attachment') return new Uint8Array([137, 80, 78, 71]);
      if (channel === 'abu:release-user-attachment') return { released: true };
      if (channel === 'abu:persist-delegated-media') return {
        id: 'media_test',
        sha256: 'a'.repeat(64),
        mediaType: payload.mediaType,
        bytes: payload.bytes.byteLength,
      };
      if (channel === 'abu:read-delegated-media') return new Uint8Array([1, 2, 3]);
      return undefined;
    },
    on: (channel, callback) => ipcListeners.set(channel, callback),
    send: (channel, payload) => sent.push({ channel, payload }),
    sendSync: () => null,
  };
  const context = {
    require(id) {
      assert.equal(id, 'electron');
      return {
        contextBridge: {
          exposeInMainWorld(key, value) {
            exposed.set(key, value);
          },
        },
        ipcRenderer,
        webUtils,
      };
    },
  };
  context.globalThis = context;

  const preloadSource = fs.readFileSync(path.join(__dirname, 'preload.cjs'), 'utf8');
  vm.runInNewContext(preloadSource, context, { filename: 'preload.cjs' });

  const shellBridge = exposed.get('__ABU_SHELL__');
  assert.deepEqual(Object.keys(shellBridge).sort(), [
    'appPage',
    'authorizeUserAttachment',
    'canonicalizePathForPolicy',
    'cloud',
    'conversationBranch',
    'deepLinkScheme',
    'fileOperation',
    'getPathForFile',
    'getRuntimeDiagnostics',
    'getSidecarBridgeSnapshot',
    'inspectPathNameComparison',
    'mainSupervisesSidecar',
    'mediaOperation',
    'microphone',
    'persistDelegatedMedia',
    'pluginAuthor',
    'pluginOperation',
    'pluginRegistry',
    'pluginSnapshot',
    'readDelegatedMedia',
    'readUserAttachment',
    'recordRuntimeEvent',
    'registerQuitParticipant',
    'releaseUserAttachment',
    'saveImageAttachment',
    'selectUserAttachments',
    'speech',
    'subscribeCloudTakeoverEvents',
    'subscribeSidecarEvents',
    'subscribeSpeechEvents',
    'windowMaterial',
  ]);
  await shellBridge.fileOperation('read', { session: 'file-session', reference: 'file-reference' });
  assert.deepEqual(JSON.parse(JSON.stringify(invoked.pop())), {
    channel: 'abu:file-operation',
    payload: {
      action: 'read',
      request: { session: 'file-session', reference: 'file-reference' },
    },
  });
  await shellBridge.mediaOperation('get-edit', { conversationId: 'conversation-1', requestId: 'request-1' });
  assert.deepEqual(JSON.parse(JSON.stringify(invoked.pop())), {
    channel: 'abu:media',
    payload: {
      action: 'get-edit',
      request: { conversationId: 'conversation-1', requestId: 'request-1' },
    },
  });
  await shellBridge.conversationBranch('lookup', {
    sourceConversationId: 'source', targetMessageId: 'answer', childConversationId: 'child',
  });
  assert.deepEqual(JSON.parse(JSON.stringify(invoked.pop())), {
    channel: 'abu:conversation-branch',
    payload: {
      action: 'lookup',
      request: { sourceConversationId: 'source', targetMessageId: 'answer', childConversationId: 'child' },
    },
  });
  // Voice input: the renderer names an action, never a URL or a permission.
  await shellBridge.microphone('status');
  assert.equal(invoked.at(-1).channel, 'abu:microphone');
  assert.deepEqual(Object.entries(invoked.at(-1).payload), [['action', 'status']]);
  // Voice input: only named actions, and only a bounded WAV byte array crosses.
  await assert.rejects(shellBridge.speech('rm', {}), /unsupported action/);
  await assert.rejects(shellBridge.speech('transcribe', { audio: 'RIFF' }), /WAV byte array/);
  await assert.rejects(
    shellBridge.speech('transcribe', { audio: new Uint8Array(44 + 150 * 16000 * 2 + 2) }),
    /WAV byte array/,
  );
  await shellBridge.speech('prepare', { source: 'hf-mirror', extra: 'dropped' });
  assert.equal(invoked.at(-1).channel, 'abu:speech');
  assert.deepEqual(Object.entries(invoked.at(-1).payload.request), [['source', 'hf-mirror']]);
  invoked.pop();
  invoked.pop(); // keep the invocation log below scoped to the file bridges
  // Cloud: only named actions cross; the main process validates each request.
  await assert.rejects(shellBridge.cloud('exec', {}), /unsupported action/);
  await shellBridge.cloud('server.get');
  assert.deepEqual(JSON.parse(JSON.stringify(invoked.pop())), { channel: 'abu:cloud', payload: { action: 'server.get', request: {} } });
  await shellBridge.cloud('takeover.close', { transferId: 'screen-1' });
  assert.deepEqual(JSON.parse(JSON.stringify(invoked.pop())), { channel: 'abu:cloud', payload: { action: 'takeover.close', request: { transferId: 'screen-1' } } });
  const takeoverEvents = [];
  const untakeover = shellBridge.subscribeCloudTakeoverEvents((event) => takeoverEvents.push(event));
  ipcListeners.get('abu:cloud-takeover-event')({}, { type: 'closed', transferId: 'screen-1' });
  assert.deepEqual(JSON.parse(JSON.stringify(takeoverEvents)), [{ type: 'closed', transferId: 'screen-1' }]);
  untakeover();
  ipcListeners.get('abu:cloud-takeover-event')({}, { type: 'closed', transferId: 'screen-2' });
  assert.equal(takeoverEvents.length, 1);
  // This sandbox has no `process`, which is the point: assembling the bridge
  // must never depend on a Node global. Without the launch flag the scheme
  // stays on the production default rather than throwing at preload eval.
  assert.equal(shellBridge.deepLinkScheme, 'abu');
  // Without the launch flag there is no system material behind the page.
  assert.equal(shellBridge.windowMaterial, 'none');
  assert.equal(
    await shellBridge.canonicalizePathForPolicy('/native/report.png'),
    '/canonical/native/report.png',
  );
  assert.deepEqual(JSON.parse(JSON.stringify(invoked[0])), {
    channel: 'abu:fs-canonicalize-for-policy',
    payload: { path: '/native/report.png', followFinalSymlink: true },
  });
  assert.equal(shellBridge.getPathForFile(nativeFile), '/native/report.png');
  assert.deepEqual(
    JSON.parse(JSON.stringify(await shellBridge.authorizeUserAttachment(nativeFile, {
      mediaType: 'image/png',
      maxBytes: 1024,
    }))),
    {
      token: 't'.repeat(32),
      name: 'report.png',
      mediaType: 'image/png',
      expiresAt: 2_000,
    },
  );
  const authorizeInvoke = invoked.find(({ channel }) => channel === 'abu:authorize-user-attachment');
  assert.deepEqual(JSON.parse(JSON.stringify(authorizeInvoke)), {
    channel: 'abu:authorize-user-attachment',
    payload: {
      path: '/native/report.png',
      name: 'report.png',
      mediaType: 'image/png',
      maxBytes: 1024,
    },
  });
  assert.deepEqual(
    await shellBridge.saveImageAttachment({
      data: new Uint8Array([1, 2, 3]),
      mediaType: 'image/png',
      suggestedName: 'image.png',
    }),
    { saved: true, fileName: 'image.png' },
  );
  const imageSaveInvoke = invoked.find(({ channel }) => channel === 'abu:save-image-attachment');
  assert.equal(imageSaveInvoke.channel, 'abu:save-image-attachment');
  assert.equal(imageSaveInvoke.payload.mediaType, 'image/png');
  assert.deepEqual(Array.from(imageSaveInvoke.payload.data), [1, 2, 3]);
  assert.throws(
    () => shellBridge.saveImageAttachment({
      data: new Uint8Array([1]),
      mediaType: 'image/png',
      destinationPath: '/renderer-chosen/path.png',
    }),
    /does not accept destinationPath/,
  );
  assert.throws(
    () => shellBridge.saveImageAttachment({
      sourcePath: '/renderer/reopen.png',
      mediaType: 'image/png',
    }),
    /does not accept sourcePath/,
  );
  assert.throws(
    () => shellBridge.saveImageAttachment({ data: new Uint8Array(), mediaType: 'image/png' }),
    /data is invalid/,
  );
  const imageInvokeCountBeforeOversizedBacking = invoked.filter(({ channel }) => (
    channel === 'abu:save-image-attachment'
  )).length;
  const oversizedBackingView = new Uint8Array(
    new ArrayBuffer(32 * 1024 * 1024 + 1),
    0,
    1,
  );
  assert.throws(
    () => shellBridge.saveImageAttachment({
      data: oversizedBackingView,
      mediaType: 'image/png',
    }),
    /data is invalid/,
  );
  assert.equal(invoked.filter(({ channel }) => (
    channel === 'abu:save-image-attachment'
  )).length, imageInvokeCountBeforeOversizedBacking);

  holdImageSave = true;
  const firstPendingSave = shellBridge.saveImageAttachment({
    data: new Uint8Array([1, 2, 3]),
    mediaType: 'image/png',
  });
  const saveInvokeCount = invoked.filter(({ channel }) => (
    channel === 'abu:save-image-attachment'
  )).length;
  assert.throws(
    () => shellBridge.saveImageAttachment({
      data: new Uint8Array([4, 5, 6]),
      mediaType: 'image/png',
    }),
    /already in progress/,
  );
  assert.equal(invoked.filter(({ channel }) => (
    channel === 'abu:save-image-attachment'
  )).length, saveInvokeCount);
  resolveHeldImageSave({ saved: false });
  assert.deepEqual(JSON.parse(JSON.stringify(await firstPendingSave)), { saved: false });
  holdImageSave = false;
  await assert.doesNotReject(shellBridge.saveImageAttachment({
    data: new Uint8Array([7, 8, 9]),
    mediaType: 'image/png',
  }));
  assert.deepEqual(
    Array.from(await shellBridge.readUserAttachment({
      token: 'r'.repeat(32),
    })),
    [137, 80, 78, 71],
  );
  const readInvoke = invoked.find(({ channel }) => channel === 'abu:read-user-attachment');
  assert.deepEqual(JSON.parse(JSON.stringify(readInvoke)), {
    channel: 'abu:read-user-attachment',
    payload: {
      token: 'r'.repeat(32),
    },
  });
  const readInvokeCount = invoked.filter(({ channel }) => (
    channel === 'abu:read-user-attachment'
  )).length;
  assert.throws(
    () => shellBridge.readUserAttachment({
      token: 'r'.repeat(32),
      leak: true,
    }),
    /does not accept leak/,
  );
  assert.throws(
    () => shellBridge.readUserAttachment({
      path: '/native/report.png',
      mediaType: 'image/png',
    }),
    /does not accept path/,
  );
  assert.throws(
    () => shellBridge.readUserAttachment({
      token: 'short',
    }),
    /token is invalid/,
  );
  assert.deepEqual(
    JSON.parse(JSON.stringify(await shellBridge.releaseUserAttachment({
      token: 'q'.repeat(32),
    }))),
    { released: true },
  );
  const releaseInvoke = invoked.find(({ channel }) => channel === 'abu:release-user-attachment');
  assert.deepEqual(JSON.parse(JSON.stringify(releaseInvoke)), {
    channel: 'abu:release-user-attachment',
    payload: {
      token: 'q'.repeat(32),
    },
  });
  assert.throws(
    () => shellBridge.releaseUserAttachment({
      token: 'q'.repeat(32),
      path: '/native/report.png',
    }),
    /does not accept path/,
  );
  assert.throws(
    () => shellBridge.releaseUserAttachment({
      token: 'short',
    }),
    /token is invalid/,
  );
  assert.throws(
    () => shellBridge.authorizeUserAttachment(nativeFile, {
      mediaType: 'application/pdf',
    }),
    /media type is unsupported/,
  );
  assert.throws(
    () => shellBridge.authorizeUserAttachment({ name: 'synthetic.png' }, {
      mediaType: 'image/png',
    }),
    /native path is unavailable/,
  );
  assert.throws(
    () => shellBridge.selectUserAttachments({ mediaTypes: ['application/octet-stream'] }),
    /media types are unsupported/,
  );
  assert.deepEqual(
    JSON.parse(JSON.stringify(await shellBridge.selectUserAttachments({ mediaTypes: ['image/png'] }))),
    [{
      token: 's'.repeat(32),
      name: 'selected.png',
      mediaType: 'image/png',
      expiresAt: 2_000,
    }],
  );
  await shellBridge.selectUserAttachments({ mediaTypes: ['application/pdf'] });
  assert.ok(invoked.some(({ channel, payload }) => channel === 'abu:select-user-attachments'
    && payload.mediaTypes?.[0] === 'application/pdf'));
  assert.throws(() => shellBridge.selectUserAttachments({ path: '/private/secret.pdf' }), /does not accept path/);
  const imageSelectInvoke = invoked.find(({ channel, payload }) => (
    channel === 'abu:select-user-attachments'
      && Array.isArray(payload?.mediaTypes)
      && payload.mediaTypes.includes('image/png')
  ));
  assert.deepEqual(JSON.parse(JSON.stringify(imageSelectInvoke)), {
    channel: 'abu:select-user-attachments',
    payload: { mediaTypes: ['image/png'] },
  });
  assert.equal(invoked.filter(({ channel }) => (
    channel === 'abu:read-user-attachment'
  )).length, readInvokeCount);
  assert.deepEqual(JSON.parse(JSON.stringify(await shellBridge.persistDelegatedMedia({
    conversationId: 'conv_1',
    mediaType: 'image/png',
    bytes: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
  }))), {
    id: 'media_test',
    sha256: 'a'.repeat(64),
    mediaType: 'image/png',
    bytes: 8,
  });
  assert.deepEqual(JSON.parse(JSON.stringify(await shellBridge.persistDelegatedMedia({
    conversationId: 'conv_1',
    mediaType: 'application/pdf',
    bytes: new Uint8Array([37, 80, 68, 70, 45, 49]),
  }))), {
    id: 'media_test',
    sha256: 'a'.repeat(64),
    mediaType: 'application/pdf',
    bytes: 6,
  });
  const delegatedPdfPersistInvoke = invoked.filter(({ channel, payload }) => (
    channel === 'abu:persist-delegated-media'
      && payload.mediaType === 'application/pdf'
  )).at(-1);
  assert.deepEqual(delegatedPdfPersistInvoke.channel, 'abu:persist-delegated-media');
  assert.deepEqual(delegatedPdfPersistInvoke.payload.conversationId, 'conv_1');
  assert.deepEqual(Array.from(delegatedPdfPersistInvoke.payload.bytes), [37, 80, 68, 70, 45, 49]);
  assert.deepEqual(delegatedPdfPersistInvoke.payload.mediaType, 'application/pdf');
  assert.deepEqual(JSON.parse(JSON.stringify({
    channel: delegatedPdfPersistInvoke.channel,
    payload: {
      conversationId: delegatedPdfPersistInvoke.payload.conversationId,
      mediaType: delegatedPdfPersistInvoke.payload.mediaType,
    },
  })), {
    channel: 'abu:persist-delegated-media',
    payload: {
      conversationId: 'conv_1',
      mediaType: 'application/pdf',
    },
  });
  assert.throws(
    () => shellBridge.persistDelegatedMedia({
      conversationId: 'conv_1',
      mediaType: 'application/pdf',
      bytes: new Uint8Array(4 * 1024 * 1024),
    }),
    /bytes are too large/,
  );
  const largeBacking = new ArrayBuffer(128 * 1024 * 1024 + 1);
  const largeBackingView = new Uint8Array(largeBacking, 64, 8);
  largeBackingView.set([137, 80, 78, 71, 13, 10, 26, 10]);
  await shellBridge.persistDelegatedMedia({
    conversationId: 'conv_1',
    mediaType: 'image/png',
    bytes: largeBackingView,
  });
  const delegatedPersistInvoke = invoked.filter(({ channel }) => channel === 'abu:persist-delegated-media').at(-1);
  assert.deepEqual(Array.from(delegatedPersistInvoke.payload.bytes), [137, 80, 78, 71, 13, 10, 26, 10]);
  assert.equal(delegatedPersistInvoke.payload.bytes.buffer.byteLength, 8);
  assert.deepEqual(Array.from(await shellBridge.readDelegatedMedia({
    conversationId: 'conv_1',
    ref: { id: 'media_test', sha256: 'a'.repeat(64), mediaType: 'image/png', bytes: 8 },
  })), [1, 2, 3]);
  shellBridge.recordRuntimeEvent({ event: 'renderer.test', runId: 'run-1' });
  assert.deepEqual(JSON.parse(JSON.stringify(sent)), [{
    channel: 'abu:runtime-event',
    payload: { event: 'renderer.test', runId: 'run-1' },
  }]);
  assert.deepEqual(JSON.parse(JSON.stringify(await shellBridge.getRuntimeDiagnostics())), { schemaVersion: 1 });
  assert.deepEqual(
    JSON.parse(JSON.stringify(await shellBridge.getSidecarBridgeSnapshot(17))),
    { version: 1, lastSequence: 17 },
  );

  const sidecarEvents = [];
  // Main may emit before renderer modules finish evaluating. The receive-only
  // bridge must retain that first valid frame until sidecarManager subscribes.
  ipcListeners.get('abu:sidecar-event')({}, {
    type: 'message', payload: '{"ok":true}', sequence: 1, generation: 1,
  });
  ipcListeners.get('abu:sidecar-event')({}, {
    type: 'unknown', payload: 'ignored', sequence: 2, generation: 1,
  });
  const unsubscribe = shellBridge.subscribeSidecarEvents((event) => sidecarEvents.push(event));
  assert.deepEqual(JSON.parse(JSON.stringify(sidecarEvents)), [{
    type: 'message',
    payload: '{"ok":true}',
    sequence: 1,
    generation: 1,
  }]);
  unsubscribe();
  ipcListeners.get('abu:sidecar-event')({}, {
    type: 'close', payload: '', sequence: 3, generation: 1,
  });
  assert.equal(sidecarEvents.length, 1);
});

// Evaluates preload.cjs with the given launch arguments and returns the shell bridge.
function loadShellBridgeWithArgv(argv, invoke = async () => undefined) {
  const exposed = new Map();
  const context = {
    process: { argv },
    require(id) {
      assert.equal(id, 'electron');
      return {
        contextBridge: { exposeInMainWorld: (key, value) => exposed.set(key, value) },
        ipcRenderer: {
          invoke,
          on: () => {},
          send: () => {},
          sendSync: () => null,
        },
        webUtils: { getPathForFile: () => '' },
      };
    },
  };
  context.globalThis = context;
  const preloadSource = fs.readFileSync(path.join(__dirname, 'preload.cjs'), 'utf8');
  vm.runInNewContext(preloadSource, context, { filename: 'preload.cjs' });
  return exposed.get('__ABU_SHELL__');
}

test('preload reports the window material main passed on the command line', () => {
  for (const material of ['vibrancy', 'mica', 'none']) {
    const bridge = loadShellBridgeWithArgv(['electron', '.', `--abu-window-material=${material}`]);
    assert.equal(bridge.windowMaterial, material);
  }
  assert.equal(loadShellBridgeWithArgv(['electron', '.']).windowMaterial, 'none');
});

test('preload refuses a window material main never sends', () => {
  assert.throws(
    () => loadShellBridgeWithArgv(['electron', '.', '--abu-window-material=acrylic']),
    /Unknown window material: acrylic/,
  );
});

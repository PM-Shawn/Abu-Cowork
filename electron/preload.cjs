/**
 * Electron production preload (Phase 2 slice A).
 *
 * contextIsolation:true — bridges the Tauri IPC surface the frontend expects
 * (`window.__TAURI_INTERNALS__`, `window.__TAURI_OS_PLUGIN_INTERNALS__`) into
 * the renderer's isolated world via contextBridge, routing every call to the
 * main-process command router in electron/tauriHost.cjs.
 *
 * `__TAURI_OS_PLUGIN_INTERNALS__` is fetched SYNCHRONOUSLY (ipcRenderer.sendSync)
 * so it's present before any page script runs — @tauri-apps/plugin-os reads it
 * synchronously at module-eval time, and boot throws if it's missing.
 */
'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');

const TAURI_LOCAL_STORAGE_GET = 'abu:tauri-local-storage:get';
const TAURI_LOCAL_STORAGE_ACK = 'abu:tauri-local-storage:ack';
const DEVICE_ID_RESOLVE = 'abu:device-id:resolve';
const DEVICE_ID_STORAGE_KEY = 'abu_device_id';
const RUNTIME_EVENT_CHANNEL = 'abu:runtime-event';
const RUNTIME_DIAGNOSTICS_CHANNEL = 'abu:runtime-diagnostics';
const SIDECAR_EVENT_CHANNEL = 'abu:sidecar-event';
const SIDECAR_BRIDGE_STATE_CHANNEL = 'abu:sidecar-bridge-state';
const FS_CANONICALIZE_FOR_POLICY_CHANNEL = 'abu:fs-canonicalize-for-policy';
const FS_NAME_COMPARISON_CHANNEL = 'abu:fs-name-comparison';
const SAVE_IMAGE_ATTACHMENT_CHANNEL = 'abu:save-image-attachment';
const READ_USER_ATTACHMENT_CHANNEL = 'abu:read-user-attachment';
const RELEASE_USER_ATTACHMENT_CHANNEL = 'abu:release-user-attachment';
const AUTHORIZE_USER_ATTACHMENT_CHANNEL = 'abu:authorize-user-attachment';
const SELECT_USER_ATTACHMENTS_CHANNEL = 'abu:select-user-attachments';
const PERSIST_DELEGATED_MEDIA_CHANNEL = 'abu:persist-delegated-media';
const READ_DELEGATED_MEDIA_CHANNEL = 'abu:read-delegated-media';
const TAURI_STORE_KEYS = new Set([
  'abu-settings',
  'abu-chat',
  'abu-scratchpad-store',
  'abu-permissions',
  'abu-workspace',
  'abu-mcp-store',
  'abu-schedule',
  'abu-triggers',
  'abu-im-channel',
  'abu-projects',
  'abu-project-hint',
  'abu-diagnostic-store',
  'abu-usage-stats',
  'abu-discovered-caps',
  'abu-todos',
  'abu-inbox',
  'abu_device_id',
  'abu_seen_announcements',
  'abu-pet-position',
  'wechat:ctx',
]);

function isAllowedTauriStorageKey(key) {
  return TAURI_STORE_KEYS.has(key) || key.startsWith('wechat:cursor:');
}

// Import old Tauri WebView localStorage before any renderer module runs, so
// Zustand hydrates the migrated state on this first Electron launch. Transition
// builds use source-wins so a previously launched RC/test Electron profile
// cannot shadow the user's installed Tauri settings. Replaced Electron values
// are returned to main for a local recovery backup before completion is marked.
try {
  const payload = ipcRenderer.sendSync(TAURI_LOCAL_STORAGE_GET);
  if (payload?.version === 2 && Array.isArray(payload.items)) {
    const result = {
      imported: [],
      overwritten: [],
      skippedExisting: [],
      failed: [],
      previous: [],
    };
    for (const item of payload.items) {
      const key = item?.key;
      if (
        typeof key !== 'string' ||
        typeof item?.value !== 'string' ||
        !isAllowedTauriStorageKey(key)
      ) {
        if (typeof key === 'string') result.failed.push(key);
        continue;
      }
      try {
        const existing = globalThis.localStorage.getItem(key);
        if (existing !== null && payload.conflictPolicy !== 'source-wins') {
          result.skippedExisting.push(key);
        } else {
          if (existing !== null) {
            result.previous.push({ key, value: existing });
          }
          globalThis.localStorage.setItem(key, item.value);
          (existing === null ? result.imported : result.overwritten).push(key);
        }
      } catch {
        result.failed.push(key);
      }
    }
    ipcRenderer.sendSync(TAURI_LOCAL_STORAGE_ACK, result);
  }
} catch {
  // Migration must never make the app unbootable. No acknowledgement means
  // main leaves the sentinel absent and retries next launch.
}

// Reconcile the analytics device_id against its file-backed copy in the app
// data dir. MUST stay AFTER the Tauri import above: on a transition launch
// that import is what puts the user's existing id into localStorage, and this
// step adopts it rather than minting a replacement.
//
// Runs here, at preload-eval time, for one reason: src/utils/deviceId.ts's
// getDeviceId() is SYNCHRONOUS and has five call sites. Settling localStorage
// before any renderer module evaluates keeps that function — and every caller
// — completely unchanged. Main owns generation, so under Electron the
// renderer's own mint path never runs.
try {
  const current = globalThis.localStorage.getItem(DEVICE_ID_STORAGE_KEY);
  const resolved = ipcRenderer.sendSync(DEVICE_ID_RESOLVE, { localStorageId: current });
  if (resolved && typeof resolved.id === 'string' && resolved.id !== current) {
    globalThis.localStorage.setItem(DEVICE_ID_STORAGE_KEY, resolved.id);
  }
} catch {
  // A null answer (fs failure, migration still pending) or a storage throw
  // leaves the renderer on its original localStorage-only behavior, which is
  // exactly the pre-change status quo. The next launch retries.
}

let cbId = 1;

// Real callback registry (Phase 2 slice B) — transformCallback used to return
// an id but drop the callback; now it stores {cb, once} so main can deliver
// events/channel messages back to the exact page-world function the frontend
// registered (LLM streaming, event listeners, fs.watch, etc.).
const callbacks = new Map();
const sidecarEventCallbacks = new Set();
const pendingSidecarEvents = [];
const MAX_PENDING_SIDECAR_EVENTS = 128;
const MAX_PENDING_SIDECAR_CHARS = 16 * 1024 * 1024;
let pendingSidecarChars = 0;
const MAX_ARGS_BYTES = 8 * 1024 * 1024;
const MAX_RAW_BODY_BYTES = 128 * 1024 * 1024;
const MAX_DELEGATED_MEDIA_BYTES = Math.floor(3.75 * 1024 * 1024);

function isUint8ArrayLike(value) {
  return value
    && typeof value === 'object'
    && typeof value.byteLength === 'number'
    && typeof value.byteOffset === 'number'
    && value.BYTES_PER_ELEMENT === 1
    && value.buffer
    && typeof value.buffer.byteLength === 'number';
}

function compactUint8Array(view) {
  const out = new Uint8Array(view.byteLength);
  out.set(view);
  return out;
}
const MAX_IMAGE_SAVE_BYTES = 32 * 1024 * 1024;
const IMAGE_SAVE_MEDIA_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const USER_ATTACHMENT_MEDIA_TYPES = IMAGE_SAVE_MEDIA_TYPES;
const DELEGATED_MEDIA_TYPES = new Set([...IMAGE_SAVE_MEDIA_TYPES, 'application/pdf']);
const IMAGE_SAVE_REQUEST_KEYS = new Set(['data', 'mediaType', 'suggestedName']);
const USER_ATTACHMENT_REQUEST_KEYS = new Set(['token']);
const USER_ATTACHMENT_AUTHORIZE_KEYS = new Set(['mediaType', 'maxBytes']);
const USER_ATTACHMENT_SELECT_KEYS = new Set(['mediaTypes']);
const DELEGATED_MEDIA_PERSIST_KEYS = new Set(['conversationId', 'bytes', 'mediaType', 'width', 'height']);
const DELEGATED_MEDIA_READ_KEYS = new Set(['conversationId', 'ref']);
let imageSavePending = false;

function utf8ByteLength(value) {
  let bytes = 0;
  for (const character of value) {
    const codePoint = character.codePointAt(0);
    if (codePoint <= 0x7f) bytes += 1;
    else if (codePoint <= 0x7ff) bytes += 2;
    else if (codePoint <= 0xffff) bytes += 3;
    else bytes += 4;
  }
  return bytes;
}

// #549: same accounting as securityBoundary.cjs assertJsonValue — UTF-8 bytes
// of every string value and object key (numbers, booleans and null count 0,
// so preload is never stricter than main). Keep the message identical to
// electron/ipcPayloadError.cjs (a sandboxed preload cannot require it);
// ipcRawBody.test.cjs and payloadTooLarge.contract.test.ts pin them together.
function payloadTooLargeError(bytes, limit, method) {
  return new Error(`payload_too_large ${JSON.stringify({ code: 'payload_too_large', bytes, limit, method })}`);
}

function countArgsBytes(value, depth = 0) {
  if (typeof value === 'string') return utf8ByteLength(value);
  if (!value || typeof value !== 'object' || depth > 32) return 0;
  let total = 0;
  if (Array.isArray(value)) {
    for (const item of value) total += countArgsBytes(item, depth + 1);
    return total;
  }
  for (const key of Object.keys(value)) {
    total += utf8ByteLength(key) + countArgsBytes(value[key], depth + 1);
  }
  return total;
}

function invokeSaveImageAttachment(request) {
  if (!request || typeof request !== 'object' || Array.isArray(request)) {
    throw new Error('saveImageAttachment request must be an object');
  }
  const unknownKey = Object.keys(request).find((key) => !IMAGE_SAVE_REQUEST_KEYS.has(key));
  if (unknownKey) throw new Error(`saveImageAttachment does not accept ${unknownKey}`);
  if (!IMAGE_SAVE_MEDIA_TYPES.has(request.mediaType)) {
    throw new Error('saveImageAttachment media type is unsupported');
  }

  if (request.data === undefined) {
    throw new Error('saveImageAttachment requires image data');
  }
  const payload = { mediaType: request.mediaType };
  const data = request.data;
  const isBinary = data instanceof ArrayBuffer || ArrayBuffer.isView(data);
  const backingByteLength = data instanceof ArrayBuffer
    ? data.byteLength
    : ArrayBuffer.isView(data)
      ? data.buffer.byteLength
      : 0;
  if (
    !isBinary
    || data.byteLength <= 0
    || data.byteLength > MAX_IMAGE_SAVE_BYTES
    || backingByteLength > MAX_IMAGE_SAVE_BYTES
  ) {
    throw new Error('saveImageAttachment data is invalid');
  }
  payload.data = data;

  if (request.suggestedName !== undefined) {
    if (
      typeof request.suggestedName !== 'string'
      || request.suggestedName.includes('\0')
      || utf8ByteLength(request.suggestedName) > 512
    ) {
      throw new Error('saveImageAttachment suggested name is invalid');
    }
    payload.suggestedName = request.suggestedName;
  }
  if (imageSavePending) {
    throw new Error('saveImageAttachment is already in progress');
  }
  imageSavePending = true;
  try {
    return ipcRenderer.invoke(SAVE_IMAGE_ATTACHMENT_CHANNEL, payload).finally(() => {
      imageSavePending = false;
    });
  } catch (error) {
    imageSavePending = false;
    throw error;
  }
}

function invokeReadUserAttachment(request) {
  if (!request || typeof request !== 'object' || Array.isArray(request)) {
    throw new Error('readUserAttachment request must be an object');
  }
  const unknownKey = Object.keys(request).find((key) => !USER_ATTACHMENT_REQUEST_KEYS.has(key));
  if (unknownKey) throw new Error(`readUserAttachment does not accept ${unknownKey}`);
  if (typeof request.token !== 'string' || request.token.length < 32 || request.token.length > 256 || request.token.includes('\0')) {
    throw new Error('readUserAttachment token is invalid');
  }
  return ipcRenderer.invoke(READ_USER_ATTACHMENT_CHANNEL, { token: request.token });
}

function invokeReleaseUserAttachment(request) {
  if (!request || typeof request !== 'object' || Array.isArray(request)) {
    throw new Error('releaseUserAttachment request must be an object');
  }
  const unknownKey = Object.keys(request).find((key) => !USER_ATTACHMENT_REQUEST_KEYS.has(key));
  if (unknownKey) throw new Error(`releaseUserAttachment does not accept ${unknownKey}`);
  if (typeof request.token !== 'string' || request.token.length < 32 || request.token.length > 256 || request.token.includes('\0')) {
    throw new Error('releaseUserAttachment token is invalid');
  }
  return ipcRenderer.invoke(RELEASE_USER_ATTACHMENT_CHANNEL, { token: request.token });
}

function invokeAuthorizeUserAttachment(file, request = {}) {
  if (!file || typeof file !== 'object') {
    throw new Error('authorizeUserAttachment requires a File');
  }
  if (!request || typeof request !== 'object' || Array.isArray(request)) {
    throw new Error('authorizeUserAttachment request must be an object');
  }
  const unknownKey = Object.keys(request).find((key) => !USER_ATTACHMENT_AUTHORIZE_KEYS.has(key));
  if (unknownKey) throw new Error(`authorizeUserAttachment does not accept ${unknownKey}`);
  if (!USER_ATTACHMENT_MEDIA_TYPES.has(request.mediaType)) {
    throw new Error('authorizeUserAttachment media type is unsupported');
  }
  if (
    request.maxBytes !== undefined
    && (!Number.isSafeInteger(request.maxBytes)
      || request.maxBytes <= 0
      || request.maxBytes > MAX_IMAGE_SAVE_BYTES)
  ) {
    throw new Error('authorizeUserAttachment maxBytes is invalid');
  }
  const nativePath = webUtils.getPathForFile(file);
  if (typeof nativePath !== 'string' || nativePath.length === 0 || nativePath.includes('\0')) {
    throw new Error('authorizeUserAttachment native path is unavailable');
  }
  return ipcRenderer.invoke(AUTHORIZE_USER_ATTACHMENT_CHANNEL, {
    path: nativePath,
    name: typeof file.name === 'string' ? file.name : undefined,
    mediaType: request.mediaType,
    maxBytes: request.maxBytes,
  });
}

function invokeSelectUserAttachments(request = {}) {
  if (!request || typeof request !== 'object' || Array.isArray(request)) {
    throw new Error('selectUserAttachments request must be an object');
  }
  const unknownKey = Object.keys(request).find((key) => !USER_ATTACHMENT_SELECT_KEYS.has(key));
  if (unknownKey) throw new Error(`selectUserAttachments does not accept ${unknownKey}`);
  if (
    request.mediaTypes !== undefined
    && (!Array.isArray(request.mediaTypes)
      || request.mediaTypes.length === 0
      || request.mediaTypes.some((mediaType) => !USER_ATTACHMENT_MEDIA_TYPES.has(mediaType) && mediaType !== 'application/pdf'))
  ) {
    throw new Error('selectUserAttachments media types are unsupported');
  }
  return ipcRenderer.invoke(SELECT_USER_ATTACHMENTS_CHANNEL, {
    mediaTypes: request.mediaTypes ?? [...USER_ATTACHMENT_MEDIA_TYPES],
  });
}

function invokePersistDelegatedMedia(request) {
  if (!request || typeof request !== 'object' || Array.isArray(request)) {
    throw new Error('persistDelegatedMedia request must be an object');
  }
  const unknownKey = Object.keys(request).find((key) => !DELEGATED_MEDIA_PERSIST_KEYS.has(key));
  if (unknownKey) throw new Error(`persistDelegatedMedia does not accept ${unknownKey}`);
  if (typeof request.conversationId !== 'string' || request.conversationId.length === 0 || request.conversationId.includes('\0')) {
    throw new Error('persistDelegatedMedia conversationId is invalid');
  }
  if (!isUint8ArrayLike(request.bytes) || request.bytes.byteLength === 0) {
    throw new Error('persistDelegatedMedia bytes are invalid');
  }
  if (!DELEGATED_MEDIA_TYPES.has(request.mediaType)) {
    throw new Error('persistDelegatedMedia media type is unsupported');
  }
  if (request.bytes.byteLength > MAX_DELEGATED_MEDIA_BYTES) {
    throw new Error('persistDelegatedMedia bytes are too large');
  }
  const bytes = compactUint8Array(request.bytes);
  return ipcRenderer.invoke(PERSIST_DELEGATED_MEDIA_CHANNEL, {
    conversationId: request.conversationId,
    bytes,
    mediaType: request.mediaType,
    ...(request.width === undefined ? {} : { width: request.width }),
    ...(request.height === undefined ? {} : { height: request.height }),
  });
}

function invokeReadDelegatedMedia(request) {
  if (!request || typeof request !== 'object' || Array.isArray(request)) {
    throw new Error('readDelegatedMedia request must be an object');
  }
  const unknownKey = Object.keys(request).find((key) => !DELEGATED_MEDIA_READ_KEYS.has(key));
  if (unknownKey) throw new Error(`readDelegatedMedia does not accept ${unknownKey}`);
  if (typeof request.conversationId !== 'string' || request.conversationId.length === 0 || request.conversationId.includes('\0')) {
    throw new Error('readDelegatedMedia conversationId is invalid');
  }
  return ipcRenderer.invoke(READ_DELEGATED_MEDIA_CHANNEL, {
    conversationId: request.conversationId,
    ref: request.ref,
  });
}

// Guard against exotic/non-JSON-serializable args (functions, DOM nodes, etc.)
// so the structured-clone IPC boundary doesn't throw before we even dispatch.
function safeArgs(args, cmd) {
  let parsed;
  try {
    const json = JSON.stringify(args ?? null);
    if (json === undefined) throw new Error('value is not JSON serializable');
    parsed = JSON.parse(json);
  } catch (err) {
    throw new Error(
      `Tauri invoke args are not JSON serializable: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }
  const bytes = countArgsBytes(parsed);
  if (bytes > MAX_ARGS_BYTES) throw payloadTooLargeError(bytes, MAX_ARGS_BYTES, cmd);
  return parsed;
}

// Tauri's real invoke serializer replaces any arg value exposing a
// [SERIALIZE_TO_IPC_FN] method (e.g. a `Channel` from @tauri-apps/api/core,
// which @tauri-apps/plugin-fs's watch()/watchImmediate() pass as `onEvent`)
// with the string it returns ("__CHANNEL__:<id>") BEFORE the value crosses
// the IPC boundary. Electron's ipcRenderer.invoke (structured-clone) does NOT
// call toJSON/SERIALIZE_TO_IPC_FN on its own — a Channel's real state lives in
// WeakMap-backed private fields (not own-enumerable properties), so an
// unconverted Channel would structured-clone into a near-empty object,
// losing the callback id the main process needs to route messages back.
// Verified against node_modules/@tauri-apps/api/core.js: `SERIALIZE_TO_IPC_FN
// = '__TAURI_TO_IPC_KEY__'`; `Channel[SERIALIZE_TO_IPC_FN]()` (and its
// `toJSON()`, which just calls the former) both return
// `` `__CHANNEL__:${this.id}` ``.
//
// ⚠️ There's an EARLIER clone boundary this same reasoning applies to, that
// bites BEFORE this function ever runs: `invoke` itself is a contextBridge-
// exposed function (see `contextBridge.exposeInMainWorld('__TAURI_INTERNALS__',
// {invoke, ...})` below), and Electron's contextBridge clones its arguments
// crossing from the page's main world into this isolated world too — and
// (empirically verified with a throwaway probe script) it ONLY proxies
// functions that are the argument itself or an OWN enumerable property; a
// real `Channel` instance's `[SERIALIZE_TO_IPC_FN]` is a class (prototype)
// method, so contextBridge silently drops it before `args` ever reaches this
// file. All that survives is Channel's own property, `id` (set in its
// constructor via `this.id = transformCallback(...)`) — so a genuine Channel
// arrives here as a bare `{ id: <number> }`, never carrying the method at
// all. The `typeof value[SERIALIZE_TO_IPC_FN] === 'function'` check below
// covers a value that never crossed that boundary as a class instance (e.g.
// a plain object literal built with the method as an own property — proxies
// fine, verified with the same probe); the `{ id: <number> }` branch covers
// the real-Channel case. `id` alone (no other keys) is a safe discriminator
// here: transformCallback's ids are numeric, and the only other single-key
// `{ id }` invoke payload in the vendored Tauri plugins
// (`plugin:notification|delete_channel` from @tauri-apps/plugin-notification)
// takes a STRING id, so `typeof value.id === 'number'` doesn't collide with it.
//
// Deep-walks objects/arrays only (Dates, typed arrays, etc. are left to
// safeArgs's own JSON round-trip) and is non-mutating — it builds a fresh
// tree rather than writing into the caller's args, so the frontend's own
// Channel instance / args object is untouched after the call.
const SERIALIZE_TO_IPC_FN = '__TAURI_TO_IPC_KEY__';
function serializeChannels(value, seen = new WeakSet(), depth = 0) {
  if (value === null || typeof value !== 'object') return value;
  if (depth > 32) throw new Error('Tauri invoke args are too deeply nested');
  if (seen.has(value)) throw new Error('Tauri invoke args must not be cyclic');
  seen.add(value);
  const toIpc = value[SERIALIZE_TO_IPC_FN];
  if (typeof toIpc === 'function') {
    seen.delete(value);
    return toIpc.call(value);
  }
  // A contextBridge-degraded real Channel arrives as bare `{ id: <number> }`,
  // and — crucially — that id was registered in `callbacks` by the Channel's
  // constructor calling transformCallback() BEFORE this invoke runs. Requiring
  // `callbacks.has(id)` makes this a robust discriminator, not a shape guess: a
  // legit data arg shaped `{ id: 5 }` won't have 5 as a live callback, so it's
  // never corrupted into a channel string.
  if (
    typeof value.id === 'number' &&
    Object.keys(value).length === 1 &&
    callbacks.has(value.id)
  ) {
    seen.delete(value);
    return `__CHANNEL__:${value.id}`;
  }
  if (Array.isArray(value)) {
    const out = value.map((item) => serializeChannels(item, seen, depth + 1));
    seen.delete(value);
    return out;
  }
  const out = {};
  for (const key of Object.keys(value)) {
    out[key] = serializeChannels(value[key], seen, depth + 1);
  }
  seen.delete(value);
  return out;
}

const invoke = (cmd, args, options) => {
  // Tauri "raw request" form (e.g. @tauri-apps/plugin-fs writeTextFile/writeFile):
  // the bytes to write are passed as `args` (a Uint8Array/ArrayBuffer) and the
  // path + fs options travel in `options.headers`. JSON-stringifying the body
  // would corrupt it, and dropping the 3rd `options` arg loses the path — so
  // preserve the binary body (Electron structured-clone carries typed arrays
  // intact) and forward the headers.
  const isBinary = args instanceof ArrayBuffer || ArrayBuffer.isView(args);
  if (isBinary && args.byteLength > MAX_RAW_BODY_BYTES) {
    throw payloadTooLargeError(args.byteLength, MAX_RAW_BODY_BYTES, cmd);
  }
  const headers = options && options.headers ? options.headers : undefined;
  if (isBinary || headers) {
    return ipcRenderer.invoke('tauri:invoke', {
      cmd,
      body: isBinary ? args : undefined,
      // isBinary args skip serializeChannels/safeArgs entirely (body carries
      // the raw bytes) — the existing raw-body detection path is untouched.
      args: isBinary ? undefined : safeArgs(serializeChannels(args), cmd),
      headers,
    });
  }
  return ipcRenderer.invoke('tauri:invoke', { cmd, args: safeArgs(serializeChannels(args), cmd) });
};

// Main delivers a callback invocation by id — see tauriHost.cjs `deliver()`.
ipcRenderer.on('tauri:callback', (_e, { id, payload } = {}) => {
  const c = callbacks.get(id);
  if (!c) return;
  try {
    c.cb(payload);
  } finally {
    if (c.once) callbacks.delete(id);
  }
});

// Main prunes a callback on unlisten (it holds the callbackId; the api's own
// synchronous unregisterListener only has the eventId). Without this the
// callbacks Map would leak across a session's listen/unlisten churn.
ipcRenderer.on('tauri:uncallback', (_e, { id } = {}) => {
  callbacks.delete(id);
});

// The Abu agent sidecar is product-critical infrastructure, so Electron does
// not route its stdout/error/close/hung stream through the compatibility
// Tauri event-subscription registry. A child iframe must never be able to
// disturb this preload-owned channel.
function isValidSidecarEvent(event) {
  return Boolean(
    event
    && ['message', 'error', 'close', 'hung'].includes(event.type)
    && typeof event.payload === 'string'
    && Number.isSafeInteger(event.sequence)
    && event.sequence > 0
    && Number.isSafeInteger(event.generation)
    && event.generation > 0
  );
}

function deliverSidecarEvent(callback, event) {
  try {
    callback(event);
  } catch {
    // One renderer consumer must not break delivery to the remaining
    // consumers or poison the preload IPC listener.
  }
}

function bufferSidecarEvent(event) {
  const eventChars = event.payload.length;
  if (eventChars > MAX_PENDING_SIDECAR_CHARS) return;
  pendingSidecarEvents.push(event);
  pendingSidecarChars += eventChars;
  while (
    pendingSidecarEvents.length > MAX_PENDING_SIDECAR_EVENTS
    || pendingSidecarChars > MAX_PENDING_SIDECAR_CHARS
  ) {
    const removed = pendingSidecarEvents.shift();
    pendingSidecarChars -= removed?.payload.length || 0;
  }
}

ipcRenderer.on(SIDECAR_EVENT_CHANNEL, (_e, event) => {
  if (!isValidSidecarEvent(event)) return;
  if (sidecarEventCallbacks.size === 0) {
    // Main can produce stdout immediately after mcp_spawn while renderer
    // modules are still evaluating. Keep a bounded preload-owned startup
    // queue so the first response/close cannot vanish before sidecarManager
    // subscribes.
    bufferSidecarEvent(event);
    return;
  }
  for (const callback of sidecarEventCallbacks) deliverSidecarEvent(callback, event);
});

const SPEECH_CHANNEL = 'abu:speech';
const SPEECH_EVENT_CHANNEL = 'abu:speech-event';
const SPEECH_ACTIONS = new Set(['status', 'prepare', 'cancel', 'delete', 'transcribe']);
// 150 s of 16 kHz mono PCM16 + header; the host re-validates the WAV itself.
const MAX_SPEECH_AUDIO_BYTES = 44 + 150 * 16000 * 2;
const speechEventCallbacks = new Set();

function invokeSpeech(action, request = {}) {
  if (!SPEECH_ACTIONS.has(action)) return Promise.reject(new Error('Speech: unsupported action'));
  if (action !== 'transcribe') {
    const source = request && typeof request.source === 'string' ? request.source : undefined;
    return ipcRenderer.invoke(SPEECH_CHANNEL, { action, request: source ? { source } : {} });
  }
  const audio = request && request.audio;
  if (!(audio instanceof Uint8Array) || audio.byteLength > MAX_SPEECH_AUDIO_BYTES) {
    return Promise.reject(new Error('Speech: audio must be a WAV byte array within the recording limit'));
  }
  const language = typeof request.language === 'string' ? request.language : 'auto';
  return ipcRenderer.invoke(SPEECH_CHANNEL, { action, request: { audio, language } });
}

const CLOUD_CHANNEL = 'abu:cloud';
const CLOUD_TAKEOVER_EVENT_CHANNEL = 'abu:cloud-takeover-event';
const CLOUD_ACTIONS = new Set([
  'operations.list', 'operations.get', 'operations.open', 'operations.lease', 'operations.send', 'operations.advance',
  'operations.uploadBegun', 'operations.newUpload', 'operations.packed', 'operations.received', 'operations.package', 'operations.finish',
  'operations.files', 'operations.offers', 'operations.closeOffer', 'operations.keepOffer', 'operations.editOffer', 'operations.saveOffer',
  'operations.withdraw', 'operations.shown', 'operations.keepAside', 'operations.leaveLine', 'operations.forget',
  'operations.openCopy', 'operations.copies', 'operations.closeCopy', 'operations.hadOther', 'operations.ran',
  'ops.get', 'inputs.list', 'inputs.owners', 'inputs.save', 'inputs.receive', 'inputs.keepFiles', 'inputs.confirm', 'inputs.decide', 'inputs.dispatch',
  'mirror.watch', 'interruptions.list', 'interruptions.dismiss',
  'localStep.lookup', 'localStep.begin', 'localStep.complete',
  'device.describe', 'server.get', 'server.forget', 'pair.register',
  'link.open', 'link.send', 'link.read', 'link.close', 'bulk.download', 'bulk.upload',
  'deviceSkills.list', 'deviceSkills.upload',
  'backup.choose', 'backup.receive', 'backup.finishSaving', 'backup.remove', 'backup.open', 'backup.upload', 'backup.close',
  'takeover.open', 'takeover.close',
  'library.snapshot', 'library.apply', 'migration.read', 'migration.save',
  'upload.scan', 'upload.speed', 'upload.speedTest', 'upload.prepare', 'upload.renew', 'upload.list', 'upload.update', 'upload.chunk', 'upload.forget',
  'upload.prepareTask', 'upload.prepareMove', 'upload.get', 'upload.attachment', 'upload.created', 'writeBack.folder', 'writeBack.list', 'writeBack.save', 'writeBack.forget', 'writeBack.chooseFolder', 'writeBack.inspect', 'writeBack.download',
  'writeBack.cached', 'writeBack.releaseDownload',
  'writeBack.place', 'writeBack.link', 'writeBack.remove', 'file.describe', 'file.send', 'file.chooseFolder', 'file.save', 'file.keep', 'file.keepPart', 'file.keepResult', 'file.copyConversation',
  'turnCopies.chooseFolder', 'turnCopies.assess', 'turnCopies.restore',
  'turnCopies.inspect', 'turnCopies.restoreTurns', 'turnCopies.restoreFile', 'turnCopies.settle',
]);
const cloudTakeoverEventCallbacks = new Set();

// Cloud server connection (electron/cloud/linkHost.cjs); the host validates every request.
function invokeCloud(action, request = {}) {
  if (!CLOUD_ACTIONS.has(action)) return Promise.reject(new Error('Cloud: unsupported action'));
  return ipcRenderer.invoke(CLOUD_CHANNEL, { action, request });
}

function subscribeCloudTakeoverEvents(callback) {
  if (typeof callback !== 'function') throw new TypeError('Cloud takeover event callback must be a function');
  cloudTakeoverEventCallbacks.add(callback);
  return () => cloudTakeoverEventCallbacks.delete(callback);
}

ipcRenderer.on(CLOUD_TAKEOVER_EVENT_CHANNEL, (_event, payload) => {
  for (const callback of cloudTakeoverEventCallbacks) {
    try { callback(payload); } catch { /* a renderer listener must not break the others */ }
  }
});

function subscribeSpeechEvents(callback) {
  if (typeof callback !== 'function') throw new TypeError('Speech event callback must be a function');
  speechEventCallbacks.add(callback);
  return () => speechEventCallbacks.delete(callback);
}

ipcRenderer.on(SPEECH_EVENT_CHANNEL, (_event, payload) => {
  for (const callback of speechEventCallbacks) {
    try { callback(payload); } catch { /* a renderer listener must not break the others */ }
  }
});

contextBridge.exposeInMainWorld('__TAURI_INTERNALS__', {
  invoke,
  transformCallback: (cb, once = false) => {
    const id = cbId++;
    callbacks.set(id, { cb, once });
    return id;
  },
  unregisterCallback: (id) => callbacks.delete(id),
  // Raw path (not an asset:// URL) — fine until file-backed asset loading (image
  // previews) lands in a later slice; then this needs a custom protocol.
  convertFileSrc: (p) => p,
  metadata: {
    currentWindow: { label: 'main' },
    currentWebview: { windowLabel: 'main', label: 'main' },
  },
});

contextBridge.exposeInMainWorld('__TAURI_OS_PLUGIN_INTERNALS__', ipcRenderer.sendSync('tauri:os-internals'));

// F1 host gate (src/core/sidecar/sidecarManager.ts) — tells the renderer the
// MAIN process already supervises sidecar liveness (electron/mcpBridge.cjs's
// heartbeat + `mcp-hung-*` event), so sidecarManager.ts must NOT also start
// its own renderer heartbeat. This global is exposed ONLY here (Electron) —
// under Tauri it's simply absent, which is exactly what tells sidecarManager
// to fall back to running its own renderer heartbeat.
// Which deep-link scheme this shell registered with the OS ('abu' packaged,
// 'abu-dev' unpackaged — see electron/deepLinkHost.cjs). Passed in via
// webPreferences.additionalArguments so it's readable synchronously here; the
// renderer needs it while assembling an OAuth `redirect_uri`, and getting that
// wrong sends the authorization code to a DIFFERENT Abu install.
function readDeepLinkScheme() {
  const flag = '--abu-deep-link-scheme=';
  // Every real preload has `process`. The preload-surface tests
  // (securityBoundary.test.cjs, ipcRawBody.test.cjs) evaluate this file in a
  // bare VM sandbox that withholds the Node globals on purpose, and the whole
  // bridge must stay constructible there — the same reason the localStorage
  // work above tolerates its global being absent. No flag and no `process`
  // land on the same production default below.
  const argv = typeof process === 'undefined' ? [] : process.argv;
  const arg = argv.find(a => a.startsWith(flag));
  const value = arg ? arg.slice(flag.length) : '';
  // Only ever the two schemes the shell can register; anything else falls back
  // to the production scheme rather than propagating a bogus redirect_uri.
  return value === 'abu-dev' || value === 'abu' ? value : 'abu';
}

// Which system material main gave this window ('vibrancy' | 'mica' | 'none').
// The preload-surface tests evaluate this file without `process`; no flag there
// means no material, which is also what a plain browser page has.
function readWindowMaterial() {
  const flag = '--abu-window-material=';
  const argv = typeof process === 'undefined' ? [] : process.argv;
  const arg = argv.find(a => a.startsWith(flag));
  if (!arg) return 'none';
  const value = arg.slice(flag.length);
  if (value !== 'vibrancy' && value !== 'mica' && value !== 'none') {
    throw new Error(`Unknown window material: ${value}`);
  }
  return value;
}

let quitParticipant = null;
let quitRequest = null;
ipcRenderer.on('abu:quit-prepare', async (_event, id) => {
  if (!quitParticipant || (quitRequest && !quitRequest.failed)) throw new Error('Exit preparation participant is unavailable');
  const previous = quitRequest;
  const request = { id, cancelled: false, failed: false, release: null, cancel: null, inert: previous?.inert ?? document.body.inert };
  quitRequest = request;
  document.body.inert = true;
  const release = () => {
    request.release?.();
    if (quitRequest === request) {
      document.body.inert = request.inert;
      quitRequest = null;
    }
  };
  const onCancel = callback => {
    if (typeof callback !== 'function') throw new Error('Exit cancellation requires a callback');
    request.cancel = callback;
    if (request.cancelled) callback();
  };
  const preparation = quitParticipant(onCancel);
  // A retry acquires its task barrier before releasing the failed attempt's.
  previous?.cancel?.();
  previous?.release?.();
  const [result] = await Promise.allSettled([preparation]);
  request.failed = result.status === 'rejected';
  if (result.status === 'fulfilled') request.release = result.value;
  if (request.cancelled) { release(); return; }
  const accepted = await ipcRenderer.invoke('abu:quit-ack', { id, success: result.status === 'fulfilled' });
  if (!accepted || request.cancelled) { request.cancel?.(); release(); }
});
ipcRenderer.on('abu:quit-cancel', (_event, id) => {
  if (!quitRequest || quitRequest.id !== id) return;
  quitRequest.cancelled = true;
  quitRequest.cancel?.();
  quitRequest.release?.();
  document.body.inert = quitRequest.inert;
  quitRequest = null;
});

contextBridge.exposeInMainWorld('__ABU_SHELL__', {
  registerQuitParticipant: async (participant, failureMessage, dialogText) => {
    if (typeof participant !== 'function' || quitParticipant) throw new Error('Invalid exit preparation participant');
    quitParticipant = participant;
    await ipcRenderer.invoke('abu:quit-register', failureMessage, dialogText);
  },
  mainSupervisesSidecar: true,
  deepLinkScheme: readDeepLinkScheme(),
  windowMaterial: readWindowMaterial(),
  pluginAuthor: (action, request) => ipcRenderer.invoke('abu:plugin-author', { action, request }),
  // App pages: the renderer names an app and a nav item, never a URL (appPageHost.cjs).
  appPage: (action, request) => ipcRenderer.invoke('abu:app-page', { action, request }),
  pluginSnapshot: (action, request) => ipcRenderer.invoke('abu:plugin-snapshot', { action, request }),
  pluginRegistry: (action, request) => ipcRenderer.invoke('abu:plugin-registry', { action, request }),
  // Voice input: OS microphone consent status + opening its privacy page (microphonePermissions.cjs).
  microphone: (action) => ipcRenderer.invoke('abu:microphone', { action }),
  // Voice input: model status/download and transcription (speechHost.cjs).
  speech: invokeSpeech,
  subscribeSpeechEvents,
  cloud: invokeCloud,
  subscribeCloudTakeoverEvents,
  pluginOperation: (action, request) => ipcRenderer.invoke('abu:plugin-operation', { action, request }),
  fileOperation: (action, request) => ipcRenderer.invoke('abu:file-operation', { action, request }),
  mediaOperation: (action, request) => ipcRenderer.invoke('abu:media', { action, request }),
  conversationBranch: (action, request) => ipcRenderer.invoke('abu:conversation-branch', { action, request }),
  canonicalizePathForPolicy: (path, followFinalSymlink = true) => ipcRenderer.invoke(
    FS_CANONICALIZE_FOR_POLICY_CHANNEL,
    { path, followFinalSymlink },
  ),
  inspectPathNameComparison: (path, followFinalSymlink = true) => ipcRenderer.invoke(
    FS_NAME_COMPARISON_CHANNEL,
    { path, followFinalSymlink },
  ),
  // Chromium no longer exposes File.path. Keep the bridge deliberately narrow:
  // the renderer can resolve only a File object the user already dragged in.
  getPathForFile: (file) => webUtils.getPathForFile(file),
  saveImageAttachment: invokeSaveImageAttachment,
  authorizeUserAttachment: invokeAuthorizeUserAttachment,
  selectUserAttachments: invokeSelectUserAttachments,
  readUserAttachment: invokeReadUserAttachment,
  releaseUserAttachment: invokeReleaseUserAttachment,
  persistDelegatedMedia: invokePersistDelegatedMedia,
  readDelegatedMedia: invokeReadDelegatedMedia,
  subscribeSidecarEvents: (callback) => {
    if (typeof callback !== 'function') {
      throw new Error('subscribeSidecarEvents requires a callback');
    }
    sidecarEventCallbacks.add(callback);
    if (pendingSidecarEvents.length > 0) {
      const queued = pendingSidecarEvents.splice(0);
      pendingSidecarChars = 0;
      for (const event of queued) deliverSidecarEvent(callback, event);
    }
    return () => sidecarEventCallbacks.delete(callback);
  },
  getSidecarBridgeSnapshot: (afterSequence = 0) => ipcRenderer.invoke(
    SIDECAR_BRIDGE_STATE_CHANNEL,
    {
      afterSequence: Number.isSafeInteger(afterSequence) && afterSequence >= 0
        ? afterSequence
        : 0,
    },
  ),
  recordRuntimeEvent: (event) => ipcRenderer.send(RUNTIME_EVENT_CHANNEL, safeArgs(event)),
  getRuntimeDiagnostics: () => ipcRenderer.invoke(RUNTIME_DIAGNOSTICS_CHANNEL),
});

// unlisten() calls this SYNCHRONOUSLY before invoking `plugin:event|unlisten`
// — must exist or unlisten throws before the real unlisten reaches main. No-op:
// main is the authoritative registry (tauriHost.cjs `subscriptions`), removed
// there via the `plugin:event|unlisten` invoke that follows.
contextBridge.exposeInMainWorld('__TAURI_EVENT_PLUGIN_INTERNALS__', {
  unregisterListener: () => {},
});

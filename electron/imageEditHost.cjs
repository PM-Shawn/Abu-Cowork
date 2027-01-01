'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const sharp = require('sharp');
const { createMediaJobHost } = require('./mediaJobHost.cjs');
const {
  buildImageEditRequest, imageEditCapabilities, imageEditFileName, imageEditPrompt, imageEditRequestSchema, imageEditSubmissionSchema,
  imageLayerSvg, MAX_IMAGE_EDIT_PROMPT_CHARS,
} = require('./generated/mediaRuntime.cjs');
const { MAX_SOURCE_PIXELS, MAX_SOURCE_BYTES } = require('./mediaCaptureStore.cjs');
const { writeImageAtomically } = require('./imageSaveHost.cjs');
const MAX_RESPONSE_BYTES = 70 * 1024 * 1024;
const MAX_EDIT_DATA_BYTES = 4 * 1024 * 1024;

/** An edit the person submits and what the chosen image service can do, once both are checked. */
function checkSubmission(input, backend) {
  if (Buffer.byteLength(JSON.stringify(input), 'utf8') > MAX_EDIT_DATA_BYTES) throw new Error('Image editing data exceeds the supported memory budget');
  const submission = imageEditSubmissionSchema.parse(input);
  if (!backend || typeof backend.id !== 'string' || typeof backend.apiKey !== 'string' || !backend.apiKey.trim()) throw new Error('Image service credentials are unavailable');
  if (!/^[\x21-\x7e]+$/.test(backend.apiKey)) throw new Error('Image service credentials contain unsupported characters');
  const capability = imageEditCapabilities(backend);
  if (!capability.whole || !backend.apiKey) throw new Error('Image editing requires a configured supported service');
  if ((submission.comments.length && !capability.comments) || (submission.markup.length && !capability.markup)) throw new Error('The image service does not support these editing instructions');
  const { source } = submission;
  if (source.kind !== 'source' || submission.sourceCaptureId !== source.fileRef.captureId || submission.sourceDigest !== source.fileRef.contentDigest) throw new Error('Image source does not match its capture');
  return { submission, capability };
}

/** The pictures an edit adds to its source image: the marks or the annotated reference, and the selection. */
async function renderLayers(submission, source, backend, capability) {
  const { width, height } = source.attachment;
  if (source.bytes.length > capability.maxBytes) throw new Error('Image attachment exceeds the service limit');
  if (width * height > capability.maxPixels) throw new Error('Image dimensions exceed the service limit');
  if (backend.vendor === 'volcengine' && (width <= 14 || height <= 14 || width / height < 1 / 16 || width / height > 16)) {
    throw new Error('Image dimensions are outside the service limits');
  }
  const base = { ...submission, source: source.attachment };
  const byReference = capability.markupTransport === 'reference';
  let mask;
  if (submission.region.length > 0) {
    const bytes = await sharp(Buffer.from(imageLayerSvg(base, 'mask'))).png().toBuffer();
    const stats = await sharp(bytes).ensureAlpha().stats();
    if (stats.channels[3].min < 255) mask = bytes;
  }
  if (mask && !capability.region) throw new Error('The image service does not support these editing instructions');
  const hasMarks = submission.markup.length > 0 || submission.comments.length > 0 || (Boolean(mask) && byReference);
  const useReference = hasMarks && (Boolean(mask) || byReference);
  if (imageEditPrompt(submission, useReference, byReference && Boolean(mask)).length > MAX_IMAGE_EDIT_PROMPT_CHARS) throw new Error('Image instructions exceed the service limit');
  const layers = [];
  if (hasMarks) {
    const overlay = await sharp(Buffer.from(imageLayerSvg(base, byReference ? 'reference' : 'markup'))).png().toBuffer();
    layers.push(useReference
      ? { kind: 'reference', bytes: await sharp(source.bytes).composite([{ input: overlay }]).png().toBuffer() }
      : { kind: 'markup', bytes: overlay });
  }
  if (mask) layers.push({ kind: 'mask', bytes: mask });
  for (const layer of layers) if (layer.bytes.length > capability.maxBytes) throw new Error('Image attachment exceeds the service limit');
  return layers;
}

async function readImageResponse(response) {
  if (!response.body) throw new Error('Image service returned an empty response');
  const reader = response.body.getReader();
  const parts = [];
  let length = 0;
  try {
    while (true) {
      const item = await reader.read();
      if (item.done) break;
      length += item.value.length;
      if (length > MAX_RESPONSE_BYTES) throw new Error('Image response exceeds the supported size');
      parts.push(item.value);
    }
    return JSON.parse(Buffer.concat(parts).toString('utf8'));
  } finally { await reader.cancel(); reader.releaseLock(); }
}

function createImageEditHost({ root, scope, captures, assertConversation, assertCapacity, onChange }) {
  const jobs = createMediaJobHost({ root: path.join(root, 'jobs'), scope, assertConversation, onChange, hasSavedResponse });
  const backends = new Map();
  const preparing = new Map();
  const requestKey = request => `${request.conversationId}\0${request.id}`;
  const resultDirectory = request => path.join(root, 'results', createHash('sha256').update(request.conversationId).digest('hex'), createHash('sha256').update(request.id).digest('hex'));
  function hasSavedResponse(request) {
    const directory = resultDirectory(request);
    const filePath = path.join(directory, 'received.json');
    if (!fs.existsSync(filePath)) return false;
    if (fs.realpathSync(directory) !== path.resolve(directory)) throw new Error('Image result directory changed');
    const stats = fs.lstatSync(filePath);
    if (!stats.isFile() || stats.size > MAX_RESPONSE_BYTES) throw new Error('Saved image response is invalid');
    return true;
  }
  function resultFolder(request) {
    assertConversation(request.conversationId);
    const directory = resultDirectory(request);
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (fs.realpathSync(directory) !== path.resolve(directory)) throw new Error('Image result directory changed');
    return directory;
  }

  async function saveResult(request, json, reservation) {
    assertConversation(request.conversationId);
    if (!Array.isArray(json.data) || json.data.length !== 1 || typeof json.data[0].b64_json !== 'string'
      || !/^[A-Za-z0-9+/]+={0,2}$/.test(json.data[0].b64_json)) throw new Error('Image service returned no valid image');
    const { data, info } = await sharp(Buffer.from(json.data[0].b64_json, 'base64'), { limitInputPixels: MAX_SOURCE_PIXELS }).autoOrient().png().toBuffer({ resolveWithObject: true });
    assertConversation(request.conversationId);
    if (data.length > MAX_SOURCE_BYTES) throw new Error('Image result exceeds the supported size');
    if (reservation) reservation.consume(data.length);
    else assertCapacity?.(request.conversationId, data.length);
    const directory = resultFolder(request);
    const filePath = path.join(directory, 'image.png');
    writeImageAtomically(filePath, data);
    return [{
      schemaVersion: 1, id: `image-result:${request.id}`, conversationId: request.conversationId,
      messageId: `image-result:${request.id}`, kind: 'image', mimeType: 'image/png',
      fileRef: { originalPath: filePath, contentDigest: createHash('sha256').update(data).digest('hex') },
      byteLength: data.length, width: info.width, height: info.height,
      groupId: request.id, order: 0, parentArtifactId: request.sourceArtifactId, editRequestId: request.id,
    }];
  }

  async function execute(request, progress) {
    const backend = backends.get(requestKey(request));
    if (!backend) throw new Error('Image service must be selected again');
    const capability = imageEditCapabilities(backend);
    if (!capability.whole || capability.profileVersion !== request.capabilityVersion) throw new Error('Image editing is unavailable for this service');
    const images = {};
    for (const attachment of request.attachmentRefs) {
      if (backend.vendor === 'volcengine' && attachment.kind === 'mask') continue;
      const read = await captures.read(request.conversationId, attachment.fileRef);
      if (read.bytes.length > capability.maxBytes) throw new Error('Image attachment exceeds the service limit');
      images[attachment.kind] = `data:image/png;base64,${read.bytes.toString('base64')}`;
    }
    const { url, body } = buildImageEditRequest(backend, request, images);
    assertConversation(request.conversationId);
    const unknown = error => { error.submissionUnknown = true; throw error; };
    const reservation = assertCapacity?.reserve(request.conversationId, MAX_RESPONSE_BYTES + MAX_SOURCE_BYTES);
    try {
    const response = await fetch(url, {
      method: 'POST', redirect: 'error', headers: { Authorization: `Bearer ${backend.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body), signal: AbortSignal.any([progress.signal, AbortSignal.timeout(10 * 60 * 1000)]),
    }).then(value => value, unknown);
    if (!response.ok) {
      await response.body?.cancel();
      const error = new Error(`Image service returned HTTP ${response.status}`);
      if (response.status >= 500) error.submissionUnknown = true;
      throw error;
    }
    const json = await readImageResponse(response).then(value => value, unknown);
    assertConversation(request.conversationId);
    const directory = resultFolder(request);
    const received = JSON.stringify(json);
    if (reservation) reservation.consume(Buffer.byteLength(received));
    writeImageAtomically(path.join(directory, 'received.json'), Buffer.from(received));
    progress.saving();
    const artifacts = await saveResult(request, json, reservation);
    return artifacts;
    } finally { reservation?.release(); }
  }

  function requestOf(input, source, attachmentRefs, backend, capability) {
    return imageEditRequestSchema.parse({
      schemaVersion: 1, id: input.id, scope, conversationId: input.conversationId, messageId: input.messageId,
      sourceArtifactId: input.sourceArtifactId, sourceCaptureId: source.attachment.fileRef.captureId,
      sourceDigest: source.attachment.fileRef.contentDigest, prompt: input.prompt, comments: input.comments,
      markup: input.markup, region: input.region, attachmentRefs,
      backendId: backend.id, capabilityVersion: capability.profileVersion,
    });
  }

  /**
   * The edit of a message for a cloud task. Its pictures are written into `directory`, where they
   * wait for their upload, also over a restart; the server sends the edit, so this computer keeps
   * no job of it.
   */
  async function prepareCloud(draft, backend, directory) {
    const { submission, capability } = checkSubmission(draft, backend);
    const { conversationId } = submission;
    const source = await captures.read(conversationId, submission.source.fileRef);
    const layers = await renderLayers(submission, source, backend, capability);
    const pictures = [{ kind: 'source', bytes: source.bytes }, ...layers];
    assertConversation(conversationId);
    assertCapacity?.(conversationId, pictures.reduce((total, { bytes }) => total + bytes.length, 0));
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (fs.realpathSync(directory) !== path.resolve(directory)) throw new Error('Image edit directory changed');
    const { width, height } = source.attachment;
    let written = false;
    try {
      const attachments = pictures.map(({ kind, bytes }) => {
        const originalPath = path.join(directory, imageEditFileName(kind));
        writeImageAtomically(originalPath, bytes);
        return {
          kind, mimeType: 'image/png', width, height, byteLength: bytes.length,
          fileRef: {
            originalPath, contentDigest: createHash('sha256').update(bytes).digest('hex'),
            ...(kind === 'source' ? { captureId: source.attachment.fileRef.captureId } : {}),
          },
        };
      });
      const request = requestOf(submission, source, attachments, backend, capability);
      written = true;
      return { request, files: attachments.map(({ fileRef }) => fileRef.originalPath) };
    } finally {
      if (!written) fs.rmSync(directory, { recursive: true, force: true });
    }
  }

  /**
   * Prepares the edit `cloud`, made for a cloud task, to be carried out here: a request with an id
   * of its own and the same instructions. `readPicture` reads one of its pictures, which stay as they are.
   */
  async function adoptCloud(cloud, backend, readPicture) {
    const { conversationId } = cloud;
    const capability = imageEditCapabilities(backend);
    if (!backend?.apiKey || !capability.whole || backend.id !== cloud.backendId || capability.profileVersion !== cloud.capabilityVersion) {
      throw new Error('The image service this edit was made for is not available on this computer');
    }
    const attachments = [];
    let prepared = false;
    try {
      for (const { kind, width, height, fileRef } of cloud.attachmentRefs) {
        const bytes = await readPicture(fileRef);
        if (createHash('sha256').update(bytes).digest('hex') !== fileRef.contentDigest) throw new Error(`The ${kind} image of this edit has changed`);
        attachments.push(captures.store(conversationId, fileRef.originalPath, kind, bytes, width, height));
      }
      const source = attachments.find(({ kind }) => kind === 'source');
      const request = requestOf({ ...cloud, id: randomUUID() }, { attachment: source }, attachments, backend, capability);
      assertConversation(conversationId);
      const record = jobs.prepare(request);
      prepared = true;
      backends.set(requestKey(request), { ...backend });
      for (const attachment of attachments) captures.retain(conversationId, attachment.fileRef);
      return record;
    } finally {
      if (!prepared) for (const attachment of attachments) captures.release(conversationId, attachment.fileRef);
    }
  }

  async function prepare(draft, backend) {
      const { submission: input, capability } = checkSubmission(draft, backend);
      const existing = jobs.find(input.conversationId, input.id);
      if (existing) {
        const request = existing.request;
        if (request.messageId !== input.messageId || request.sourceArtifactId !== input.sourceArtifactId
          || request.sourceCaptureId !== input.sourceCaptureId || request.sourceDigest !== input.sourceDigest
          || request.backendId !== backend.id || request.capabilityVersion !== capability.profileVersion
          || request.prompt !== input.prompt || !isDeepStrictEqual(request.comments, input.comments)
          || !isDeepStrictEqual(request.markup, input.markup) || !isDeepStrictEqual(request.region, input.region)) {
          throw new Error('Media request id already names different instructions');
        }
        if (request.attachmentRefs[0].fileRef.originalPath !== input.source.fileRef.originalPath) throw new Error('Image source does not match its capture');
        backends.set(requestKey(request), { ...backend });
        return existing;
      }
      const source = await captures.read(input.conversationId, input.source.fileRef);
      const layers = await renderLayers(input, source, backend, capability);
      const attachments = [source.attachment];
      const { width, height } = source.attachment;
      let prepared = false;
      try {
      for (const { kind, bytes } of layers) {
        attachments.push(captures.store(input.conversationId, input.source.fileRef.originalPath, kind, bytes, width, height));
      }
      const request = requestOf(input, source, attachments, backend, capability);
      assertConversation(input.conversationId);
      backends.set(requestKey(request), { ...backend });
      const record = jobs.prepare(request);
      prepared = true;
      for (const attachment of attachments) captures.retain(input.conversationId, attachment.fileRef);
      return record;
      } finally {
        if (!prepared) for (const attachment of attachments.slice(1)) captures.release(input.conversationId, attachment.fileRef);
      }
  }

  return {
    jobs,
    prepareCloud,
    adoptCloud,
    discardPrepared(conversationId, requestId) {
      jobs.discardPrepared(conversationId, requestId);
      backends.delete(requestKey({ conversationId, id: requestId }));
    },
    async prepare(input, backend) {
      const key = requestKey(input);
      const previous = preparing.get(key);
      const pending = (previous ? previous.then(() => prepare(input, backend)) : prepare(input, backend));
      preparing.set(key, pending);
      try { return await pending; }
      finally { if (preparing.get(key) === pending) preparing.delete(key); }
    },
    execute(conversationId, requestId) {
      return jobs.start(conversationId, requestId, execute).then(record => {
        if (record.job.generationState === 'completed') {
          backends.delete(requestKey(record.request));
          fs.rmSync(path.join(resultDirectory(record.request), 'received.json'), { force: true });
        }
        return record;
      });
    },
    retrySave(conversationId, requestId) {
      return jobs.retrySave(conversationId, requestId, async request => {
        const directory = resultFolder(request);
        let json;
          const descriptor = fs.openSync(path.join(directory, 'received.json'), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
          try {
            if (fs.fstatSync(descriptor).size > MAX_RESPONSE_BYTES) throw new Error('Image response exceeds the supported size');
            json = JSON.parse(fs.readFileSync(descriptor, 'utf8'));
          } finally { fs.closeSync(descriptor); }
        const artifacts = await saveResult(request, json);
        return artifacts;
      }).then(record => {
        backends.delete(requestKey(record.request));
        fs.rmSync(path.join(resultDirectory(record.request), 'received.json'), { force: true });
        return record;
      });
    },
    forget(conversationId) {
      jobs.forget(conversationId);
      for (const key of backends.keys()) if (key.startsWith(`${conversationId}\0`)) backends.delete(key);
      fs.rmSync(path.join(root, 'results', createHash('sha256').update(conversationId).digest('hex')), { recursive: true, force: true });
    },
  };
}

module.exports = { createImageEditHost, readImageResponse, MAX_RESPONSE_BYTES };

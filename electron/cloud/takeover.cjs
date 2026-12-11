'use strict';

const { ScreencastFrameHeaderSchema } = require('../../protocol/src/screencast.ts');

/** A bulk stream carries a header line and exactly size JPEG bytes per frame. */
async function* readScreenFrames(stream, chunkSize, maxLineBytes) {
  let pending = Buffer.alloc(0);
  for (;;) {
    const parts = [];
    let length = 0;
    for (;;) {
      if (!pending.length) {
        const bytes = await stream.read(chunkSize);
        if (bytes === null && !length) return;
        if (!bytes?.length) throw new Error('Incomplete screen frame header');
        pending = Buffer.from(bytes);
      }
      const end = pending.indexOf(10);
      const part = end < 0 ? pending : pending.subarray(0, end);
      length += part.length;
      if (length > maxLineBytes) throw new Error('Screen frame header exceeds the line limit');
      parts.push(part);
      pending = pending.subarray(end < 0 ? pending.length : end + 1);
      if (end >= 0) break;
    }
    const header = ScreencastFrameHeaderSchema.parse(JSON.parse(Buffer.concat(parts, length).toString('utf8')));
    const jpeg = Buffer.alloc(header.size);
    let offset = pending.copy(jpeg);
    pending = pending.subarray(offset);
    while (offset < jpeg.length) {
      const bytes = await stream.read(Math.min(chunkSize, jpeg.length - offset));
      if (!bytes?.length || bytes.length > jpeg.length - offset) throw new Error('Incomplete or invalid screen frame body');
      jpeg.set(bytes, offset);
      offset += bytes.length;
    }
    yield { header, jpeg };
  }
}

module.exports = { readScreenFrames };

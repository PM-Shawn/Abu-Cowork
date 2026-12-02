/**
 * Convert a Uint8Array to a base64 string without spreading all bytes at once.
 * The naive `btoa(String.fromCharCode(...bytes))` throws RangeError for arrays
 * larger than ~64 KB because it exceeds the maximum call-stack argument limit.
 */
export function uint8ArrayToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 8192;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.slice(i, i + chunkSize));
  }
  return btoa(binary);
}

/**
 * Decode a base64 string into a Uint8Array. Inverse of {@link uint8ArrayToBase64}.
 * Throws if the input isn't valid base64 — callers must guard.
 */
export function base64ToUint8Array(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/** Whether `err` is what `atob` throws for input that is not Base64 (a DOMException named InvalidCharacterError). */
export function isInvalidBase64Error(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { name?: unknown }).name === 'InvalidCharacterError';
}

const BASE64_SPACE = /[\t\n\f\r ]/;

/**
 * Whether `atob` would decode the whole of `data`, without decoding it: only
 * alphabet characters and ASCII whitespace, at most two `=` at the very end,
 * and a length (whitespace aside) a Base64 text can have. Two linear scans and
 * no copy for data that is valid, so megabytes of picture data can be checked
 * on every request.
 */
export function isDecodableBase64(data: string): boolean {
  const end = data.search(/[^A-Za-z0-9+/\t\n\f\r ]/);
  const padding = end < 0 ? '' : data.slice(end).replace(/[\t\n\f\r ]/g, '');
  if (padding !== '' && padding !== '=' && padding !== '==') return false;
  const body = end < 0 ? data : data.slice(0, end);
  const length = BASE64_SPACE.test(body) ? body.replace(/[\t\n\f\r ]/g, '').length : body.length;
  // With padding the padded length is a multiple of 4; without, only a remainder of 1 is impossible.
  return padding ? (length + padding.length) % 4 === 0 : length % 4 !== 1;
}

/**
 * The start of Base64 `data`, about `chars` characters of it, in a form `atob` decodes by
 * itself: whitespace removed (so a cut never depends on where the line breaks fall), padding
 * left off, and one character dropped when the cut would end on the first character of a
 * group of four. For data `isDecodableBase64` accepts, `atob` never refuses the result, and
 * what it decodes to is a prefix of what the whole data decodes to.
 */
export function base64Start(data: string, chars: number): string {
  let end = Math.min(chars, data.length);
  let cut = data.slice(0, end);
  if (BASE64_SPACE.test(cut)) {
    cut = cut.replace(/[\t\n\f\r ]/g, '');
    // Make up for the whitespace taken out, so a wrapped text is read as far as an unwrapped one.
    while (cut.length < chars && end < data.length) {
      const more = data.slice(end, end + chars - cut.length);
      end += more.length;
      cut += more.replace(/[\t\n\f\r ]/g, '');
    }
  }
  const padding = cut.indexOf('=');
  if (padding >= 0) cut = cut.slice(0, padding);
  return cut.length % 4 === 1 ? cut.slice(0, -1) : cut;
}

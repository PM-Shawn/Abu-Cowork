import { createPrivateKey, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { base32, base32nopad, base64urlnopad } from '@scure/base';

// z-base-32, the text form iroh uses for EndpointIds, groups bits exactly as RFC 4648 Base32
// without padding and differs only in the alphabet.
const RFC4648 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const ZBASE32 = 'ybndrfg8ejkmcpqxot1uwisza345h769';
const toZ = new Map([...RFC4648].map((symbol, index) => [symbol, ZBASE32[index]]));
const fromZ = new Map([...ZBASE32].map((symbol, index) => [symbol, RFC4648[index]]));

export function zbase32Encode(bytes: Uint8Array): string {
  return [...base32nopad.encode(bytes)].map((symbol) => toZ.get(symbol)!).join('');
}

export function zbase32Decode(text: string): Uint8Array {
  return base32nopad.decode([...text].map((symbol) => {
    const mapped = fromZ.get(symbol);
    if (!mapped) throw new Error('Invalid z-base-32 text');
    return mapped;
  }).join(''));
}

export interface Ed25519Key {
  /** 32-byte seed; iroh's `SecretKey` bytes. */
  seed: Uint8Array;
  publicKey: Uint8Array;
}

export function generateEd25519(): Ed25519Key {
  const { privateKey } = generateKeyPairSync('ed25519');
  const jwk = privateKey.export({ format: 'jwk' });
  return { seed: base64urlnopad.decode(jwk.d!), publicKey: base64urlnopad.decode(jwk.x!) };
}

/** Secrets store the key as seed ‖ public key. */
export function packKey(key: Ed25519Key): Uint8Array {
  const packed = new Uint8Array(64);
  packed.set(key.seed, 0);
  packed.set(key.publicKey, 32);
  return packed;
}

export function unpackKey(packed: Uint8Array): Ed25519Key {
  if (packed.length !== 64) throw new Error('Expected a packed Ed25519 key of 64 bytes');
  return { seed: packed.slice(0, 32), publicKey: packed.slice(32) };
}

function privateKey(key: Ed25519Key): KeyObject {
  return createPrivateKey({
    key: { kty: 'OKP', crv: 'Ed25519', d: base64urlnopad.encode(key.seed), x: base64urlnopad.encode(key.publicKey) },
    format: 'jwk',
  });
}

export function signWith(key: Ed25519Key, data: Uint8Array): Uint8Array {
  return new Uint8Array(sign(null, data, privateKey(key)));
}

export function endpointIdOf(publicKey: Uint8Array): string {
  return zbase32Encode(publicKey);
}

/** Subdomain label: the first 16 characters of the lowercase RFC 4648 Base32 form of the address key (tech plan §7). */
export function addressLabelOf(publicKey: Uint8Array): string {
  return base32.encode(publicKey).slice(0, 16).toLowerCase();
}

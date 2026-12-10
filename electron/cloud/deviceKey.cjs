'use strict';

/**
 * This computer's Ed25519 device key (an iroh SecretKey). Its public half is the
 * EndpointId the server registers at pairing; the seed stays in the secret store
 * (tech plan §6, "设备凭证").
 */

const DEVICE_KEY_SECRET = 'cloud:deviceKey';

/**
 * @param {{ get(key: string): string | null, set(key: string, value: string): void, delete(key: string): void, unreadable(key: string): boolean }} secrets
 * @param {{ generateSecretKey(): Uint8Array }} native
 */
function createDeviceKeyStore(secrets, native) {
  return {
    /** Returns the stored seed, generating one the first time. */
    load() {
      // A key the system keychain can no longer decrypt is not replaced silently: the
      // server knows this computer by that key.
      if (secrets.unreadable(DEVICE_KEY_SECRET)) throw new Error('The cloud device key cannot be read from the system keychain');
      const stored = secrets.get(DEVICE_KEY_SECRET);
      if (stored !== null) {
        const seed = Buffer.from(stored, 'base64');
        if (seed.length !== 32) throw new Error('Stored cloud device key is not 32 bytes');
        return new Uint8Array(seed);
      }
      const seed = native.generateSecretKey();
      secrets.set(DEVICE_KEY_SECRET, Buffer.from(seed).toString('base64'));
      return seed;
    },
    /** Forgetting the server also drops the key, so a later pairing starts as a new device. */
    forget() {
      secrets.delete(DEVICE_KEY_SECRET);
    },
  };
}

module.exports = { DEVICE_KEY_SECRET, createDeviceKeyStore };

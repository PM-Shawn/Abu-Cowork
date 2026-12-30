import { createPublicKey } from 'node:crypto';

declare const __ABU_RELEASE_PUBLIC_KEY__: string;
declare const __ABU_RELEASE_GLOBAL__: string;
declare const __ABU_RELEASE_CN__: string;

export function releaseConfiguration() {
  if (typeof __ABU_RELEASE_PUBLIC_KEY__ === 'undefined') return undefined;
  const key = Buffer.from(__ABU_RELEASE_PUBLIC_KEY__, 'base64');
  return {
    publicKey: createPublicKey({ key, format: 'der', type: 'spki' }),
    base: new URL((process.env.ABU_MIRROR === 'cn' ? __ABU_RELEASE_CN__ : __ABU_RELEASE_GLOBAL__) + '/'),
  };
}

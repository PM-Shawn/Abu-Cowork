import { createRequire } from 'node:module';

// `@abu/link-native` is a CommonJS module that picks its `.node` binary at run time, so its
// exports are not visible to ESM named imports; the bundled server loads it through require.
export const native = createRequire(import.meta.url)('@abu/link-native') as typeof import('@abu/link-native');

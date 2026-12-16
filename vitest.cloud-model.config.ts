import { configDefaults, type ViteUserConfig } from 'vitest/config';

// `npm run check:cloud-model`: the exhaustive searches of the cloud conversation model in
// `protocol/src/model/search/`. They are pure computation over the model and are kept out of `npm test`
// for their time; `verify:full` and the CI `cloud-model` job run them. Each file is one shard of a search
// and takes about a minute or less alone; two workers keep memory bounded and every file well within its timeout.
export default {
  test: {
    environment: 'node',
    include: ['protocol/src/model/search/**/*.contract.test.ts'],
    exclude: [...configDefaults.exclude],
    reporters: ['default'],
    maxWorkers: 2,
    testTimeout: 180_000,
  },
} satisfies ViteUserConfig;

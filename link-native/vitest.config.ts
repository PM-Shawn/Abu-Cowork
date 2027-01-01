import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: { include: ['link-native/__test__/*.integration.test.ts'], testTimeout: 30_000 },
})

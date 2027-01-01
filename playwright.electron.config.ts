import { defineConfig } from '@playwright/test';

/**
 * Playwright config for the REAL-Electron-app E2E smoke suite
 * (`tests/e2e/smoke.spec.ts`), kept separate from:
 *   - `playwright.config.ts` (testDir `./e2e`) — drives the Vite dev server
 *     over `page.goto()`, not a real Electron launch.
 *   - `vitest.config.ts` — unit/integration tests.
 *
 * No `webServer`/`baseURL` here: each test launches its own Electron process
 * directly via `_electron.launch()` (see tests/e2e/electronHelpers.ts).
 */
export default defineConfig({
  testDir: './tests/e2e',
  // Only Playwright specs. The directory also holds `-r` instrumentation and
  // its node:test unit test (mainProcessRecorderCore.test.cjs), which
  // Playwright's default testMatch (`**/*.@(spec|test).*`) would otherwise
  // load — and thereby execute — during collection.
  testMatch: '**/*.spec.ts',
  projects: [
    {
      name: 'electron',
      testIgnore: ['cloud/**', ...(process.env.ABU_BUILD_TARGET === 'enterprise' ? [] : ['**/app-enterprise.spec.ts'])],
    },
    // The specs that run a real server (`abu` daemon on the local Docker, tests/e2e/cloud/cloudHelpers.ts).
    // `npm run test:e2e:cloud` runs them on a computer with Docker; the e2e-electron CI runners have none.
    { name: 'cloud', testDir: './tests/e2e/cloud' },
  ],
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: 0,
  workers: 1,
  timeout: 90_000,
  globalSetup: './tests/e2e/global-setup.ts',
  reporter: [['list']],
  use: {
    trace: 'retain-on-failure',
  },
  // Visual baselines live next to the specs and are produced on the CI macOS runner
  // (the only place they are compared; local font rendering differs).
  snapshotPathTemplate: '{testDir}/__screenshots__/{testFilePath}/{arg}{ext}',
  expect: {
    toHaveScreenshot: { animations: 'disabled', caret: 'hide', maxDiffPixelRatio: 0.01 },
  },
});

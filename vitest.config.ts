import { configDefaults, type ViteUserConfig } from 'vitest/config';
import path from 'path';
import { version as packageVersion } from './package.json';

const __dirname = import.meta.dirname;

// The native and enterprise suites supply their own file lists.
export const baseConfig = {
  resolve: {
    alias: [
      { find: '@', replacement: path.resolve(__dirname, './src') },
      // Runtime loads this alias dynamically. Default tests exercise the OSS
      // contract stub; enterprise tests override it with the private sibling.
      { find: '@enterprise-modules', replacement: path.resolve(__dirname, './src/enterprise-modules-stub') },
      // Prevent vitest from trying to resolve MCP SDK (Node.js only)
      // Specific subpaths must come before the generic prefix
      { find: '@modelcontextprotocol/sdk/client/index.js', replacement: path.resolve(__dirname, './src/test/__mocks__/mcp.ts') },
      { find: '@modelcontextprotocol/sdk/client/stdio.js', replacement: path.resolve(__dirname, './src/test/__mocks__/mcp.ts') },
      // A run's HTTP connectors connect from the daemon with these transports, and the
      // daemon tests reach a real MCP server over HTTP with them.
      { find: '@modelcontextprotocol/sdk/client/streamableHttp.js', replacement: path.resolve(__dirname, './node_modules/@modelcontextprotocol/sdk/dist/esm/client/streamableHttp.js') },
      { find: '@modelcontextprotocol/sdk/client/sse.js', replacement: path.resolve(__dirname, './node_modules/@modelcontextprotocol/sdk/dist/esm/client/sse.js') },
      { find: '@modelcontextprotocol/sdk/server/streamableHttp.js', replacement: path.resolve(__dirname, './node_modules/@modelcontextprotocol/sdk/dist/esm/server/streamableHttp.js') },
      { find: '@modelcontextprotocol/sdk/server/sse.js', replacement: path.resolve(__dirname, './node_modules/@modelcontextprotocol/sdk/dist/esm/server/sse.js') },
      { find: '@modelcontextprotocol/sdk/validation/cfworker', replacement: path.resolve(__dirname, './src/test/__mocks__/mcp.ts') },
      // Own stub file (not mcp.ts): test files that vi.mock the client entry would
      // otherwise replace the shared module and drop the notification schemas.
      // It re-exports the REAL types.js — `@modelcontextprotocol/ext-apps/app-bridge`
      // (MCP Apps host) needs the actual zod schemas to evaluate.
      { find: '@modelcontextprotocol/sdk/types.js', replacement: path.resolve(__dirname, './src/test/__mocks__/mcpTypes.ts') },
      // Same reason: the Apps bridge extends the SDK `Protocol` class. This file
      // is pure protocol logic (no Node built-ins), so the real one loads fine —
      // without this entry the generic prefix below would mangle it into
      // `mcp.ts/shared/protocol.js`.
      { find: '@modelcontextprotocol/sdk/shared/protocol.js', replacement: path.resolve(__dirname, './node_modules/@modelcontextprotocol/sdk/dist/esm/shared/protocol.js') },
      // The MCP App demo fixture (tests/fixtures/mcp-app-demo) boots a REAL
      // server over a REAL in-memory transport — a stub would make its contract
      // test assert nothing. Both files are pure protocol code (zod only, no
      // Node built-ins), so they load unchanged; without these entries the
      // generic prefix below mangles them into `mcp.ts/server/mcp.js`.
      { find: '@modelcontextprotocol/sdk/server/mcp.js', replacement: path.resolve(__dirname, './node_modules/@modelcontextprotocol/sdk/dist/esm/server/mcp.js') },
      { find: '@modelcontextprotocol/sdk/inMemory.js', replacement: path.resolve(__dirname, './node_modules/@modelcontextprotocol/sdk/dist/esm/inMemory.js') },
      // Daemon probes exercise the SDK over the environment's stdin and stdout.
      { find: /^@modelcontextprotocol\/sdk\/client$/, replacement: path.resolve(__dirname, './node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js') },
      { find: '@modelcontextprotocol/sdk/server/stdio.js', replacement: path.resolve(__dirname, './node_modules/@modelcontextprotocol/sdk/dist/esm/server/stdio.js') },
      { find: '@modelcontextprotocol/sdk', replacement: path.resolve(__dirname, './src/test/__mocks__/mcp.ts') },
    ],
  },
  define: {
    // Mirror vite.config.ts so modules that consume APP_VERSION via
    // `__APP_VERSION__` (see src/utils/version.ts) see the same semantic
    // version the app ships with — the plugin installer compares it against a
    // package's `minAbuVersion`.
    __APP_VERSION__: JSON.stringify(packageVersion),
    // Tests run as the OSS build target (enterprise UI hidden).
    __ENTERPRISE_BUILD__: JSON.stringify(false),
    // Provide a stub URL so modules guarded by `if (!CONSOLE_URL) return`
    // (consoleDiagnostic, consoleAnnouncement) don't early-exit in CI where
    // .env.local is absent. Tests mock fetch independently — this value is
    // never actually called.
    'import.meta.env.VITE_CONSOLE_URL': JSON.stringify('https://console-test.local'),
  },
  test: {
    // Default to `node`: only ~66 of ~386 test files actually need a DOM, and
    // building a happy-dom per file cost more than running the tests. Measured
    // over the 340 non-.tsx files: 74.86s -> 27.79s wall, of which the
    // `environment` phase alone went 187.80s -> 0.44s (the `tests` phase was
    // unchanged at ~29s — it was all setup overhead).
    // Files that DO need a DOM opt back in with a
    // `// @vitest-environment happy-dom` docblock on their first line — every
    // *.test.tsx plus the 20 *.test.ts that touch DOM/Storage/selection APIs.
    // A new component test without that line fails on `document is not
    // defined`; add the docblock rather than changing this default back.
    environment: 'node',
    setupFiles: ['./src/test/setup.ts'],
    // v8 coverage instrumentation adds overhead to setup/beforeAll hooks on cold
    // CI runners. Give hooks extra headroom so they don't time out spuriously.
    // testTimeout is deliberately NOT set here — test bodies keep the default 5 s
    // so hung tests fail fast rather than masking hangs with a generous ceiling.
    hookTimeout: 30000,
    // `abu-chrome-extension` and `abu-browser-bridge` are the DOM executor and
    // the MCP tool contract for both browser surfaces (the extension bridge and
    // the built-in Electron browser, which injects the same content bundle).
    // They were outside the gate entirely; anything shipped from them was
    // unverified. Keep them in.
    include: ['src/**/*.test.{ts,tsx}', 'src/__tests__/**/*.test.{ts,tsx}', 'scripts/**/*.test.ts', 'sidecar/**/*.test.ts', 'electron/**/*.test.ts', 'abu-chrome-extension/**/*.test.ts', 'abu-browser-bridge/**/*.test.ts', 'tests/fixtures/**/*.test.ts', 'protocol/**/*.contract.test.ts', 'server/src/**/*.test.ts'],
    // The exhaustive searches of the cloud conversation model run apart, in `npm run check:cloud-model`.
    exclude: [...configDefaults.exclude, 'src/__tests__/quarantine/**', 'protocol/src/model/search/**'],
    // Machine-readable outputs for CI: junit feeds the PR test report
    // (dorny/test-reporter); coverage json/lcov feed the PR coverage comment
    // (vitest-coverage-report-action) and the downloadable HTML report.
    // Both directories are gitignored.
    reporters: ['default', ['junit', { outputFile: 'test-results/junit.xml' }]],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'html', 'lcov', 'json-summary', 'json'],
      // Still write reports when thresholds fail so the PR comment can show WHY.
      reportOnFailure: true,
      exclude: [
        'src/components/**',
        'src/test/**',
        'src/main.tsx',
        'src/App.tsx',
        '**/*.d.ts',
      ],
      thresholds: {
        // Global baselines — buffered lower bounds (floor, not auto-ratchet).
        // Baseline = full default run (unit + the fast in-process integration
        // tests), rounded down to the nearest integer, minus ~2 points drift
        // tolerance:
        //   statements 52.17 → 50, branches 43.38 → 41,
        //   functions  49.32 → 47, lines    53.47 → 51
        // Do NOT use autoUpdate: true — that rewrites this tracked config on every
        // passing run, dirtying the working tree and breaking /goal's `git status`
        // clean criterion, and it pins thresholds to exact decimals causing <1%
        // fluctuation false-reds. To raise these floors, do it manually in a
        // dedicated "raise coverage floor" commit — never let automation touch them.
        statements: 50,
        branches: 41,
        functions: 47,
        lines: 51,
        // Per-module floors — preserve existing minimums (do not lower).
        'src/core/llm/': { statements: 50 },
        'src/core/tools/': { statements: 50 },
        'src/core/context/': { statements: 60 },
        'src/stores/': { statements: 40 },
      },
    },
  },
} satisfies ViteUserConfig;

const chromiumTests = [
  'server/src/daemon/browserLogins.integration.test.ts',
  'server/src/daemon/browserRelogin.integration.test.ts',
  'server/src/daemon/browserTakeover.integration.test.ts',
  'server/src/env/environment.integration.test.ts',
  'server/src/worker/hosts/browserTakeover.integration.test.ts',
  'server/src/worker/hosts/browserWait.integration.test.ts',
  'server/src/worker/hosts/nodeBrowserLifecycle.integration.test.ts',
  'server/src/worker/worker.integration.test.ts',
];

// A server runs on Linux, and on Windows inside WSL. Windows runs none of the tests
// that start one, and none of the server's own but those of its Windows installer.
export const notOnWindows = [
  'server/src/!(update)/**',
  'server/src/update/!(windowsInstaller).test.ts',
  'electron/cloud/backup.integration.test.ts',
  'src/components/chat/cloudRedo.contract.test.ts',
  'src/core/cloud/cloudCopy.integration.test.ts',
  'src/core/cloud/cloudFollowUp.contract.test.ts',
  'src/core/cloud/cloudTask.integration.test.ts',
  'src/core/cloud/cloudTasks.contract.test.ts',
  'src/core/cloud/conversationDeletion.contract.test.ts',
  'src/core/cloud/copyRead.contract.test.ts',
  'src/core/cloud/createTask.contract.test.ts',
  'src/core/cloud/handoffRestore.integration.test.ts',
  'src/core/cloud/migrationRetry.integration.test.ts',
  'src/core/cloud/moveBack.contract.test.ts',
  'src/core/cloud/moveToCloud.contract.test.ts',
  'src/core/cloud/operationRounds.contract.test.ts',
  'src/core/cloud/reclaim.contract.test.ts',
  'src/core/cloud/serverConversations.integration.test.ts',
  'src/core/cloud/serverConversations.schedule.integration.test.ts',
  'src/core/cloud/serverConversations.startup.integration.test.ts',
  'src/core/cloud/writeBackFolder.integration.test.ts',
  'src/core/cloud/writeBackPaths.integration.test.ts',
  'src/core/cloud/writeBackReceipts.integration.test.ts',
  'src/core/cloud/writeBackUndo.integration.test.ts',
];
const leftOut = process.platform === 'win32' ? notOnWindows : [];

// Keep coverage and reporters on the root. Both projects use the same aliases,
// build constants, environment, setup and timeouts. Vitest removes constants
// from each define object as it prepares the globals for that project.
const { resolve, define } = baseConfig;
const { coverage, reporters, ...test } = baseConfig.test;

export default {
  resolve,
  define,
  test: {
    ...test,
    coverage,
    reporters,
    projects: [
      {
        resolve,
        define: { ...define },
        test: {
          ...test,
          name: 'general',
          exclude: [...test.exclude, ...chromiumTests, ...leftOut],
          sequence: { groupOrder: 1 },
        },
      },
      {
        resolve,
        define: { ...define },
        test: {
          ...test,
          name: 'chromium',
          include: chromiumTests,
          exclude: [...test.exclude, ...leftOut],
          sequence: { groupOrder: 2 },
          fileParallelism: false,
          maxWorkers: 1,
        },
      },
    ],
  },
} satisfies ViteUserConfig;

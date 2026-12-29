import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import config, { baseConfig, notOnWindows } from '../vitest.config';
import { createChromiumDetector, defaultTestFiles } from './chromiumProjects';

const root = resolve(import.meta.dirname, '..');

describe('Chromium detection', () => {
  const launchesChromium = createChromiumDetector(new Map());

  it.each([
    'const { cdp: openPipe } = await driver.create(id); openPipe()',
    'chromium.launch()',
    'chromium.launchPersistentContext(profile)',
    'chromium.connectOverCDP(endpoint)',
    'env.cdp()',
    'const { cdp } = await driver.create(id); const pipe = cdp();',
    'new BrowserPipe({ source: child.stdio[4], sink: child.stdio[3] })',
    "spawn(executable, ['--remote-debugging-pipe'])",
    "spawn(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH!, ['--headless'])",
    "spawn(binary, ['--headless', '--remote-debugging-port=0'])",
    'chromiumWorker(answer, onWait)',
    'launchChromium()',
  ])('recognizes a browser test containing %s', text => {
    expect(launchesChromium('example.test.ts', text)).toBe(true);
  });

  it.each([
    'const app = { launch() { return 4 } }; expect(app.launch()).toBe(4)',
    "expect(args).not.toContain('--remote-debugging-port=0')",
    "function workerCdpStream() { return stream } chromium.connectOverCDP(workerCdpStream())",
    "vi.spyOn(chromium, 'connectOverCDP')",
    'new BrowserPipe({ source, sink })',
    'chromium.connectOverCDP(cdpTransport(workerCdpStream({ request })))',
    'const [wire] = duplexPair(); const env = attachEnvironment(wire); env.cdp()',
  ])('keeps in-memory browser tests in general for %s', text => {
    expect(launchesChromium('example.test.ts', text)).toBe(false);
  });

  it.each([
    ['./testing/launch', 'open', true],
    ['./support/browser', 'open', true],
    ['./testing/launch', 'sum', false],
  ] as const)('follows the called export of %s (%s)', (path, member, expected) => {
    const detect = createChromiumDetector(new Map([
      [resolve(root, 'server', path + '.ts'), 'export function open(){return chromium.launch()} export function sum(a,b){return a+b}'],
    ]));
    expect(detect('server/example.test.ts', `import { ${member} as run } from '${path}'; run(1, 2)`)).toBe(expected);
  });

  it.each([
    ["const { open: start } = await import('./support/browser'); start()", true],
    ["import * as api from './support/browser'; const { open: start } = api; await start()", true],
    ["import * as api from './support/browser'; const { open } = api; await open()", true],
    ["import * as api from './support/browser'; const { open, sum: add } = api; add(1, 2)", false],
    ["import { run } from './wrapper'; await run()", true],
    ["import { add } from './wrapper'; add(1, 2)", false],
    ["import * as api from './support/browser'; api.sum(1, 2)", false],
    ["import { start } from './index'; start()", true],
    ["const api = require('./support/browser'); api.open()", true],
  ] as const)('tracks helper bindings in %s', (text, expected) => {
    const detect = createChromiumDetector(new Map([
      [resolve(root, 'server/index.ts'), "export { open as start } from './support/browser'"],
      [resolve(root, 'server/wrapper.ts'), "import * as api from './support/browser'; const { open: start, sum: add } = api; export { add }; export function run() { return start() }"],
      [resolve(root, 'server/support/browser.ts'), 'function boot(){ return chromium.launch() } export const open = () => boot(); export const sum = (a,b) => a+b'],
    ]));
    expect(detect('server/example.test.ts', text)).toBe(expected);
  });

  it('follows imported repository test helpers transitively without flagging production modules', () => {
    const virtual = new Map<string, string>([
      [resolve(root, 'server/src/feature.test.ts'), "import { openTestPage } from './testing/pageHelper'; await openTestPage();"],
      [resolve(root, 'server/src/testing/pageHelper.ts'), "import { bootBrowser } from './browserFixture.js'; export const openTestPage = () => bootBrowser();"],
      [resolve(root, 'server/src/testing/browserFixture.ts'), "import './pageHelper'; export const bootBrowser = () => chromium.launch();"],
      [resolve(root, 'server/src/plain.test.ts'), "import { RunService } from './daemon/runs'; import { makeStore } from './testing/storeFixture'; makeStore(); void RunService;"],
      [resolve(root, 'server/src/daemon/runs.ts'), 'export class RunService { pipe(h: { cdp(): unknown }) { return h.cdp(); } }'],
      [resolve(root, 'server/src/testing/storeFixture.ts'), 'export const makeStore = () => ({});'],
    ]);
    const detect = createChromiumDetector(virtual);
    expect(detect('server/src/feature.test.ts')).toBe(true);
    expect(detect('server/src/plain.test.ts')).toBe(false);
  });
});

describe('Vitest projects', () => {
  const { include, exclude, projects } = config.test;
  const [general, chromium] = projects;

  it('keeps build constants identical across baseConfig, general, and chromium with distinct define objects', () => {
    expect(general.define).not.toBe(chromium.define);
    expect(general.define).not.toBe(baseConfig.define);
    expect(chromium.define).not.toBe(baseConfig.define);
    expect(general.define).toEqual(baseConfig.define);
    expect(chromium.define).toEqual(baseConfig.define);
  });

  it('runs the Chromium files serially after the general suite', () => {
    expect(projects.map(project => project.test.name)).toEqual(['general', 'chromium']);
    expect(general.test.sequence.groupOrder).toBeLessThan(chromium.test.sequence.groupOrder);
    expect(chromium.test).toMatchObject({ fileParallelism: false, maxWorkers: 1 });
  });

  it('assigns each default test file to exactly one project', () => {
    const files = defaultTestFiles(include, exclude);
    const leftOut = process.platform === 'win32' ? notOnWindows : [];
    expect([...chromium.test.include].sort()).toEqual(files.filter(file => chromium.test.include.includes(file)));
    expect(chromium.test.exclude).toEqual([...exclude, ...leftOut]);
    expect(general.test.include).toEqual(include);
    expect(general.test.exclude).toEqual([...exclude, ...chromium.test.include, ...leftOut]);
  });

  it('leaves the tests that need a running server out on Windows', () => {
    const kept = new Set(defaultTestFiles(include, [...exclude, ...notOnWindows]));
    const ofServer = (file: string) => file.startsWith('server/');
    expect([...kept].filter(ofServer)).toEqual(['server/src/update/windowsInstaller.test.ts']);
    expect(defaultTestFiles(include, exclude).filter(file => !kept.has(file) && !ofServer(file)))
      .toEqual(notOnWindows.filter(name => !ofServer(name)).sort());
  });
});

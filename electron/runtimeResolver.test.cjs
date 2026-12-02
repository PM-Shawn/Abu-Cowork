'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { afterEach, test } = require('node:test');

const {
  runtimeRoots,
  runtimeLayout,
  resolveBundledProgram,
  withBundledRuntimeEnv,
  matplotlibRc,
} = require('./runtimeResolver.cjs');

const tmpDirs = [];

function tmpDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'abu runtime resolver '));
  tmpDirs.push(dir);
  return dir;
}

function touch(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, '');
}

function makeTree(platform, packaged = false) {
  const root = tmpDir();
  const repoRoot = path.join(root, 'repo with spaces');
  const resourceRoot = path.join(root, 'resources with spaces');
  const runtimeRoot = packaged ? resourceRoot : path.join(repoRoot, 'electron', '.runtime');
  const nodeRoot = path.join(runtimeRoot, 'node-runtime');
  const pythonRoot = path.join(runtimeRoot, 'python-runtime');
  const windows = platform === 'win32';
  const layout = {
    repoRoot,
    resourceRoot,
    runtimeRoot,
    nodeRoot,
    pythonRoot,
    node: {
      executable: path.join(nodeRoot, windows ? 'node.exe' : 'bin/node'),
      npmCli: path.join(
        nodeRoot,
        windows ? 'node_modules/npm/bin/npm-cli.js' : 'lib/node_modules/npm/bin/npm-cli.js',
      ),
      npxCli: path.join(
        nodeRoot,
        windows ? 'node_modules/npm/bin/npx-cli.js' : 'lib/node_modules/npm/bin/npx-cli.js',
      ),
    },
    python: {
      executable: path.join(pythonRoot, windows ? 'python.exe' : 'bin/python3'),
    },
  };

  touch(layout.node.executable);
  touch(layout.node.npmCli);
  touch(layout.node.npxCli);
  touch(layout.python.executable);
  return layout;
}

afterEach(() => {
  while (tmpDirs.length) {
    fs.rmSync(tmpDirs.pop(), { recursive: true, force: true });
  }
});

test('runtimeRoots keeps dev runtimes separate from the legacy Tauri runtime', () => {
  const tree = makeTree('darwin', false);
  const roots = runtimeRoots({ isPackaged: false }, { repoRoot: tree.repoRoot, platform: 'darwin' });

  assert.equal(roots.runtimeRoot, tree.runtimeRoot);
  assert.equal(roots.nodeRoot, tree.nodeRoot);
  assert.equal(roots.pythonRoot, tree.pythonRoot);
  assert.equal(roots.platform, 'darwin');
});

test('runtimeRoots resolves packaged runtimes under resourceRoot', () => {
  const tree = makeTree('win32', true);
  const roots = runtimeRoots({ isPackaged: true }, { resourceRoot: tree.resourceRoot, platform: 'win32' });

  assert.equal(roots.runtimeRoot, tree.resourceRoot);
  assert.equal(roots.nodeRoot, tree.nodeRoot);
  assert.equal(roots.pythonRoot, tree.pythonRoot);
  assert.equal(roots.platform, 'win32');
});

test('runtimeLayout exposes macOS dev executable and CLI paths', () => {
  const tree = makeTree('darwin', false);
  const layout = runtimeLayout({ isPackaged: false }, { repoRoot: tree.repoRoot, platform: 'darwin' });

  assert.equal(layout.node.executable, tree.node.executable);
  assert.equal(layout.node.npmCli, tree.node.npmCli);
  assert.equal(layout.node.npxCli, tree.node.npxCli);
  assert.equal(layout.python.executable, tree.python.executable);
  assert.equal(layout.node.binDir, path.dirname(tree.node.executable));
  assert.equal(layout.python.binDir, path.dirname(tree.python.executable));
});

test('resolveBundledProgram maps macOS bare runtime commands', () => {
  const tree = makeTree('darwin', false);
  const app = { isPackaged: false };
  const options = { repoRoot: tree.repoRoot, platform: 'darwin' };

  assert.deepEqual(resolveBundledProgram(app, 'node', ['--version'], options), {
    file: tree.node.executable,
    args: ['--version'],
    bundled: true,
    runtime: 'node',
  });
  assert.deepEqual(resolveBundledProgram(app, 'npm', ['install'], options), {
    file: tree.node.executable,
    args: [tree.node.npmCli, 'install'],
    bundled: true,
    runtime: 'node',
    cli: tree.node.npmCli,
  });
  assert.deepEqual(resolveBundledProgram(app, 'npx', ['tsx', 'x.ts'], options), {
    file: tree.node.executable,
    args: [tree.node.npxCli, 'tsx', 'x.ts'],
    bundled: true,
    runtime: 'node',
    cli: tree.node.npxCli,
  });
  assert.deepEqual(resolveBundledProgram(app, 'python', ['-V'], options), {
    file: tree.python.executable,
    args: ['-B', '-V'],
    bundled: true,
    runtime: 'python',
  });
  assert.deepEqual(resolveBundledProgram(app, 'python3', ['script.py'], options), {
    file: tree.python.executable,
    args: ['-B', 'script.py'],
    bundled: true,
    runtime: 'python',
  });
});

test('resolveBundledProgram preserves explicit paths and non-target commands', () => {
  const tree = makeTree('darwin', false);
  const app = { isPackaged: false };
  const options = { repoRoot: tree.repoRoot, platform: 'darwin' };

  for (const program of ['/usr/bin/node', './node', 'bin/node', 'tools\\node', 'node.exe', 'pnpm']) {
    assert.deepEqual(resolveBundledProgram(app, program, ['x'], options), {
      file: program,
      args: ['x'],
      bundled: false,
    });
  }
});

test('resolveBundledProgram maps Windows commands case-insensitively with exe and cmd suffixes', () => {
  const tree = makeTree('win32', true);
  const app = { isPackaged: true };
  const options = { resourceRoot: tree.resourceRoot, platform: 'win32' };

  assert.equal(resolveBundledProgram(app, 'NoDe.EXE', [], options).file, tree.node.executable);
  assert.deepEqual(resolveBundledProgram(app, 'NPM.CMD', ['ci'], options), {
    file: tree.node.executable,
    args: [tree.node.npmCli, 'ci'],
    bundled: true,
    runtime: 'node',
    cli: tree.node.npmCli,
  });
  assert.deepEqual(resolveBundledProgram(app, 'nPx.exe', ['pkg'], options), {
    file: tree.node.executable,
    args: [tree.node.npxCli, 'pkg'],
    bundled: true,
    runtime: 'node',
    cli: tree.node.npxCli,
  });
  assert.deepEqual(resolveBundledProgram(app, 'PYTHON3.CMD', [], options), {
    file: tree.python.executable,
    args: ['-B'],
    bundled: true,
    runtime: 'python',
  });
  assert.deepEqual(resolveBundledProgram(app, 'python.exe', [], options), {
    file: tree.python.executable,
    args: ['-B'],
    bundled: true,
    runtime: 'python',
  });
  for (const alias of ['py', 'PY.EXE', 'python3.11', 'Python3.12.exe']) {
    assert.deepEqual(resolveBundledProgram(app, alias, ['script.py'], options), {
      file: tree.python.executable,
      args: ['-B', 'script.py'],
      bundled: true,
      runtime: 'python',
    });
  }
  assert.deepEqual(resolveBundledProgram(app, 'C:\\Tools\\node.exe', [], options), {
    file: 'C:\\Tools\\node.exe',
    args: [],
    bundled: false,
  });
  assert.deepEqual(resolveBundledProgram(app, 'C:node.exe', [], options), {
    file: 'C:node.exe',
    args: [],
    bundled: false,
  });
});

test('resolveBundledProgram throws clear errors for missing runtime files', () => {
  const tree = makeTree('darwin', false);
  const app = { isPackaged: false };
  const options = { repoRoot: tree.repoRoot, platform: 'darwin' };

  fs.rmSync(tree.node.executable);
  assert.throws(
    () => resolveBundledProgram(app, 'node', [], options),
    /Bundled Node executable is missing:/,
  );

  touch(tree.node.executable);
  fs.rmSync(tree.node.npmCli);
  assert.throws(
    () => resolveBundledProgram(app, 'npm', [], options),
    /Bundled npm CLI is missing:/,
  );

  fs.rmSync(tree.python.executable);
  assert.throws(
    () => resolveBundledProgram(app, 'python3', [], options),
    /Bundled Python executable is missing:/,
  );
});

test('withBundledRuntimeEnv prepends runtimes and sanitizes Node/Python injection on macOS', () => {
  const tree = makeTree('darwin', false);
  const nodeDir = path.dirname(tree.node.executable);
  const pythonDir = path.dirname(tree.python.executable);
  const baseEnv = {
    FOO: 'bar',
    PATH: ['/usr/bin', nodeDir, pythonDir, '/bin'].join(':'),
    NODE_OPTIONS: '--require=/tmp/host-hook.cjs',
    NODE_PATH: '/tmp/host-modules',
    NODE_EXTRA_CA_CERTS: '/tmp/host-ca.pem',
    NODE_CHANNEL_FD: '9',
    PYTHONPATH: '/tmp/user-site',
  };
  const env = withBundledRuntimeEnv(
    { isPackaged: false },
    baseEnv,
    { repoRoot: tree.repoRoot, platform: 'darwin' },
  );

  assert.equal(env.FOO, 'bar');
  assert.equal(env.PATH, [nodeDir, pythonDir, '/usr/bin', '/bin'].join(':'));
  assert.equal(env.PYTHONNOUSERSITE, '1');
  assert.equal(env.PYTHONDONTWRITEBYTECODE, '1');
  assert.equal(env.PYTHONUTF8, '1');
  assert.equal(env.PYTHONPATH, '');
  assert.equal(env.PYTHONHOME, '');
  assert.equal(Object.hasOwn(env, 'NODE_OPTIONS'), false);
  assert.equal(Object.hasOwn(env, 'NODE_PATH'), false);
  assert.equal(Object.hasOwn(env, 'NODE_EXTRA_CA_CERTS'), false);
  assert.equal(Object.hasOwn(env, 'NODE_CHANNEL_FD'), false);
  assert.equal(baseEnv.NODE_OPTIONS, '--require=/tmp/host-hook.cjs');
  assert.equal(baseEnv.PYTHONPATH, '/tmp/user-site');
});

test('withBundledRuntimeEnv uses Windows delimiters and case-insensitive PATH de-dupe', () => {
  const tree = makeTree('win32', true);
  const nodeDir = path.dirname(tree.node.executable);
  const pythonDir = path.dirname(tree.python.executable);
  const baseEnv = {
    Path: 'C:\\ignored-system-path',
    PATH: [nodeDir.toUpperCase(), 'C:\\Windows\\System32', pythonDir.toUpperCase(), 'C:\\Tools'].join(';'),
    FOO: 'bar',
    Node_Options: '--require=C:\\host-hook.cjs',
    node_path: 'C:\\host-modules',
  };
  const env = withBundledRuntimeEnv(
    { isPackaged: true },
    baseEnv,
    { resourceRoot: tree.resourceRoot, platform: 'win32' },
  );

  assert.equal(env.FOO, 'bar');
  assert.equal(
    env.PATH,
    [nodeDir, pythonDir, path.join(tree.pythonRoot, 'Scripts'), 'C:\\Windows\\System32', 'C:\\Tools'].join(';'),
  );
  assert.equal(Object.hasOwn(env, 'Path'), false);
  assert.equal(env.PYTHONNOUSERSITE, '1');
  assert.equal(env.PYTHONDONTWRITEBYTECODE, '1');
  assert.equal(env.PYTHONUTF8, '1');
  assert.equal(env.PYTHONPATH, '');
  assert.equal(env.PYTHONHOME, '');
  assert.equal(Object.keys(env).some((key) => key.toLowerCase() === 'node_options'), false);
  assert.equal(Object.keys(env).some((key) => key.toLowerCase() === 'node_path'), false);
});

test('withBundledRuntimeEnv reports missing executable instead of adding broken PATH entries', () => {
  const tree = makeTree('win32', true);
  fs.rmSync(tree.python.executable);

  assert.throws(
    () => withBundledRuntimeEnv(
      { isPackaged: true },
      { Path: 'C:\\Windows\\System32' },
      { resourceRoot: tree.resourceRoot, platform: 'win32' },
    ),
    /Bundled Python executable is missing:/,
  );
});

test('withBundledRuntimeEnv gives the bundled Python a writable matplotlib config folder with Chinese fonts', () => {
  const tree = makeTree('darwin', false);
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xs-mpl-'));
  const env = withBundledRuntimeEnv(
    { isPackaged: false },
    { PATH: '/usr/bin', MPLCONFIGDIR: '/somewhere/else' },
    { repoRoot: tree.repoRoot, platform: 'darwin', matplotlibConfigDir: configDir },
  );
  assert.equal(env.MPLCONFIGDIR, configDir);
  const rc = fs.readFileSync(path.join(configDir, 'matplotlibrc'), 'utf8');
  assert.match(rc, /font\.sans-serif: PingFang SC, Heiti SC/);
  assert.match(rc, /axes\.unicode_minus: False/);
  const windowsRc = matplotlibRc('win32');
  assert.match(windowsRc, /font\.sans-serif: Microsoft YaHei, SimHei/);
  // a second call leaves the file alone
  const before = fs.statSync(path.join(configDir, 'matplotlibrc')).mtimeMs;
  withBundledRuntimeEnv({ isPackaged: false }, { PATH: '/usr/bin' }, { repoRoot: tree.repoRoot, platform: 'darwin', matplotlibConfigDir: configDir });
  assert.equal(fs.statSync(path.join(configDir, 'matplotlibrc')).mtimeMs, before);
  fs.rmSync(configDir, { recursive: true, force: true });
});

test('withBundledRuntimeEnv throws when the matplotlib config folder cannot be prepared', () => {
  const tree = makeTree('darwin', false);
  const options = (matplotlibConfigDir) => ({ repoRoot: tree.repoRoot, platform: 'darwin', matplotlibConfigDir });
  const base = tmpDir();

  // the folder cannot be created: its parent is a file
  const file = path.join(base, 'a-file');
  fs.writeFileSync(file, '');
  assert.throws(
    () => withBundledRuntimeEnv({ isPackaged: false }, { PATH: '/usr/bin' }, options(path.join(file, 'inside-a-file'))),
    (error) => error.code === 'ENOTDIR' || error.code === 'EEXIST' || error.code === 'ENOENT',
  );

  // the rc file is there and cannot be read: only a missing rc file (ENOENT) is ignored
  const unreadable = path.join(base, 'rc-is-a-folder');
  fs.mkdirSync(path.join(unreadable, 'matplotlibrc'), { recursive: true });
  assert.throws(
    () => withBundledRuntimeEnv({ isPackaged: false }, { PATH: '/usr/bin' }, options(unreadable)),
    (error) => error.code === 'EISDIR',
  );
});

// The one check of what a chart looks like: the bundled Python draws Chinese text with the rc file of the
// platform it runs on, and reports the font file matplotlib uses for each character.
// The interpreter is OFFICE_SKILLS_PYTHON when set (CI sets it, see .github/workflows/e2e.yml, so a missing
// runtime fails there instead of skipping), else the runtime `npm run setup:electron-runtimes` prepares.
function bundledPythonForTest() {
  if (process.env.OFFICE_SKILLS_PYTHON) return process.env.OFFICE_SKILLS_PYTHON;
  const root = path.join(__dirname, '.runtime', 'python-runtime');
  return [path.join(root, 'bin', 'python3'), path.join(root, 'python.exe')].find((candidate) => fs.existsSync(candidate)) || null;
}

const CHART_TEXT = '销售额';
// matplotlib draws each character with the first family of font.sans-serif that is installed and has the
// character. The probe draws the chart, then walks the same list through matplotlib's public font lookup
// and reports, per character, the file of that family (null when no listed family has the character).
const CHART_PROBE = [
  'import json, os, matplotlib',
  'matplotlib.use("Agg")',
  'import matplotlib.pyplot as plt',
  'from matplotlib import font_manager',
  `text = ${JSON.stringify(CHART_TEXT)}`,
  'plt.figure(); plt.title(text)',
  'plt.savefig(os.path.join(matplotlib.get_configdir(), "t.png"))',
  'files = []',
  'for family in matplotlib.rcParams["font.sans-serif"]:',
  '    try:',
  '        files.append(font_manager.findfont(font_manager.FontProperties(family=family), fallback_to_default=False))',
  '    except ValueError:',
  '        pass  # this family is not installed here',
  'has = lambda file, ch: font_manager.get_font(file).get_char_index(ord(ch)) != 0',
  'picked = {ch: next((file for file in files if has(file, ch)), None) for ch in text}',
  'print(json.dumps({"configdir": matplotlib.get_configdir(), "families": matplotlib.rcParams["font.sans-serif"],',
  '                  "unicode_minus": matplotlib.rcParams["axes.unicode_minus"], "picked": picked}))',
].join('\n');
// What matplotlib prints when it draws a character no font has (the character then shows as a box).
const MISSING_GLYPH_WARNING = /Glyph \d+ .*missing from/;

/**
 * Draws the chart twice with the rc file the app writes for `platform`; returns what each run printed and
 * its stderr. `rc` replaces that file's content before the runs (for the check of the check below).
 */
function drawChineseChart(python, platform, rc) {
  const { spawnSync } = require('node:child_process');
  const tree = makeTree(platform, false);
  const configDir = path.join(tmpDir(), 'mpl config');
  const env = withBundledRuntimeEnv(
    { isPackaged: false },
    { PATH: process.env.PATH, HOME: '/proc/self/no-such-home', USERPROFILE: '/proc/self/no-such-home' },
    { repoRoot: tree.repoRoot, platform, matplotlibConfigDir: configDir },
  );
  if (rc) fs.writeFileSync(path.join(configDir, 'matplotlibrc'), rc);
  const runs = [];
  for (let run = 0; run < 2; run++) {
    const result = spawnSync(python, ['-c', CHART_PROBE], { env, encoding: 'utf8', timeout: 180_000 });
    assert.equal(result.status, 0, `${result.error || ''}${result.stderr}`);
    runs.push({ report: JSON.parse(result.stdout), stderr: result.stderr });
  }
  return { configDir, runs };
}

/** Fails unless every character of the chart text has an installed font file that holds it. */
function assertEveryCharacterHasAFont(report) {
  for (const ch of CHART_TEXT) {
    const file = report.picked[ch];
    assert.ok(file, `none of the installed fonts in ${report.families.join(', ')} has ${ch}: it is drawn as a box`);
    assert.ok(fs.existsSync(file), `the font file matplotlib uses for ${ch} does not exist: ${file}`);
  }
}

const realPython = bundledPythonForTest();
const skipWithoutPython = { skip: !realPython && 'no bundled Python: run npm run setup:electron-runtimes or set OFFICE_SKILLS_PYTHON' };

test('the bundled Python draws Chinese text with an installed font, from a config folder outside the home folder', skipWithoutPython, (t) => {
  const configured = matplotlibRc(process.platform).match(/^font\.sans-serif: (.*)$/m)[1].split(', ');
  const { configDir, runs } = drawChineseChart(realPython, process.platform);
  for (const run of runs) {
    // macOS reports the real path of a temp folder (/private/var/...) while os.tmpdir() gives /var/...
    assert.equal(fs.realpathSync(run.report.configdir), fs.realpathSync(configDir));
    assert.deepEqual(run.report.families, configured);
    assert.equal(run.report.unicode_minus, false);
    assertEveryCharacterHasAFont(run.report);
    assert.doesNotMatch(run.stderr, MISSING_GLYPH_WARNING);
    assert.doesNotMatch(run.stderr, /temporary cache directory/);
  }
  t.diagnostic(`fonts used: ${[...new Set(Object.values(runs[0].report.picked))].join(', ')}`);
  // the font cache is kept in that folder, so the second run does not rebuild it
  assert.ok(fs.readdirSync(configDir).some((name) => /^fontlist-v[\d.]+\.json$/.test(name)));
});

// The check of the check: with an rc file whose Chinese families are not installed, matplotlib still exits 0.
// The two assertions above must each fail on such a run, or the test above proves nothing.
test('the chart check fails when none of the configured Chinese fonts is installed', skipWithoutPython, () => {
  const rc = matplotlibRc(process.platform).replace(/^font\.sans-serif: .*$/m, 'font.sans-serif: Abu Test No Such Font, DejaVu Sans');
  const { runs } = drawChineseChart(realPython, process.platform, rc);
  for (const run of runs) {
    assert.deepEqual(run.report.families, ['Abu Test No Such Font', 'DejaVu Sans']);
    assert.throws(() => assertEveryCharacterHasAFont(run.report), /is drawn as a box/);
    assert.match(run.stderr, MISSING_GLYPH_WARNING);
  }
});

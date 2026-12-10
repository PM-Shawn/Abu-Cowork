// Bundles the server program (`server/src/cli/bin.ts`, which also runs the daemon) into
// `server/dist/abu.mjs`. The packages it loads at run time stay external and must be declared
// in `server/package.json`; renderer stores, components, React, Zustand and Electron must never
// reach the bundle.
import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { chmod, readFile, writeFile } from 'node:fs/promises';
import { isBuiltin } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SIDECAR_BUILD_RESOLUTION, bundleGraphGuardPlugin, shimPlugin } from './build-sidecar.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const serverDir = path.join(root, 'server');
const outdir = path.join(serverDir, 'dist');
const serverPackage = JSON.parse(await readFile(path.join(serverDir, 'package.json'), 'utf8'));
const rootPackage = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
const dependencies = serverPackage.dependencies;

/** Vite's `?raw` suffix: the file's text as the default export (migration SQL). */
const rawTextPlugin = {
  name: 'abu-raw-text',
  setup(pluginBuild) {
    pluginBuild.onResolve({ filter: /\?raw$/ }, (args) => ({
      path: path.resolve(args.resolveDir, args.path.slice(0, -'?raw'.length)),
      namespace: 'abu-raw-text',
    }));
    pluginBuild.onLoad({ filter: /.*/, namespace: 'abu-raw-text' }, async (args) => ({
      contents: await readFile(args.path, 'utf8'),
      loader: 'text',
    }));
  },
};

/**
 * Modules the daemon serves itself. The sidecar's replacements for these two read a
 * per-run context that the daemon never has, so they resolve to the daemon's own before
 * `shimPlugin` sees them.
 */
const DAEMON_SHIMS = new Map([
  [path.join(root, 'src/i18n/index.ts'), path.join(serverDir, 'src/daemon/shims/i18nDaemon.ts')],
  [path.join(root, 'src/core/agent/ports/conversationReader.ts'), path.join(serverDir, 'src/daemon/shims/conversationReaderDaemon.ts')],
]);
const daemonShimPlugin = {
  name: 'abu-daemon-shims',
  setup(pluginBuild) {
    pluginBuild.onResolve({ filter: /.*/ }, async (args) => {
      // `shimPlugin` resolves every import again the same way; both re-entries take the default resolution.
      if (args.pluginData?.abuDaemonResolving || args.pluginData?.abuShimResolving) return null;
      if (!args.path.startsWith('.') && !args.path.startsWith('@/')) return null;
      const resolved = await pluginBuild.resolve(args.path, {
        resolveDir: args.resolveDir, kind: args.kind, importer: args.importer,
        pluginData: { abuDaemonResolving: true, abuShimResolving: true },
      });
      if (resolved.errors.length > 0) return { errors: resolved.errors };
      const shim = DAEMON_SHIMS.get(resolved.path);
      return shim ? { path: shim } : null;
    });
  },
};

// Test-only variant for the version-mismatch acceptance: `--protocol-version N` builds a
// server that speaks protocol N and accepts clients from N up.
const versionFlag = process.argv.indexOf('--protocol-version');
const testProtocol = versionFlag >= 0 ? Number(process.argv[versionFlag + 1]) : null;
if (testProtocol !== null && !(Number.isInteger(testProtocol) && testProtocol > 0)) throw new Error('--protocol-version needs a positive integer');
const outName = testProtocol === null ? 'abu' : `abu-protocol-${testProtocol}`;
const protocolVersionPlugin = {
  name: 'abu-test-protocol-version',
  setup(pluginBuild) {
    if (testProtocol === null) return;
    pluginBuild.onLoad({ filter: /protocol[\\/]src[\\/]version\.ts$/ }, async (args) => {
      const source = await readFile(args.path, 'utf8');
      const contents = source
        .replace(/export const PROTOCOL_VERSION = \d+;/, `export const PROTOCOL_VERSION = ${testProtocol};`)
        .replace(/export const MIN_CLIENT_PROTOCOL = \d+;/, `export const MIN_CLIENT_PROTOCOL = ${testProtocol};`);
      if (contents === source) throw new Error('protocol/src/version.ts no longer declares the version constants');
      return { contents, loader: 'ts' };
    });
  },
};

const result = await build({
  entryPoints: { [outName]: path.join(serverDir, 'src/cli/bin.ts') },
  outdir,
  outExtension: { '.js': '.mjs' },
  bundle: true,
  platform: 'node',
  target: 'node24',
  format: 'esm',
  metafile: true,
  external: Object.keys(dependencies),
  ...SIDECAR_BUILD_RESOLUTION,
  define: { ...SIDECAR_BUILD_RESOLUTION.define, __ABU_SERVER_VERSION__: JSON.stringify(rootPackage.version) },
  plugins: [rawTextPlugin, protocolVersionPlugin, daemonShimPlugin, shimPlugin, bundleGraphGuardPlugin],
  banner: { js: "import { createRequire as __abuCreateRequire } from 'node:module';\nconst require = __abuCreateRequire(import.meta.url);" },
});

const forbidden = Object.keys(result.metafile.inputs).filter((name) => /(?:src\/(?:stores|components)\/|node_modules\/(?:zustand|electron|react)\/)/.test(name));
if (forbidden.length) throw new Error(`Forbidden server dependencies: ${forbidden.join(', ')}`);

for (const [output, metadata] of Object.entries(result.metafile.outputs)) {
  await chmod(output, 0o755);
  const externals = metadata.imports.filter((item) => item.external && !isBuiltin(item.path))
    .map((item) => ({ specifier: item.path, kind: item.kind }));
  for (const item of externals) {
    const name = item.specifier.startsWith('@') ? item.specifier.split('/').slice(0, 2).join('/') : item.specifier.split('/')[0];
    if (!Object.hasOwn(dependencies, name)) throw new Error(`Undeclared server dependency: ${item.specifier}`);
  }
  const manifest = {
    schemaVersion: 1,
    serverVersion: rootPackage.version,
    moduleSha256: createHash('sha256').update(await readFile(output)).digest('hex'),
    externals,
  };
  await writeFile(output.replace(/\.mjs$/, '.manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
}
console.log(`Server built: ${Object.keys(result.metafile.inputs).length} modules -> ${path.join(outdir, `${outName}.mjs`)}`);

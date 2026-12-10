/**
 * Bundle the cloud worker (server/src/worker/main.ts) into one ESM file.
 *
 * The worker runs the same agent loop as the sidecar, so it resolves `@/`,
 * redirects the same modules to the sidecar shims and refuses the same
 * modules (`@tauri-apps/*`, `src/stores/**`, `src/components/**`). The
 * metafile check below also refuses desktop-only packages that would make
 * the worker depend on a window or on Electron.
 */
import { build } from 'esbuild';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SIDECAR_BUILD_RESOLUTION, shimPlugin, bundleGraphGuardPlugin } from './build-sidecar.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

const FORBIDDEN_INPUTS = [
  /^src\/stores\//,
  /^src\/components\//,
  /^node_modules\/zustand\//,
  /^node_modules\/electron\//,
  /^node_modules\/react\//,
  /^node_modules\/react-dom\//,
];

export async function buildWorker({ outfile }) {
  const result = await build({
    entryPoints: [path.resolve(root, 'server/src/worker/main.ts')],
    outfile,
    bundle: true,
    platform: 'node',
    target: 'node24',
    format: 'esm',
    sourcemap: false,
    minify: false,
    metafile: true,
    logLevel: 'error',
    ...SIDECAR_BUILD_RESOLUTION,
    plugins: [shimPlugin, bundleGraphGuardPlugin],
    banner: {
      js:
        "import { createRequire as __abuCreateRequire } from 'node:module';\n" +
        "import { fileURLToPath as __abuFileURLToPath } from 'node:url';\n" +
        "import { dirname as __abuDirname } from 'node:path';\n" +
        'const require = __abuCreateRequire(import.meta.url);\n' +
        'const __filename = __abuFileURLToPath(import.meta.url);\n' +
        'const __dirname = __abuDirname(__filename);\n',
    },
  });
  const forbidden = Object.keys(result.metafile.inputs)
    .map(input => path.relative(root, path.resolve(root, input)).split(path.sep).join('/'))
    .filter(input => FORBIDDEN_INPUTS.some(pattern => pattern.test(input)));
  if (forbidden.length) throw new Error(`[build-worker] Forbidden modules in the worker bundle: ${forbidden.join(', ')}`);
  return result.metafile;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const outfile = path.resolve(root, process.argv[2] ?? 'server/dist/worker.mjs');
  buildWorker({ outfile }).then(() => console.log(`[build-worker] ${path.relative(root, outfile)} built`), (error) => {
    console.error('[build-worker] build failed:', error);
    process.exit(1);
  });
}

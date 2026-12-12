/**
 * Bundle the cloud worker (server/src/worker/main.ts) into one ESM file.
 *
 * The worker shares the agent loop with the sidecar. Its filesystem
 * bindings expose the task environment and run-owned resources. The
 * module allowlist is checked before publishing the in-memory build.
 */
import { build } from 'esbuild';
import * as fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SIDECAR_BUILD_RESOLUTION, shimPlugin, bundleGraphGuardPlugin } from './build-sidecar.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

// shared/formats: read agent, skill and plugin metadata shared by the desktop and worker.
const sharedFormats = new Set(['pluginAgentFormat', 'pluginManifestError', 'pluginSpec', 'skillDirName', 'specFields']
  .map(name => `shared/formats/${name}.mjs`));
// sidecar/src: run the shared agent loop, mirror settings, exchange RPC frames and persist conversations.
const sidecarModules = new Set([
  'agentLoopHost', 'agentRunContext', 'bootstrap', 'conversationRunMirror',
  'conversationFsNode', 'conversationWriterNode', // Read and publish the conversation ledger and its snapshots.
  'localTools/index', // Register tool definitions consumed by the shared loop.
  'enterpriseEntitlementMirror', 'localPathBoundTools', 'portFrameCoalescer', 'portFrameSenders',
  'protocol', 'rpcClient', 'runtimeHostContext', 'runtimeTrace', 'settingsMirror', 'settingsMirrorInstance',
  'subagentRunContext', 'toolInvokeResult', 'usageFrame',
  // sidecar/src/shims: bind shared runtime ports, including ledger reads, memory scans and delegated media storage.
  ...['abortRegistryRun', 'aiEditSnapshotsRun', 'authorizedFileOperationRun', 'authorizedPathsReaderRun', 'builtinsRun',
    'capsPortRun', 'chatDeltaRun', 'compatEvents', 'computerToolsAxRun', 'computerUseStatusRun', 'consoleTelemetryTargetRun',
    'conversationReaderRun', 'conversationStorageRun', 'defaultWorkspaceRun', 'delegatedMediaStoreRun', 'enterpriseCredsRun',
    'enterpriseEntitlementRun', 'entryOrchestrationRun', 'executionPortRun', 'fileReadRecordsRun', 'i18nRun', 'langfuseRun',
    'lifecycleHooksRun', 'logger', 'memdirExtractorRun', 'memdirPaths', 'memdirScan', 'notificationsRun', 'permissionBridgeRun',
    'platformRun', 'pluginOsRun', 'sandboxRecoveryRun', 'scratchpadPortRun', 'selectChatAdapterRun', 'sessionDirRun',
    'settingsReaderRun', 'skillNamePolicyRun', 'subagentRunnerRun', 'taskCommandInvokeRun', 'tauriCoreInvokeRun', 'tauriFetch',
    'tauriPathRun', 'toolInvokerRun', 'usageSinkRun', 'userInputQueueRun', 'workspaceReaderRun'].map(name => `shims/${name}`),
].map(name => `sidecar/src/${name}.ts`));
const packages = new Set([
  // Model and HTTP clients, including their authentication and transport dependencies.
  '@anthropic-ai/sdk', 'undici', 'standardwebhooks', '@stablelib/base64', 'fast-sha256', 'eventsource-parser',
  // Validate device tool inputs and protocol messages, and hash canonical operation arguments.
  '@cfworker/json-schema', 'zod', 'json-canonicalize', 'unicode-case-folding',
  // Extract article text from HTML, including DOM, selector and CSS dependencies.
  '@mozilla/readability', 'linkedom', 'htmlparser2', 'dom-serializer', 'domelementtype', 'domhandler', 'domutils',
  'entities', 'css-select', 'css-what', 'cssom', 'boolbase', 'nth-check', 'uhyphen',
  // Read documents and archives supplied as task-environment bytes.
  'fflate', 'geometry-interfaces', 'pdfjs-dist', 'tar', 'xlsx',
  // Detect image file headers before passing bytes to sharp.
  'file-type', '@tokenizer/inflate', '@tokenizer/token', 'strtok3', 'token-types', 'uint8array-extras',
  '@borewit/text-codec', 'ieee754', 'debug', 'ms', 'supports-color', 'has-flag',
  // Parse resource metadata, match paths, compare text and format command output.
  'yaml', 'semver', 'minimatch', 'balanced-match', 'brace-expansion', 'diff', 'ansi-regex', 'strip-ansi',
]);
const sourceRoots = [
  'server/src/worker/', // Worker entry point and hosts for tools, run resources and conversation artifacts.
  'protocol/src/', // Schemas for messages crossing the daemon pipe.
  'src/core/', // Shared agent loop, model adapters, tool implementations and session logic.
  'src/types/', // Domain types and constants referenced by the shared runtime.
  'src/utils/', // Shared helpers for text, paths and platform conventions.
  'src/i18n/', // Locale selection and translated tool results.
  'src/enterprise-modules-stub/', // Personal-mode defaults used by the open-source build.
];

function allowed(input) {
  if (sharedFormats.has(input) || sidecarModules.has(input) || sourceRoots.some(prefix => input.startsWith(prefix))) return true;
  const dependencies = input.split('node_modules/');
  if (dependencies.shift() !== '' || !dependencies.length) return false;
  return dependencies.every(part => packages.has(part.split('/').slice(0, part.startsWith('@') ? 2 : 1).join('/')));
}

const resourceFs = path.join(root, 'server/src/worker/hosts/workerResourceFs.ts');
const envBridge = path.join(root, 'server/src/worker/hosts/workerEnvBridge.ts');
const workerBindings = {
  name: 'worker-files',
  setup(builder) {
    builder.onResolve({ filter: /^@tauri-apps\/plugin-fs$/ }, () => ({ path: resourceFs }));
    builder.onResolve({ filter: /^\.\/pluginFsRun$/ }, args =>
      args.importer === path.join(root, 'sidecar/src/shims/sessionDirRun.ts') ? { path: resourceFs } : null);
    builder.onResolve({ filter: /(?:^|\/)fsBridge(?:\.ts)?$/ }, args => {
      const target = args.path.startsWith('@/') ? path.resolve(root, 'src', args.path.slice(2)) : path.resolve(args.resolveDir, args.path);
      return target.replace(/\.ts$/, '') === path.join(root, 'src/core/tools/fsBridge') ? { path: envBridge } : null;
    });
  },
};

export async function buildWorker({ outfile, entry = path.resolve(root, 'server/src/worker/main.ts') }) {
  const result = await build({
    absWorkingDir: root,
    entryPoints: [entry],
    outfile,
    write: false,
    bundle: true,
    platform: 'node',
    target: 'node24',
    format: 'esm',
    sourcemap: false,
    minify: false,
    metafile: true,
    logLevel: 'error',
    // Scales images for read_file with its native parts, which the server release ships in
    // node_modules beside the worker (scripts/release-server.mjs `bundleSharp`).
    external: ['sharp'],
    ...SIDECAR_BUILD_RESOLUTION,
    plugins: [workerBindings, shimPlugin, bundleGraphGuardPlugin],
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
    .filter(input => !allowed(input));
  if (forbidden.length) throw new Error(`[build-worker] Forbidden modules in the worker bundle: ${forbidden.join(', ')}`);
  await fs.mkdir(path.dirname(outfile), { recursive: true });
  const staged = `${outfile}.${randomUUID()}.partial`;
  try {
    await fs.writeFile(staged, result.outputFiles[0].contents, { flag: 'wx' });
    await fs.rename(staged, outfile);
  } finally {
    await fs.rm(staged, { force: true });
  }
  return result.metafile;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const outfile = path.resolve(root, process.argv[2] ?? 'server/dist/abu-worker.mjs');
  buildWorker({ outfile }).then(() => console.log(`[build-worker] ${path.relative(root, outfile)} built`), (error) => {
    console.error('[build-worker] build failed:', error);
    process.exit(1);
  });
}

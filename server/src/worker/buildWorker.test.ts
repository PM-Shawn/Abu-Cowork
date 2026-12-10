import path from 'node:path';
import * as fs from 'node:fs/promises';
import { afterEach, it, expect } from 'vitest';
import { buildWorker } from '../../../scripts/build-worker.mjs';

const directories: string[] = [];
afterEach(async () => {
  for (const directory of directories.splice(0)) await fs.rm(directory, { recursive: true, force: true });
});

it.each(['src/stores/chatStore.ts', 'node_modules/react/index.js', 'electron/browserTabClose.cjs',
  'sidecar/src/fsHost.ts', 'sidecar/src/shims/pluginFsRun.ts'])('rejects %s without writing a worker', async entry => {
  const directory = await fs.mkdtemp(path.resolve('.agent', 'worker-graph-'));
  directories.push(directory);
  const outfile = path.join(directory, 'worker.mjs');
  await expect(buildWorker({ outfile, entry: path.resolve(entry) })).rejects.toThrow(/Forbidden|not allowed/);
  await expect(fs.stat(outfile)).rejects.toMatchObject({ code: 'ENOENT' });
});

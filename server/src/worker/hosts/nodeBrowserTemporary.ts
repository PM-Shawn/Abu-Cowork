import { randomUUID } from 'node:crypto';
import type { EnvFiles } from './envFiles';
import { ENV_HOME } from './envFiles';

export async function createNodeBrowserTemporary(env: EnvFiles) {
  const directory = ENV_HOME + '/.abu/browser-downloads/' + randomUUID();
  await env.makeDirectories(directory);
  return directory;
}

import { existsSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { totalmem } from 'node:os';
import type { Duplex } from 'node:stream';
import { acquireEnvironment, environmentId, removeProbeDirectory, validateLimits, withProbeDirectory, type EnvDriver } from './driver';
import { dirname, join } from 'node:path';
import { EgressProxy } from './egressProxy';
import { attachEnvironment } from './frames';
import { grantTaskFolder } from './taskFolders';

export const envctlSocket = '/run/abu/envctl.sock';
type Request = { op: string; [key: string]: unknown };
type Reply = Record<string, unknown>;
/** Usage and limits that envctl reads from the environment's cgroup. */
export interface CgroupState { bytes: number; memoryMax: string; cpuMax: string; pidsMax: string; oomKills: number }

function abortError(signal: AbortSignal): Error {
  return Object.assign(new Error('The operation was aborted', { cause: signal.reason }), { name: 'AbortError' });
}

export async function envctlRequest(wire: Duplex, request: Request): Promise<Reply> {
  let acknowledged = false;
  try {
    const json = Buffer.from(JSON.stringify(request));
    if (json.length > 4096) throw new Error('Environment request exceeds 4096 bytes');
    wire.write(Buffer.concat([json, Buffer.from('\n')]));
    let reply = Buffer.alloc(0);
    let tail: Buffer | undefined;
    let result: Reply | undefined;
    for await (const chunk of wire.iterator({ destroyOnReturn: false })) {
      reply = Buffer.concat([reply, chunk]);
      if (reply.length < 4) continue;
      const length = reply.readUInt32BE();
      if (length < 1 || length > 65536) throw new Error('Invalid envctl reply length');
      if (reply.length < 4 + length) continue;
      const message = JSON.parse(reply.toString('utf8', 4, 4 + length));
      if (message.ok !== true) throw new Error(message.error ?? 'Invalid envctl reply');
      result = message;
      tail = reply.subarray(4 + length);
      break;
    }
    if (!tail || !result) throw new Error('Incomplete envctl reply');
    if (tail.length) wire.unshift(tail);
    acknowledged = true;
    return result;
  } finally {
    if (!acknowledged) wire.destroy();
  }
}

async function action(request: Request, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const wire = createConnection(envctlSocket);
  const onAbort = () => { wire.destroy(abortError(signal!)); };
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const reply = await envctlRequest(wire, request);
    wire.end();
    return reply;
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
}

type Tree = { envId: string } | { workspace: { kind: 'upload' | 'cloudFolder'; id: string } };

/** Grants the abu group access to entries written by the task account before the daemon touches them. */
export async function envctlGrantAccess(request: Tree): Promise<void> {
  environmentId('envId' in request ? request.envId : request.workspace.id);
  await action({ op: 'grantAccess', ...request });
}

export async function cgroupState(envId: string): Promise<CgroupState> {
  const { bytes, memoryMax, cpuMax, pidsMax, oomKills } = await action({ op: 'memoryCurrent', envId: environmentId(envId) });
  const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
  if (!count(bytes) || !count(oomKills) || typeof memoryMax !== 'string' || typeof cpuMax !== 'string' || typeof pidsMax !== 'string') {
    throw new Error('Invalid cgroup state');
  }
  return { bytes, memoryMax, cpuMax, pidsMax, oomKills };
}

export class RunscDriver implements EnvDriver {
  private readonly proxy: (id: string) => EgressProxy;
  constructor(proxy = (id: string) => new EgressProxy(id)) { this.proxy = proxy; }
  withProbeDirectories<T>(dataDir: string, envId: string, run: () => Promise<T>) {
    return withProbeDirectory(join(dataDir, 'workspaces'), envId, run, () => grantTaskFolder(dataDir, 'workspaces', envId));
  }
  removeProbeDirectory(base: string, envId: string) {
    return removeProbeDirectory(base, envId, () => grantTaskFolder(dirname(base), 'workspaces', envId));
  }
  probeDirectories(dataDir: string) {
    return [join(dataDir, 'workspaces')];
  }
  /** envctl keeps a bundle in the data directory's `envs` for each environment it holds, from before creation until deletion. */
  async listEnvironments(dataDir: string, prefix: string) {
    const bundles = join(dataDir, 'envs');
    return existsSync(bundles) ? (await readdir(bundles)).filter(name => name.startsWith(prefix)) : [];
  }
  async remove(envId: string) {
    await action({ op: 'delete', envId: environmentId(envId) });
  }
  create(envId: string, opts: Parameters<EnvDriver['create']>[1], signal?: AbortSignal) {
    return acquireEnvironment(envctlSocket + '/' + envId, () => this.createEnvironment(envId, opts, signal));
  }
  private async createEnvironment(envId: string, opts: Parameters<EnvDriver['create']>[1], signal?: AbortSignal) {
    environmentId(envId);
    validateLimits(opts.limits, totalmem(), opts.imageKind);
    const { workspace, imageVersion, imageKind, limits: { upperBytes, memoryBytes } } = opts;
    signal?.throwIfAborted();
    // Wait for ownership of an in-flight allocation so the probe can always delete it.
    await action({ op: 'create', envId, workspace, imageVersion, imageKind, upperBytes, memoryBytes });
    let ready = false;
    try {
      await action({ op: 'start', envId }, signal);
      const connection = await this.connect(envId, signal);
      await connection.ready;
      ready = true;
      return connection.handle;
    } finally {
      if (!ready) await action({ op: signal ? 'delete' : 'stop', envId });
    }
  }

  open(envId: string) {
    // A paused environment handles its queued handshake as soon as it resumes.
    return acquireEnvironment(envctlSocket + '/' + envId, async () => (await this.connect(envId)).handle);
  }

  private async connect(envId: string, signal?: AbortSignal) {
    environmentId(envId);
    signal?.throwIfAborted();
    const wire = createConnection(envctlSocket);
    const onAbort = () => { wire.destroy(abortError(signal!)); };
    signal?.addEventListener('abort', onAbort, { once: true });
    const detach = () => { signal?.removeEventListener('abort', onAbort); };
    try {
      await envctlRequest(wire, { op: 'exec', envId });
      const perform = async (op: string) => { await action({ op, envId }); };
      const handle = attachEnvironment(wire, {
        pause: () => perform('pause'), resume: () => perform('resume'),
        reclaim: async () => { await perform('stop'); wire.destroy(); },
        destroy: async () => { await perform('delete'); wire.destroy(); },
        memoryCurrent: async () => (await cgroupState(envId)).bytes,
      }, this.proxy(envId));
      const ready = handle.ready().finally(detach);
      void ready.then(undefined, error => wire.destroy(error));
      return { handle, ready };
    } catch (error) {
      detach();
      throw error;
    }
  }
}

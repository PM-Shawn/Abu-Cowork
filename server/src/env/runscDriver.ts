import { existsSync, lstatSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { totalmem } from 'node:os';
import type { Duplex } from 'node:stream';
import { acquireEnvironment, destroyEnvironment, environmentBindingSchema, environmentId, environmentParameters, inspectEnvironment, MissingEnvironmentLayer, removeProbeDirectory, validateLimits, withCleanup, withProbeDirectory, type EnvDriver, type EnvironmentBinding, type EnvironmentStatus, type RuntimeEnvDriver } from './driver';
import { dirname, join } from 'node:path';
import { EgressProxy } from './egressProxy';
import { attachEnvironment } from './frames';
import { refreshSkills, verifySkills } from './skills';
import { grantTaskFolder } from './taskFolders';
import { markServiceError, markTemporary } from './temporaryErrors';

export const envctlSocket = '/run/abu/envctl.sock';
type Request = { op: string; [key: string]: unknown };
type Reply = Record<string, unknown>;
/** Usage and limits that envctl reads from the environment's cgroup. */
export interface CgroupState { bytes: number; memoryMax: string; cpuMax: string; pidsMax: string; oomKills: number }
const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** An error envctl replied with. `retryable`: a task changed the tree while envctl read it. */
export class EnvctlFailure extends Error {
  readonly retryable: boolean;
  constructor(message: string, retryable: boolean) {
    super(message);
    this.name = 'EnvctlFailure';
    this.retryable = retryable;
    if (retryable) markTemporary(this);
  }
}

/** abu-envctl replied in an older protocol than this server needs; only the install command updates it. */
export class EnvctlVersionMismatch extends Error {
  constructor(missing: string) {
    super(`abu-envctl replied without ${missing}: it is older than this server needs; run the install command to update the server`);
    this.name = 'EnvctlVersionMismatch';
  }
}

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
      if (message.ok !== true) {
        if (typeof message.error !== 'string') throw new Error('Invalid envctl reply');
        if (message.error === 'missingLayer') throw new MissingEnvironmentLayer();
        throw new EnvctlFailure(message.error, message.retryable === true);
      }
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

function connectEnvctl() {
  return createConnection(envctlSocket).once('error', markServiceError);
}

async function action(request: Request, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const wire = connectEnvctl();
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

function checkedTree(request: Tree): Tree {
  environmentId('envId' in request ? request.envId : request.workspace.id);
  return request;
}

/**
 * Tasks write as uid 1000 and may make their folders private; envctl measures them as root. It
 * uses the environment's project quota where the filesystem keeps one; that quota also covers the
 * environment's task folder (`includesWorkspace`), with what the folder held when the environment
 * was created (`initialWorkspaceBytes`). `projectQuota` tells which way the bytes were measured.
 */
export async function envctlUsage(request: Tree): Promise<{ bytes: number; includesWorkspace: boolean; initialWorkspaceBytes: number; projectQuota: boolean }> {
  const { bytes, includesWorkspace, initialWorkspaceBytes, projectQuota } = await action({ op: 'usage', ...checkedTree(request) });
  if (projectQuota === undefined) throw new EnvctlVersionMismatch('projectQuota');
  if (!count(bytes) || typeof includesWorkspace !== 'boolean' || typeof projectQuota !== 'boolean'
    || !count(initialWorkspaceBytes)) throw new Error('Invalid envctl usage reply');
  return { bytes, includesWorkspace, initialWorkspaceBytes, projectQuota };
}

/**
 * A restore writes task and cloud folders as the daemon's account; envctl hands what that account
 * owns there to the task account, so tasks may change modes and times of what they get back.
 */
export async function envctlAdoptRestored(workspace: { kind: 'upload' | 'cloudFolder'; id: string }): Promise<void> {
  environmentId(workspace.id);
  await action({ op: 'adoptRestored', workspace });
}

/**
 * Files the daemon puts in the task folder of an environment for the user take none of the task's
 * room: with a project quota, envctl raises the environment's limit by their size. Call it after
 * the files are written; envctl refuses an environment without a project quota.
 */
export async function envctlAddWorkspaceBytes(envId: string, bytes: number): Promise<void> {
  environmentId(envId);
  if (!Number.isSafeInteger(bytes) || bytes < 0) throw new Error('Invalid task folder byte count');
  await action({ op: 'addWorkspaceBytes', envId, bytes });
}

/**
 * The daemon runs as abu without capabilities. Before it reads or writes a tree a task wrote,
 * envctl gives the abu group what the task account has there. A task changing the tree meanwhile
 * makes it fail with a retryable `EnvctlFailure`.
 */
export async function envctlGrantAccess(request: Tree): Promise<void> {
  await action({ op: 'grantAccess', ...checkedTree(request) });
}

export async function cgroupState(envId: string): Promise<CgroupState> {
  const { bytes, memoryMax, cpuMax, pidsMax, oomKills } = await action({ op: 'memoryCurrent', envId: environmentId(envId) });
  if (!count(bytes) || !count(oomKills) || typeof memoryMax !== 'string' || typeof cpuMax !== 'string' || typeof pidsMax !== 'string') {
    throw new Error('Invalid cgroup state');
  }
  return { bytes, memoryMax, cpuMax, pidsMax, oomKills };
}

export class RunscDriver implements RuntimeEnvDriver {
  /** The envctl delete operation moves the entire bundle to envs/.removed for disposal. */
  readonly removeConversationDirectory = undefined;
  /** envctl runs its environments on this host. */
  readonly totalMemoryBytes = totalmem();
  private readonly proxy: (id: string) => EgressProxy;
  constructor(proxy = (id: string) => new EgressProxy(id)) { this.proxy = proxy; }
  readonly meter = {
    environmentBytes: (id: string) => envctlUsage({ envId: id }),
    workspaceBytes: async (root: 'workspaces' | 'cloud-folders', id: string) =>
      (await envctlUsage({ workspace: { kind: root === 'cloud-folders' ? 'cloudFolder' : 'upload', id } })).bytes,
  };
  /** A task in the probe environment may close what it wrote; envctl opens it before removal. */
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
    validateLimits(opts.limits, this.totalMemoryBytes, opts.imageKind);
    const { workspace, imageVersion, imageKind, limits: { upperBytes, memoryBytes } } = opts;
    signal?.throwIfAborted();
    // Wait for ownership of an in-flight allocation so the probe can always delete it.
    if (opts.layer === 'existing') {
      await action({ op: 'recreate', envId, expected: environmentParameters(opts), limits: opts.limits });
    } else await action({ op: 'create', envId, workspace, imageVersion, imageKind, upperBytes, memoryBytes });
    let ready = false;
    return withCleanup(async () => {
      await action({ op: 'start', envId }, signal);
      const connection = await this.connect(envId, signal);
      await connection.ready;
      ready = true;
      return connection.handle;
    }, async () => {
      if (!ready) await action({ op: signal && opts.layer !== 'existing' ? 'delete' : 'stop', envId });
    });
  }

  open(envId: string) {
    // A paused environment handles its queued handshake as soon as it resumes.
    return acquireEnvironment(envctlSocket + '/' + envId, async () => (await this.connect(envId)).handle);
  }

  verifySkills(envId: string, runId: string) {
    const bundle = join('/var/lib/abu/envs', environmentId(envId));
    verifySkills(join(bundle, 'skills'), runId, join(bundle, 'skills-owner.json'));
  }

  status(envId: string, expected: EnvironmentBinding): Promise<EnvironmentStatus> {
    return inspectEnvironment(envctlSocket + '/' + envId, async expire => {
      const status = await this.inspect(envId, expected);
      if (status !== 'running' && status !== 'paused') expire();
      return status;
    });
  }

  private async inspect(envId: string, expected: EnvironmentBinding): Promise<EnvironmentStatus> {
    const { status, recorded } = await action({ op: 'status', envId: environmentId(envId), expected: environmentParameters(expected) });
    if (status === 'changed') return { status, recorded: environmentBindingSchema.parse(recorded) };
    if (status === 'running' || status === 'paused' || status === 'reclaimed' || status === 'missing' || status === 'foreign') return status;
    throw new Error('Invalid environment status');
  }

  destroy(envId: string, expected?: EnvironmentBinding): Promise<void> {
    environmentId(envId);
    return destroyEnvironment(envctlSocket + '/' + envId, async () => {
      if (expected) {
        await action({ op: 'delete', envId, expected: environmentParameters(expected) });
        return;
      }
      const root = '/var/lib/abu/envs';
      if (!lstatSync(root).isDirectory()) throw new Error('Invalid environment directory');
      if (lstatSync(join(root, envId), { throwIfNoEntry: false })) await action({ op: 'delete', envId });
    });
  }

  private async connect(envId: string, signal?: AbortSignal) {
    environmentId(envId);
    signal?.throwIfAborted();
    const wire = connectEnvctl();
    const onAbort = () => { wire.destroy(abortError(signal!)); };
    signal?.addEventListener('abort', onAbort, { once: true });
    const detach = () => { signal?.removeEventListener('abort', onAbort); };
    try {
      await envctlRequest(wire, { op: 'exec', envId, isolatedAccounts: true });
      const bundle = join('/var/lib/abu/envs', envId);
      const perform = async (op: string) => { await action({ op, envId }); };
      const handle = attachEnvironment(wire, {
        // envctl prepares this group-writable directory under a root-controlled bundle.
        refreshSkills: sources => refreshSkills(join(bundle, 'skills'), sources, join(bundle, 'skills-owner.json')),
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

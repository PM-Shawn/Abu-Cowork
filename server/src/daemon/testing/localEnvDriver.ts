import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import * as fs from 'node:fs/promises';
import type { Socket } from 'node:net';
import path from 'node:path';
import { PassThrough, type Duplex } from 'node:stream';
import { text } from 'node:stream/consumers';
import { scheduler } from 'node:timers/promises';
import { refreshSkills, verifySkills } from '../../env/skills';
import type { DirEntry, EnvDriver, EnvHandle, EnvPath, ExecSession, Limits, RuntimeEnvDriver, Workspace } from '../../env/driver';
import { environmentId, isConnectorEnvironmentId, MissingEnvironmentLayer, removeProbeDirectory, withProbeDirectory } from '../../env/driver';

// A task environment for daemon tests on a machine without envctl or Docker: three
// directories stand in for `/workspace`, `/home/abu` and the read-only
// `/opt/abu-skills`, commands run as local
// processes, and the lifecycle (pause, resume, reclaim) is recorded with the state a
// real driver would leave. A reclaimed environment keeps its directories, as the real
// writable layer does, and its running processes are killed.

export interface LocalEnvironment {
  workspace: string;
  home: string;
  skills: string;
  state: 'running' | 'paused' | 'reclaimed';
  /** What `memoryCurrent` reports. */
  memoryBytes: number;
  creations: number;
  processes: Set<ChildProcess>;
}

function notFound(error: NodeJS.ErrnoException): never {
  // envd reports a missing path with the Rust `io::Error` text.
  if (error.code === 'ENOENT') throw new Error('No such file or directory (os error 2)');
  throw error;
}

function signalGroup(child: ChildProcess, signal: 'SIGTERM' | 'SIGKILL' | 0) {
  if (child.pid === undefined) return 'gone';
  try {
    process.kill(-child.pid, signal);
    return 'sent';
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return 'gone';
    // XNU skips zombies in killpg. Probe until the group disappears after SIGKILL.
    if (process.platform === 'darwin' && code === 'EPERM' && child.signalCode === 'SIGKILL' && signal !== 'SIGTERM') return 'exiting';
    throw error;
  }
}

async function drainTaskGroup(child: ChildProcess) {
  // A fork during the first signal can keep the output pipes open past leader exit.
  for (;;) {
    const present = signalGroup(child, 0);
    if (present === 'gone') return;
    if (present === 'sent' && signalGroup(child, 'SIGKILL') === 'gone') return;
    await scheduler.yield();
  }
}

function stopTaskGroup(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return drainTaskGroup(child);
  if (signalGroup(child, 'SIGKILL') === 'gone') return;
  return once(child, 'exit').then(() => drainTaskGroup(child));
}

// Keep the detached group leader alive until disposal, even when the command left
// descendants without open streams. Only the leader owns the status and control pipes.
const taskLeader = `
  trap ':' TERM
  exec 5>&2 2>/dev/null
  "$@" 2>&5 3>&- 4<&- 5>&-
  result=$?
  exec 0<&- 1>&- 5>&-
  printf '%s' "$result" >&3
  exec 3>&-
  read -r control <&4
  kill -KILL 0
`;

async function taskExit(child: ChildProcess): Promise<number | undefined> {
  const [status] = await Promise.all([text(child.stdio[3] as Socket), once(child.stdout!, 'end'), once(child.stderr!, 'end')]);
  if (!status) return;
  child.unref();
  (child.stdio[4] as Socket).unref();
  return Number(status);
}

export class LocalEnvDriver implements RuntimeEnvDriver {
  readonly root: string;
  readonly environments = new Map<string, LocalEnvironment>();
  /** Lifecycle actions in order, as `action:envId`. */
  readonly log: string[] = [];
  /** The limits each environment was last created with. */
  readonly limits = new Map<string, Limits>();
  /** The memory of the runtime these environments stand in for. */
  totalMemoryBytes = 8 * 2 ** 30;
  memoryBytes: number;
  private readonly onExec: () => void;
  private readonly dataDir: string | undefined;
  private readonly stopping = new WeakMap<ChildProcess, Promise<void>>();

  /**
   * `onExec` runs after each command starts. With `dataDir`, `/workspace` is the folder the
   * real drivers mount there (`workspaces/<id>` or `cloud-folders/<id>` of the data
   * directory), so the daemon's storage checks read the files the task writes; as with the
   * real drivers, the folder must exist before the environment is created.
   */
  constructor(root: string, options: { memoryBytes?: number; onExec?: () => void; dataDir?: string } = {}) {
    this.root = root;
    this.memoryBytes = options.memoryBytes ?? 0;
    this.onExec = options.onExec ?? (() => {});
    this.dataDir = options.dataDir;
  }

  /** Tests that drive environments directly create them without options. */
  async create(envId: string, opts?: Parameters<EnvDriver['create']>[1]): Promise<EnvHandle> {
    if (opts) this.limits.set(envId, opts.limits);
    const existing = this.environments.get(envId);
    if (opts?.layer === 'existing' && !existing) throw new MissingEnvironmentLayer();
    if (existing && existing.state !== 'reclaimed') throw new Error('Environment already exists');
    const workspace = await this.workspacePath(envId, opts?.workspace);
    const home = path.join(this.root, envId, 'home');
    const skills = path.join(this.root, envId, 'skills');
    await fs.mkdir(home, { recursive: true });
    await fs.mkdir(skills, { recursive: true });
    const environment: LocalEnvironment = existing ?? { workspace, home, skills, state: 'running', memoryBytes: this.memoryBytes, creations: 0, processes: new Set() };
    environment.state = 'running';
    environment.creations += 1;
    this.environments.set(envId, environment);
    this.log.push(`create:${envId}`);
    return this.handle(envId, environment);
  }

  verifySkills(envId: string, runId: string) {
    verifySkills(path.join(this.root, envId, 'skills'), runId);
  }

  async status(envId: string) {
    const environment = this.environments.get(envId);
    return environment ? environment.state : 'missing' as const;
  }

  async remove(envId: string) {
    await this.destroy(envId);
  }

  async open(envId: string): Promise<EnvHandle> {
    const environment = this.environments.get(envId);
    if (!environment || environment.state === 'reclaimed') throw new Error('Environment is stopped');
    return this.handle(envId, environment);
  }

  private async workspacePath(envId: string, workspace: Workspace | undefined): Promise<string> {
    if (this.dataDir === undefined) {
      const own = path.join(this.root, envId, 'workspace');
      await fs.mkdir(own, { recursive: true });
      return own;
    }
    if (!workspace) throw new Error('An environment over the data directory needs its workspace');
    const mounted = path.join(this.dataDir, workspace.kind === 'cloudFolder' ? 'cloud-folders' : 'workspaces', environmentId(workspace.id));
    // Docker refuses a missing bind source and envctl opens the folder without creating it.
    if (!(await fs.lstat(mounted)).isDirectory()) throw new Error(`The workspace is no directory: ${mounted}`);
    return mounted;
  }

  private stopTask(environment: LocalEnvironment, child: ChildProcess) {
    const pending = this.stopping.get(child);
    if (pending) return pending;
    const stopped = Promise.all([stopTaskGroup(child), once(child, 'close')]).then(() => {
      environment.processes.delete(child);
    });
    this.stopping.set(child, stopped);
    return stopped;
  }

  async destroy(envId: string): Promise<void> {
    environmentId(envId);
    const connector = isConnectorEnvironmentId(envId);
    const environment = this.environments.get(envId);
    if (environment) await Promise.all([...environment.processes].map((child) => {
      if (!connector) return this.stopTask(environment, child);
      const closed = once(child, 'close');
      child.kill('SIGKILL');
      return closed;
    }));
    const root = path.join(this.root, envId);
    if (connector || this.dataDir !== undefined) await fs.rm(root, { recursive: true, force: true });
    else {
      // The unmounted test workspace lives beside the writable layer and outlives it.
      await fs.rm(path.join(root, 'home'), { recursive: true, force: true });
      await fs.rm(path.join(root, 'skills'), { recursive: true, force: true });
    }
    this.environments.delete(envId);
  }

  private hostPath(environment: LocalEnvironment, value: string): string {
    if (value === '/workspace' || value.startsWith('/workspace/')) return path.join(environment.workspace, value.slice('/workspace'.length));
    if (value === '/home/abu' || value.startsWith('/home/abu/')) return path.join(environment.home, value.slice('/home/abu'.length));
    return value;
  }

  private envPath(environment: LocalEnvironment, target: EnvPath): string {
    const segments = target.path.split('/').filter(Boolean);
    if (segments.includes('..')) throw new Error('Path leaves its root');
    return path.join(environment[target.root], ...segments);
  }

  /** The path of a change; the skills root is read-only, as envd keeps it. */
  private writablePath(environment: LocalEnvironment, target: EnvPath): string {
    if (target.root === 'skills') throw new Error('Read-only file system (os error 30)');
    return this.envPath(environment, target);
  }

  private handle(envId: string, environment: LocalEnvironment): EnvHandle {
    const usable = () => {
      if (environment.state !== 'running') throw new Error(`Environment is ${environment.state}`);
    };
    return {
      exec: (cmd, opts): ExecSession => {
        usable();
        const [program, ...args] = cmd.map((value) => this.hostPath(environment, value));
        const connector = isConnectorEnvironmentId(envId);
        const child = spawn(connector ? program : '/bin/sh', connector ? args : ['-c', taskLeader, 'abu-task', program, ...args], {
          cwd: this.hostPath(environment, opts.cwd),
          env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: environment.home, ...opts.env },
          stdio: [opts.stdin ? 'pipe' : 'ignore', 'pipe', 'pipe', ...(connector ? [] : ['pipe', 'pipe'] as const)],
          // A process group of its own, as envd gives each command, so a stop reaches what it started.
          detached: true,
        });
        environment.processes.add(child);
        queueMicrotask(this.onExec);
        let exited = false;
        const exit = new Promise<number>((resolve, reject) => {
          child.once('close', (code, signal) => {
            if (!this.stopping.has(child)) environment.processes.delete(child);
            if (exited) return;
            exited = true;
            if (signal === 'SIGKILL' && environment.state === 'reclaimed') reject(new Error('Environment disconnected'));
            else resolve(code ?? 128);
          });
          if (!connector) void taskExit(child).then(code => {
            if (code === undefined) return;
            exited = true;
            resolve(code);
          }, reject);
        });
        return {
          ...(child.stdin ? { stdin: child.stdin } : {}),
          stdout: child.stdout!.pipe(new PassThrough()),
          stderr: child.stderr!.pipe(new PassThrough()),
          exit,
          terminate: async () => {
            if (exited || child.exitCode !== null || child.signalCode !== null) throw new Error('Unknown command');
            usable();
            signalGroup(child, 'SIGTERM');
          },
        };
      },
      file: {
        read: async (target) => { usable(); return fs.readFile(this.envPath(environment, target)).then(undefined, notFound); },
        write: async (target, bytes) => {
          usable();
          const file = this.writablePath(environment, target);
          await fs.mkdir(path.dirname(file), { recursive: true });
          await fs.writeFile(file, bytes);
        },
        mkdir: async (target) => { usable(); await fs.mkdir(this.writablePath(environment, target), { recursive: true }); },
        list: async (target): Promise<DirEntry[]> => {
          usable();
          const entries = await fs.readdir(this.envPath(environment, target), { withFileTypes: true }).then(undefined, notFound);
          return entries.map((entry) => ({
            name: entry.name,
            kind: entry.isFile() ? 'file' : entry.isDirectory() ? 'directory' : entry.isSymbolicLink() ? 'symlink' : 'other',
          }));
        },
        rename: async (target, to) => {
          usable();
          await fs.rename(this.writablePath(environment, target), this.writablePath(environment, { root: target.root, path: to })).then(undefined, notFound);
        },
        remove: async (target) => { usable(); await fs.rm(this.writablePath(environment, target), { recursive: true }).then(undefined, notFound); },
        digest: async (target) => {
          usable();
          return createHash('sha256').update(await fs.readFile(this.envPath(environment, target)).then(undefined, notFound)).digest('hex');
        },
      },
      cdp: (): Duplex => { throw new Error('The local test environment has no browser'); },
      pause: async () => { usable(); environment.state = 'paused'; this.log.push(`pause:${envId}`); },
      resume: async () => {
        if (environment.state !== 'paused') throw new Error(`Environment is ${environment.state}`);
        environment.state = 'running';
        this.log.push(`resume:${envId}`);
      },
      reclaim: async () => {
        environment.state = 'reclaimed';
        for (const child of environment.processes) {
          if (isConnectorEnvironmentId(envId)) child.kill('SIGKILL');
          else void this.stopTask(environment, child);
        }
        this.log.push(`reclaim:${envId}`);
      },
      refreshSkills: sources => refreshSkills(environment.skills, sources),
      memoryCurrent: async () => environment.memoryBytes,
      destroy: () => this.destroy(envId),
    };
  }
}

/**
 * The connector environment's driver for daemon tests: a local environment that, like
 * envctl, gets its folder in the data directory's `workspaces` for the environment's life.
 */
export class LocalConnectorDriver extends LocalEnvDriver {
  /** Every environment it created, in order. */
  readonly created: string[] = [];

  constructor(root: string, memoryBytes?: number, onExec?: () => void, dataDir?: string) {
    super(root, { memoryBytes, onExec, dataDir });
  }

  override async create(envId: string, opts?: Parameters<EnvDriver['create']>[1]): Promise<EnvHandle> {
    this.created.push(envId);
    return super.create(envId, opts);
  }

  withProbeDirectories<T>(dataDir: string, envId: string, run: () => Promise<T>): Promise<T> {
    return withProbeDirectory(path.join(dataDir, 'workspaces'), envId, run);
  }

  removeProbeDirectory(base: string, envId: string): Promise<void> {
    return removeProbeDirectory(base, envId);
  }

  probeDirectories(dataDir: string): string[] {
    return [path.join(dataDir, 'workspaces')];
  }

  async listEnvironments(_dataDir: string, prefix: string): Promise<string[]> {
    return [...this.environments.keys()].filter(id => id.startsWith(prefix));
  }

  async remove(envId: string): Promise<void> {
    await (await this.open(envId)).destroy();
    this.log.push(`remove:${envId}`);
  }
}

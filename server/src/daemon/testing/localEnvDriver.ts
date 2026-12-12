import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { PassThrough, type Duplex } from 'node:stream';
import { removeProbeDirectory, withProbeDirectory, type DirEntry, type EnvDriver, type EnvHandle, type EnvPath, type ExecSession, type Workspace } from '../../env/driver';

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

export class LocalEnvDriver implements EnvDriver {
  readonly root: string;
  readonly environments = new Map<string, LocalEnvironment>();
  /** Lifecycle actions in order, as `action:envId`. */
  readonly log: string[] = [];
  memoryBytes: number;
  private readonly onExec: () => void;
  private readonly dataDir: string | undefined;

  /**
   * `onExec` runs after each command starts. With `dataDir`, `/workspace` is the task's folder
   * in the daemon's data directory, the one the real drivers mount.
   */
  constructor(root: string, memoryBytes = 0, onExec: () => void = () => {}, dataDir?: string) {
    this.root = root;
    this.memoryBytes = memoryBytes;
    this.onExec = onExec;
    this.dataDir = dataDir;
  }

  async create(envId: string, opts?: { workspace: Workspace }): Promise<EnvHandle> {
    const existing = this.environments.get(envId);
    if (existing && existing.state !== 'reclaimed') throw new Error('Environment already exists');
    const workspace = this.dataDir && opts
      ? path.join(this.dataDir, opts.workspace.kind === 'cloudFolder' ? 'cloud-folders' : 'workspaces', opts.workspace.id)
      : path.join(this.root, envId, 'workspace');
    // The real drivers mount a folder that already exists.
    if (this.dataDir && !(await fs.stat(workspace)).isDirectory()) throw new Error('The task folder is missing');
    const home = path.join(this.root, envId, 'home');
    const skills = path.join(this.root, envId, 'skills');
    await fs.mkdir(workspace, { recursive: true });
    await fs.mkdir(home, { recursive: true });
    await fs.mkdir(skills, { recursive: true });
    const environment: LocalEnvironment = existing ?? { workspace, home, skills, state: 'running', memoryBytes: this.memoryBytes, creations: 0, processes: new Set() };
    environment.state = 'running';
    environment.creations += 1;
    this.environments.set(envId, environment);
    this.log.push(`create:${envId}`);
    return this.handle(envId, environment);
  }

  async open(envId: string): Promise<EnvHandle> {
    const environment = this.environments.get(envId);
    if (!environment || environment.state === 'reclaimed') throw new Error('Environment is stopped');
    return this.handle(envId, environment);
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
        const child = spawn(program, args, {
          cwd: this.hostPath(environment, opts.cwd),
          env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: environment.home, ...opts.env },
          stdio: [opts.stdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
        });
        environment.processes.add(child);
        queueMicrotask(this.onExec);
        let exited = false;
        const exit = new Promise<number>((resolve, reject) => child.once('close', (code, signal) => {
          exited = true;
          environment.processes.delete(child);
          if (signal === 'SIGKILL' && environment.state === 'reclaimed') reject(new Error('Environment disconnected'));
          else resolve(code ?? 128);
        }));
        return {
          ...(child.stdin ? { stdin: child.stdin } : {}),
          stdout: child.stdout!.pipe(new PassThrough()),
          stderr: child.stderr!.pipe(new PassThrough()),
          exit,
          terminate: async () => {
            if (exited || child.exitCode !== null || child.signalCode !== null) throw new Error('Unknown command');
            if (environment.state !== 'running') throw new Error(`Environment is ${environment.state}`);
            child.kill('SIGTERM');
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
        for (const child of environment.processes) child.kill('SIGKILL');
        this.log.push(`reclaim:${envId}`);
      },
      memoryCurrent: async () => environment.memoryBytes,
      destroy: async () => {
        // A deleted environment's processes end with it, as in a deleted sandbox.
        await Promise.all([...environment.processes].map((child) => {
          const closed = once(child, 'close');
          child.kill('SIGKILL');
          return closed;
        }));
        await fs.rm(path.join(this.root, envId), { recursive: true, force: true });
        this.environments.delete(envId);
      },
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

  override async create(envId: string, opts?: { workspace: Workspace }): Promise<EnvHandle> {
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

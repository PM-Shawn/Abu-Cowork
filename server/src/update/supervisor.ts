import { execFileSync, fork, type ChildProcess } from 'node:child_process';
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdtempSync, openSync, readFileSync, readlinkSync, readSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { connect } from 'node:net';
import { parseEnv } from 'node:util';
import { markActivated, restoreUpdateSnapshot, syncFile, versionId } from './install';

const STARTUP_TIMEOUT_MS = 120_000;
const RESTORE_EXIT = 75;

// W15 sends { type: 'abu:healthy' } over the child IPC channel after the database,
// endpoint, worker and task environment checks finish.
export function waitForStartup(child: ChildProcess): Promise<'healthy' | 'timeout' | 'exited'> {
  return new Promise((done) => {
    const finish = (result: 'healthy' | 'timeout' | 'exited') => {
      clearTimeout(timer);
      child.off('message', message);
      child.off('exit', exit);
      child.off('error', exit);
      done(result);
    };
    const message = (value: unknown) => {
      if (value && typeof value === 'object' && 'type' in value && value.type === 'abu:healthy') finish('healthy');
    };
    const exit = () => finish('exited');
    const timer = setTimeout(() => finish('timeout'), STARTUP_TIMEOUT_MS);
    child.on('message', message).once('exit', exit).once('error', exit);
  });
}

function pendingMarker(data: string): string {
  return join(data, 'update', 'pending');
}

function completeTrial(data: string): void {
  const pending = pendingMarker(data);
  const marker = readFileSync(pending, 'utf8');
  if (marker) {
    const { to } = JSON.parse(marker);
    rmSync(join(data, 'update', 'release-' + versionId(to)), { recursive: true, force: true });
  }
  unlinkSync(pending);
  syncFile(dirname(pending));
}

function switchToPrevious(install: string, from = 'previous', to = 'current', parent = 'versions'): void {
  const previous = join(install, from);
  if (dirname(realpathSync(previous)) !== realpathSync(join(install, parent))) {
    throw new Error(`${from} does not point inside ${parent}`);
  }
  const stage = mkdtempSync(join(install, '.restore-'));
  try {
    symlinkSync(readlinkSync(previous), join(stage, 'current'));
    renameSync(join(stage, 'current'), join(install, to));
    syncFile(install);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

/**
 * Returns the server and its helpers to the release before an installer trial that failed. A
 * trial that passed removed its pending marker: a later failure of the server keeps the release.
 */
export function restoreInstalledTools(install: string, data: string): boolean {
  const trial = join(install, 'install-trial');
  if (!existsSync(trial) || !lstatSync(pendingMarker(data), { throwIfNoEntry: false })?.isFile()) return false;
  const current = realpathSync(join(install, 'current'));
  if (current !== realpathSync(trial) && current !== realpathSync(join(install, 'previous'))) return false;
  switchToPrevious(install, 'previous-tools', 'installed-tools', 'host-tools');
  switchToPrevious(install);
  unlinkSync(trial);
  return true;
}

export function restoreCurrent(install: string, data: string): void {
  switchToPrevious(install);
  restoreUpdateSnapshot(install, data);
  completeTrial(data);
}

/** Returns true when the installer trial also restored the host tools. */
export function restorePendingVersion(install: string, data: string, log = console.error): boolean {
  const path = pendingMarker(data);
  if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) {
    log('Skipping version recovery: no pending update file');
    return false;
  }
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    const buffer = Buffer.alloc(4097);
    if (!stat.isFile() || stat.size >= buffer.length || readSync(fd, buffer, 0, buffer.length, 0) !== stat.size) {
      log('Skipping version recovery: invalid pending update file');
      return false;
    }
    const text = buffer.toString('utf8', 0, stat.size);
    const current = realpathSync(join(install, 'current'));
    const previous = realpathSync(join(install, 'previous'));
    const versions = realpathSync(join(install, 'versions'));
    if (text === '') {
      const trial = join(install, 'install-trial');
      if (existsSync(trial) && current === realpathSync(trial) && dirname(current) === versions) return restoreInstalledTools(install, data);
    } else {
      const marker = JSON.parse(text);
      if (marker?.to === basename(current) && marker.from === basename(previous) && current !== previous &&
        dirname(current) === versions && dirname(previous) === versions) {
        switchToPrevious(install);
        return false;
      }
    }
    log('Skipping version recovery: pending update does not match the installed versions');
    return false;
  } finally { closeSync(fd); }
}

function checkingTrial(install: string, data: string) {
  const pending = pendingMarker(data);
  if (existsSync(join(data, 'update/activating'))) markActivated(data);
  if (!existsSync(pending)) return false;
  const current = realpathSync(join(install, 'current'));
  const previous = join(install, 'previous');
  const marker = readFileSync(pending, 'utf8');
  const oldVersion = marker ? JSON.parse(marker).from : undefined;
  if ((oldVersion && basename(current) === oldVersion)
      || (existsSync(previous) && current === realpathSync(previous))) {
    restoreUpdateSnapshot(install, data);
    completeTrial(data);
    return false;
  }
  return true;
}

export async function supervise(install: string, data: string, systemd: boolean): Promise<number> {
  const pending = pendingMarker(data);
  const current = join(install, 'current');
  let stopping = false;

  const start = async (trial: boolean) => {
    const version = realpathSync(current);
    const envFile = join(version, 'image.env');
    const imageVersion = existsSync(envFile) ? parseEnv(readFileSync(envFile, 'utf8')).ABU_ENV_IMAGE_VERSION : process.env.ABU_ENV_IMAGE_VERSION;
    const child = fork(join(version, 'bin', 'abu-server.mjs'), ['daemon'], {
      cwd: version,
      execPath: join(version, 'node', 'bin', 'node'),
      env: {
        ...process.env, ABU_DATA_DIR: data, ABU_RESOURCE_DIR: process.env.ABU_RESOURCE_DIR ?? join(version, 'resources'),
        ABU_ENV_IMAGE_VERSION: imageVersion,
        // The daemon reports health only on a trial start, the one `waitForStartup` waits for.
        ABU_UPDATE_TRIAL: trial ? '1' : '0',
      },
    });
    let restarting = false;
    child.on('message', message => {
      if (!stopping && message && typeof message === 'object' && 'type' in message &&
          message.type === 'abu:restart') {
        restarting = true;
        child.kill('SIGTERM');
      }
    });
    const finished = new Promise<number>((done) => {
      child.once('exit', (code) => done(code ?? 1));
      child.once('error', (error) => {
        console.error(error.message);
        done(1);
      });
    });
    const stop = () => { stopping = true; child.kill('SIGTERM'); };
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
    try {
      if (trial) {
        const result = await Promise.race([waitForStartup(child), finished.then(() => 'exited' as const)]);
        if (result === 'healthy') {
          completeTrial(data);
        } else if (!stopping) {
          if (result === 'timeout') child.kill('SIGKILL');
          await finished;
          return RESTORE_EXIT;
        }
      }
      const code = await finished;
      return restarting && !stopping ? 'restart' : code;
    } finally {
      process.off('SIGTERM', stop);
      process.off('SIGINT', stop);
    }
  };

  for (;;) {
    const checking = checkingTrial(install, data);
    const code = await start(checking);
    if (code === 'restart') continue;
    if (checking && code === RESTORE_EXIT && existsSync(pending)) {
      if (systemd) return RESTORE_EXIT;
      restoreCurrent(install, data);
      continue;
    }
    return code === RESTORE_EXIT ? 1 : code;
  }
}

/**
 * Starts the services again on the version the supervisor went back to. A service that reached
 * its start limit (5 starts in 10 minutes) refuses to start until its count is cleared.
 */
export function restartRestoredServices(run: (file: string, args: string[]) => unknown = execFileSync): void {
  run('systemctl', ['reset-failed', 'abu.service', 'abu-envctl.service']);
  run('systemctl', ['--no-block', 'restart', 'abu-envctl.service', 'abu.service']);
}

if (import.meta.main) {
  const install = process.env.ABU_INSTALL_DIR ?? '/opt/abu';
  const data = process.env.ABU_DATA_DIR ?? '/var/lib/abu';
  if (process.argv[2] === '--probe-envctl') {
    const probe = connect('/run/abu/envctl.sock');
    probe.once('connect', () => probe.destroy())
      .once('error', () => { process.exitCode = 1; });
  } else if (process.argv[2] === '--recover-data') {
    checkingTrial(install, data);
  } else if (process.argv[2] === '--restore-install') {
    if (restoreInstalledTools(install, data)) restartRestoredServices();
  } else if (process.argv[2] === '--restore-current') {
    if (process.env.EXIT_CODE === 'exited' && process.env.EXIT_STATUS === String(RESTORE_EXIT)) {
      // systemd runs this command as root. Only edit root-controlled version links.
      if (restorePendingVersion(install, data)) restartRestoredServices();
    }
  } else {
    process.exitCode = await supervise(install, data, process.env.ABU_SUPERVISOR_SYSTEMD === '1');
  }
}
